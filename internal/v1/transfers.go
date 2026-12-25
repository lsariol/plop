package v1

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

// chunkTimeout lets a chunk through on a slow phone; the server's own timeouts are far shorter.
const chunkTimeout = 5 * time.Minute

// maxUploads bounds a device's chunks on their way in: they fill the disk before they count against the quota.
const maxUploads = 16

// transferView is a transfer as clients see it.
type transferView struct {
	ID            protocol.ID     `json:"id"`
	SenderID      protocol.ID     `json:"sender_id"`
	DestinationID protocol.ID     `json:"destination_id"`
	KeyNo         int64           `json:"key_no"`
	State         string          `json:"state"`
	Reason        *string         `json:"reason"`
	Result        *string         `json:"result"`
	Receipt       *protocol.Bytes `json:"receipt"`
	Chunks        int64           `json:"chunks"`
	Bytes         int64           `json:"bytes"`
	Stored        int64           `json:"stored"`
	Received      int64           `json:"received"`
	Direct        bool            `json:"direct"`
	Route         json.RawMessage `json:"route"`
	CreatedAt     *time.Time      `json:"created_at"`
	ReadyAt       *time.Time      `json:"ready_at"`
	ExpiresAt     *time.Time      `json:"expires_at"`
	FinishedAt    *time.Time      `json:"finished_at"`

	// Only for the destination asking for this transfer, and until it's over.
	SealedKey      *protocol.Bytes `json:"sealed_key"`
	SealedManifest *protocol.Bytes `json:"sealed_manifest"`
	Signature      *protocol.Bytes `json:"signature"`
	SealedTrailer  *protocol.Bytes `json:"sealed_trailer"`
}

func view(t storage.Transfer) transferView {
	return transferView{
		ID: t.ID, SenderID: t.Sender, DestinationID: t.Destination, KeyNo: t.KeyNo,
		State: t.State, Reason: t.Reason, Result: t.Result, Receipt: orNull(t.Receipt),
		Chunks: t.Chunks, Bytes: t.Bytes, Stored: t.Stored, Received: t.Received, Direct: t.Direct, Route: t.Route,
		CreatedAt: stamp(&t.CreatedAt), ReadyAt: stamp(t.ReadyAt), ExpiresAt: stamp(t.ExpiresAt), FinishedAt: stamp(t.FinishedAt),
	}
}

func orNull(b []byte) *protocol.Bytes {
	if b == nil {
		return nil
	}
	return (*protocol.Bytes)(&b)
}

// stamp is a time as the API writes it: UTC, in whole seconds.
func stamp(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	utc := t.UTC().Truncate(time.Second)
	return &utc
}

// transfersChanged tells both ends of each transfer how it stands.
func (s *Server) transfersChanged(transfers ...storage.Transfer) {
	for _, t := range transfers {
		e := transferEvent{"transfer", t.ID, t.State, t.Reason, t.Stored, t.Received}
		s.hub.toDevice(connKey{t.Account, t.Sender}, e)
		s.hub.toDevice(connKey{t.Account, t.Destination}, e)
	}
}

// transfersEnded tells both ends, and deletes the content even if the client that caused it has left.
func (s *Server) transfersEnded(ctx context.Context, ended ...storage.Transfer) {
	for _, t := range ended {
		s.hub.forgetTransfer(connKey{t.Account, t.Destination}, t.ID)
		s.log.InfoContext(ctx, "transfer ended", "transfer_id", t.ID.String(), "state", t.State, "reason", t.Reason, "route", t.Taken(),
			"duration_ms", t.FinishedAt.Sub(t.CreatedAt).Milliseconds())
	}
	s.transfersChanged(ended...)
	s.storage.RemoveContent(context.WithoutCancel(ctx), ended...)
}

func (s *Server) createTransfer(c *call) error {
	var body storage.NewTransfer
	if err := c.decode(&body); err != nil {
		return err
	}
	online := s.hub.online(connKey{c.caller.Account, body.Destination})
	t, created, err := s.storage.CreateTransfer(c.r.Context(), c.caller, body, online)
	if err != nil {
		return err
	}
	if !created {
		return c.json(http.StatusOK, view(t))
	}
	s.log.InfoContext(c.r.Context(), "transfer created", "user", c.caller.Username, "transfer_id", t.ID.String(),
		"sender_id", t.Sender.String(), "destination_id", t.Destination.String(), "chunks", t.Chunks, "bytes", t.Bytes)
	s.transfersChanged(t)
	return c.json(http.StatusCreated, view(t))
}

func (s *Server) listTransfers(c *call) error {
	q := c.r.URL.Query()
	f := storage.TransferFilter{Role: q.Get("role")}
	if f.Role != "" && f.Role != "sender" && f.Role != "destination" {
		return storage.Refuse(storage.InvalidRequest, "role must be sender or destination.")
	}
	if states := q.Get("state"); states != "" {
		f.States = strings.Split(states, ",")
		known := []string{storage.Open, storage.Ready, storage.Delivered, storage.Canceled, storage.Expired, storage.Failed}
		for _, state := range f.States {
			if !slices.Contains(known, state) {
				return storage.Refuse(storage.InvalidRequest, "state must list transfer states, separated by commas.")
			}
		}
	}
	if after := q.Get("after"); after != "" {
		id, err := protocol.ParseID(after)
		if err != nil {
			return storage.Refuse(storage.InvalidRequest, "after must be a transfer's ID.")
		}
		f.After = &id
	}
	list, err := s.storage.Transfers(c.r.Context(), c.caller.Account, c.caller.Device.ID, f)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(list, func(t storage.Transfer) bool { return t.Overdue(s.cfg.Now()) }) {
		if err := s.expireTransfers(c.r.Context()); err != nil {
			return err
		}
		if list, err = s.storage.Transfers(c.r.Context(), c.caller.Account, c.caller.Device.ID, f); err != nil {
			return err
		}
	}
	views := make([]transferView, len(list))
	for i, t := range list {
		views[i] = view(t)
	}
	return c.json(http.StatusOK, map[string]any{"transfers": views})
}

func (s *Server) getTransfer(c *call) error {
	t := c.transfer
	v := view(t)
	if t.Destination == c.caller.Device.ID {
		if err := s.storage.ReadSealed(c.r.Context(), &t); err != nil {
			return err
		}
		if t.SealedKey != nil {
			v.SealedKey, v.SealedManifest, v.Signature = orNull(t.SealedKey), orNull(t.SealedManifest), orNull(t.Signature)
			v.SealedTrailer = orNull(t.SealedTrailer)
		}
	}
	return c.json(http.StatusOK, v)
}

func (s *Server) setRoute(c *call) error {
	var body struct{ Route json.RawMessage }
	if err := c.decode(&body); err != nil {
		return err
	}
	t, err := s.storage.SetRoute(c.r.Context(), c.caller.Account, c.transfer.ID, body.Route)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, view(t))
}

func (s *Server) listChunks(c *call) error {
	stored, received, err := s.storage.ChunkRanges(c.r.Context(), c.transfer)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, map[string]any{"stored": stored, "received": received})
}

func (c *call) chunkNumber() (int64, error) {
	n, err := strconv.ParseInt(c.r.PathValue("n"), 10, 64)
	if err != nil {
		return 0, storage.Refuse(storage.InvalidRequest, "A chunk is named by its number.")
	}
	return n, nil
}

// contentDigest reads the SHA-256 out of a Content-Digest header (RFC 9530).
func contentDigest(header string) ([]byte, error) {
	for _, member := range strings.Split(header, ",") {
		value, ok := strings.CutPrefix(strings.TrimSpace(member), "sha-256=:")
		if !ok {
			continue
		}
		value, ok = strings.CutSuffix(value, ":")
		sum, err := base64.StdEncoding.DecodeString(value)
		if ok && err == nil && len(sum) == 32 {
			return sum, nil
		}
	}
	return nil, storage.Refuse(storage.InvalidRequest, "Content-Digest must hold the chunk's SHA-256, as sha-256=:…:.")
}

// allowSlowly replaces the server's timeouts for a request that carries a chunk.
func (s *Server) allowSlowly(c *call) {
	rc, deadline := http.NewResponseController(c.w), time.Now().Add(chunkTimeout)
	if err := rc.SetReadDeadline(deadline); err != nil {
		s.log.DebugContext(c.r.Context(), "read deadline not extended", "err", fmt.Errorf("http: %w", err))
	}
	if err := rc.SetWriteDeadline(deadline.Add(time.Minute)); err != nil {
		s.log.DebugContext(c.r.Context(), "write deadline not extended", "err", fmt.Errorf("http: %w", err))
	}
}

func (s *Server) putChunk(c *call) error {
	n, err := c.chunkNumber()
	if err != nil {
		return err
	}
	digest, err := contentDigest(c.r.Header.Get("Content-Digest"))
	if err != nil {
		return err
	}
	done, err := s.uploads.start(connKey{c.caller.Account, c.caller.Device.ID})
	if err != nil {
		return err
	}
	defer done()
	s.allowSlowly(c)
	body := http.MaxBytesReader(c.w, c.r.Body, storage.MaxChunk)
	t, stored, err := s.storage.PutChunk(c.r.Context(), c.transfer, n, body, c.r.ContentLength, digest)
	if err != nil {
		return err
	}
	if stored {
		s.transfersChanged(t)
	}
	return c.noContent()
}

func (s *Server) getChunk(c *call) error {
	n, err := c.chunkNumber()
	if err != nil {
		return err
	}
	chunk, err := s.storage.OpenChunk(c.r.Context(), c.transfer, n)
	if errors.Is(err, storage.ErrNoFile) {
		ended, err := s.storage.EndIfLost(c.r.Context(), c.transfer, n)
		if err != nil {
			return err
		}
		s.transfersEnded(c.r.Context(), ended...)
		// A client that asks again learns what became of it.
		return &storage.Refusal{Code: storage.NotFound, Message: "This chunk isn't here.", RetryAfter: time.Second}
	}
	if err != nil {
		return err
	}
	defer chunk.Close()
	s.allowSlowly(c)
	h := c.w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Length", strconv.FormatInt(chunk.Size, 10))
	h.Set("Content-Digest", "sha-256=:"+base64.StdEncoding.EncodeToString(chunk.SHA256)+":")
	c.w.WriteHeader(http.StatusOK)
	if _, err := io.Copy(busyWriter{c.w, func() { s.heardAbout(c.transfer) }}, chunk); err != nil {
		s.log.DebugContext(c.r.Context(), "chunk download cut short", "err", fmt.Errorf("http: %w", err))
	}
	return nil
}

// busyWriter calls busy as an answer goes out, so a long download counts as a sign of life all the way.
type busyWriter struct {
	io.Writer
	busy func()
}

func (w busyWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	w.busy()
	return n, err
}

func (s *Server) received(c *call) error {
	var body struct{ Ranges []storage.Range }
	if err := c.decode(&body); err != nil {
		return err
	}
	t, err := s.storage.Received(c.r.Context(), c.caller.Account, c.transfer.ID, body.Ranges)
	if err != nil {
		return err
	}
	s.transfersChanged(t)
	return c.json(http.StatusOK, view(t))
}

func (s *Server) complete(c *call) error {
	var body struct {
		SealedTrailer protocol.Bytes `json:"sealed_trailer"`
	}
	if err := c.decode(&body); err != nil {
		return err
	}
	t, changed, err := s.storage.Complete(c.r.Context(), c.caller.Account, c.transfer.ID, body.SealedTrailer)
	if err != nil {
		return err
	}
	if changed {
		s.transfersChanged(t)
		s.lookForPushes()
	}
	return c.json(http.StatusOK, view(t))
}

func (s *Server) cancel(c *call) error {
	t, changed, err := s.storage.Cancel(c.r.Context(), c.caller.Account, c.transfer.ID)
	return s.ended(c, t, changed, err)
}

func (s *Server) receipt(c *call) error {
	var body storage.Receipt
	if err := c.decode(&body); err != nil {
		return err
	}
	t, changed, err := s.storage.AddReceipt(c.r.Context(), c.caller, c.transfer.ID, body)
	return s.ended(c, t, changed, err)
}

// ended answers a request that ends a transfer, whether it did so now or a repeat found it done.
func (s *Server) ended(c *call, t storage.Transfer, changed bool, err error) error {
	if err != nil {
		return err
	}
	if changed {
		s.transfersEnded(c.r.Context(), t)
	}
	return c.json(http.StatusOK, view(t))
}
