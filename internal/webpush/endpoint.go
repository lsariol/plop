package webpush

import (
	"crypto/ecdh"
	"errors"
	"net/url"
	"regexp"
	"strings"
)

// knownHosts are Apple's, Google's, Mozilla's and Microsoft's push services.
var knownHosts = []string{
	".push.apple.com",
	"fcm.googleapis.com",
	".push.services.mozilla.com",
	".notify.windows.com",
}

// hostPattern is a host as browsers write it: lower case, no empty labels, no trailing dot.
var hostPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

var (
	errEndpoint = errors.New("endpoint must be an https address at a known push service")
	errP256DH   = errors.New("p256dh must be a P-256 public key of 65 bytes")
	errAuth     = errors.New("auth must be 16 bytes")
)

// Check refuses a subscription the server shouldn't call or can't encrypt for.
func (s *Sender) Check(sub Subscription) error {
	if _, err := s.parseEndpoint(sub.Endpoint); err != nil {
		return err
	}
	if _, err := ecdh.P256().NewPublicKey(sub.P256DH); err != nil {
		return errP256DH
	}
	if len(sub.Auth) != authSize {
		return errAuth
	}
	return nil
}

// parseEndpoint returns the address only if it's at a known push service: the server is going to call it.
func (s *Sender) parseEndpoint(endpoint string) (*url.URL, error) {
	u, err := url.Parse(endpoint)
	// Not wrapped: the parser's error holds the address.
	if err != nil || len(endpoint) > maxEndpoint || u.Scheme != "https" || u.User != nil || u.Fragment != "" || s.Service(u.Host) == "" {
		return nil, errEndpoint
	}
	return u, nil
}

// Service returns the entry of Hosts a host belongs to, or "". One with a port belongs to none: only the default is accepted.
func (s *Sender) Service(host string) string {
	if !hostPattern.MatchString(host) {
		return ""
	}
	for _, known := range s.Hosts {
		if host == known || (strings.HasPrefix(known, ".") && strings.HasSuffix(host, known)) {
			return known
		}
	}
	return ""
}
