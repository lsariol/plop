package v1

import (
	"net/http"
	"strings"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/request"
	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/v1/storage"
)

const (
	// cookiePath keeps the session out of requests for pages and files.
	cookieName = "plop_session"
	cookiePath = basePath
	// cookieMaxAge is the longest browsers allow; the server decides when a session ends.
	cookieMaxAge = 400 * 24 * 60 * 60

	// protocolRevision goes up with every addition to the protocol.
	protocolRevision = 3
)

// stunServers tell a device its own public address, for the direct route.
var stunServers = []string{"stun:stun.cloudflare.com:3478"}

func (s *Server) getServer(c *call) error {
	oldest := make(map[string]string, len(s.cfg.Oldest))
	for kind, v := range s.cfg.Oldest {
		oldest[kind] = v.String()
	}
	features := []string{"direct", "keep_received", "tags"}
	answer := map[string]any{
		"version":  s.cfg.Version,
		"protocol": 1,
		"revision": protocolRevision,
		"limits": map[string]int64{
			"chunk_bytes":           storage.MaxChunk,
			"request_bytes":         maxBody,
			"sealed_manifest_bytes": protocol.MaxSealedManifest,
		},
		"oldest_clients": oldest,
		"stun":           stunServers,
	}
	if s.push != nil {
		features = append(features, "push")
		answer["push_key"] = protocol.Bytes(s.push.PublicKey())
	}
	answer["features"] = features
	return c.json(http.StatusOK, answer)
}

// setCookie keeps a token in the browser; an empty one clears it.
func (s *Server) setCookie(c *call, token string) {
	maxAge := cookieMaxAge
	if token == "" {
		maxAge = -1
	}
	http.SetCookie(c.w, &http.Cookie{
		Name:     cookieName,
		Value:    token,
		Path:     cookiePath,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   request.IsHTTPS(c.r, s.cfg.TrustedProxy),
		SameSite: http.SameSiteLaxMode,
	})
}

// handOver gives a new token to the client the way it asked for: in its cookie, or once in the answer.
func (s *Server) handOver(c *call, token string, cookie bool) string {
	if !cookie {
		return token
	}
	s.setCookie(c, token)
	return ""
}

// wantsCookie reads a sign-in's transport. Another site may not sign a browser in to an account of its choice.
func (s *Server) wantsCookie(c *call, transport string) (bool, error) {
	switch transport {
	case "bearer":
		return false, nil
	case "cookie":
		if request.IsCrossOrigin(c.r, s.cfg.PublicOrigin) {
			return false, errCrossOrigin
		}
		return true, nil
	}
	return false, storage.Refuse(storage.InvalidRequest, "transport must be cookie or bearer.")
}

// signInAnswer is what every way of signing in returns.
type signInAnswer struct {
	Username string `json:"username"`
	Token    string `json:"token,omitempty"`
}

func (s *Server) register(c *call) error {
	var body struct{ Invite, Username, Password, Transport string }
	if err := c.decode(&body); err != nil {
		return err
	}
	cookie, err := s.wantsCookie(c, body.Transport)
	if err != nil {
		return err
	}
	if problem := store.UsernameProblem(body.Username); problem != "" {
		return storage.Refuse(storage.InvalidRequest, "The "+problem+".")
	}
	hash, err := hashNewPassword(body.Password)
	if err != nil {
		return err
	}
	if err := s.storage.CreateUser(c.r.Context(), body.Invite, body.Username, hash); err != nil {
		return err
	}
	s.log.InfoContext(c.r.Context(), "register", "user", body.Username, "ip", request.ClientIP(c.r, s.cfg.TrustedProxy))
	return s.signIn(c, body.Username, hash, cookie, http.StatusCreated)
}

func (s *Server) login(c *call) error {
	var body struct{ Username, Password, Transport string }
	if err := c.decode(&body); err != nil {
		return err
	}
	cookie, err := s.wantsCookie(c, body.Transport)
	if err != nil {
		return err
	}
	hash, err := s.checkPassword(c, body.Username, body.Password)
	if err != nil {
		return err
	}
	return s.signIn(c, body.Username, hash, cookie, http.StatusOK)
}

// resetPassword sets a new password with the operator's code, for someone who has no trusted device left.
func (s *Server) resetPassword(c *call) error {
	var body struct{ Username, Code, Password, Transport string }
	if err := c.decode(&body); err != nil {
		return err
	}
	cookie, err := s.wantsCookie(c, body.Transport)
	if err != nil {
		return err
	}
	// Hashing comes before the code is looked at, so the time an answer takes says nothing.
	hash, err := hashNewPassword(body.Password)
	if err != nil {
		return err
	}
	ip := request.ClientIP(c.r, s.cfg.TrustedProxy)
	if err := s.storage.ResetPassword(c.r.Context(), body.Username, body.Code, hash); err != nil {
		s.log.WarnContext(c.r.Context(), "reset code refused", "user", body.Username, "ip", ip, "err", err)
		return err
	}
	s.log.InfoContext(c.r.Context(), "password set with a reset code", "user", body.Username, "ip", ip)
	return s.signIn(c, body.Username, hash, cookie, http.StatusOK)
}

func hashNewPassword(password string) (string, error) {
	if problem := store.PasswordProblem(password); problem != "" {
		return "", storage.Refuse(storage.InvalidRequest, "The "+problem+".")
	}
	return store.HashPassword(password)
}

func (s *Server) signIn(c *call, username, passwordHash string, cookie bool, status int) error {
	token, err := s.storage.SignIn(c.r.Context(), username, passwordHash, cookie)
	if err != nil {
		return err
	}
	return c.json(status, signInAnswer{username, s.handOver(c, token, cookie)})
}

// checkPassword returns the hash a password matches, and refuses a wrong one.
func (s *Server) checkPassword(c *call, username, password string) (hash string, err error) {
	if !strings.ContainsRune(username, 0) { // Postgres can't take one
		if hash, err = s.users.CheckPassword(c.r.Context(), username, password); err != nil {
			return "", err
		}
	}
	ip := request.ClientIP(c.r, s.cfg.TrustedProxy)
	if hash == "" {
		s.log.WarnContext(c.r.Context(), "password refused", "user", username, "ip", ip)
		// Not signed_out, which would end the session of a client that only mistyped it in the settings.
		return "", storage.Refuse(storage.Forbidden, "The username or password is wrong.")
	}
	s.log.InfoContext(c.r.Context(), "password accepted", "user", username, "ip", ip)
	return hash, nil
}

func (s *Server) join(c *call) error {
	var body struct {
		PairingID *protocol.ID   `json:"pairing_id"`
		JoinToken protocol.Bytes `json:"join_token"`
		Code      string         `json:"code"`
		Transport string         `json:"transport"`
	}
	if err := c.decode(&body); err != nil {
		return err
	}
	cookie, err := s.wantsCookie(c, body.Transport)
	if err != nil {
		return err
	}
	token, username, err := s.storage.Join(c.r.Context(), storage.JoinRequest{
		PairingID: body.PairingID, JoinToken: body.JoinToken, Code: body.Code,
	}, cookie)
	if err != nil {
		return err
	}
	s.log.InfoContext(c.r.Context(), "joined with a code", "user", username, "ip", request.ClientIP(c.r, s.cfg.TrustedProxy))
	return c.json(http.StatusOK, signInAnswer{username, s.handOver(c, token, cookie)})
}

func (s *Server) challenge(c *call) error {
	challenge, err := s.storage.NewChallenge(c.r.Context(), c.caller)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, map[string]any{"challenge": challenge, "account_id": c.caller.Account})
}

func (s *Server) logout(c *call) error {
	if err := s.storage.SignOut(c.r.Context(), c.caller); err != nil {
		return err
	}
	s.clearCookie(c)
	s.devicesChanged(c.caller.Account)
	return c.noContent()
}

func (s *Server) clearCookie(c *call) {
	if c.caller.Cookie {
		s.setCookie(c, "")
	}
}

// changePassword doesn't ask for the old password: whoever holds a trusted device has the account already.
func (s *Server) changePassword(c *call) error {
	var body struct{ New string }
	if err := c.decode(&body); err != nil {
		return err
	}
	hash, err := hashNewPassword(body.New)
	if err != nil {
		return err
	}
	if err := s.storage.ChangePassword(c.r.Context(), c.caller, hash); err != nil {
		return err
	}
	s.log.InfoContext(c.r.Context(), "password changed", "user", c.caller.Username, "device_id", c.caller.Device.ID.String())
	s.devicesChanged(c.caller.Account)
	s.accountChanged(c.caller.Account)
	return c.noContent()
}

func (s *Server) accountChanged(account protocol.ID) {
	s.hub.toTrusted(account, protocol.ID{}, typeOnly{"account"})
}

func (s *Server) getAccount(c *call) error {
	account, err := s.storage.Account(c.r.Context(), c.caller.Account)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, account)
}

func (s *Server) changeAccount(c *call) error {
	var body struct {
		DefaultDestination storage.Optional[protocol.ID] `json:"default_destination"`
	}
	if err := c.decode(&body); err != nil {
		return err
	}
	if !body.DefaultDestination.Given {
		return storage.Refuse(storage.InvalidRequest, "default_destination is required: a device's ID, or null for none.")
	}
	account, err := s.storage.SetAccountDefault(c.r.Context(), c.caller, body.DefaultDestination.Value)
	if err != nil {
		return err
	}
	s.accountChanged(c.caller.Account)
	return c.json(http.StatusOK, account)
}

func (s *Server) deleteAccount(c *call) error {
	var body struct{ Password string }
	if err := c.decode(&body); err != nil {
		return err
	}
	if _, err := s.checkPassword(c, c.caller.Username, body.Password); err != nil {
		return err
	}
	if err := s.users.DeleteUser(c.r.Context(), c.caller.Username); err != nil {
		return err
	}
	s.log.InfoContext(c.r.Context(), "account deleted", "user", c.caller.Username)
	s.hub.recheck(c.caller.Account)
	if err := s.storage.SweepFolders(c.r.Context()); err != nil {
		s.log.WarnContext(c.r.Context(), "deleted account's chunks not removed, cleanup will retry", "err", err)
	}
	s.clearCookie(c)
	return c.noContent()
}
