package v1

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/lsariol/plop/internal/v1/storage"
)

// maxBody bounds every request body except a chunk.
const maxBody = 2 << 20

var statuses = map[storage.Code]int{
	storage.InvalidRequest:     http.StatusBadRequest,
	storage.InvalidSignature:   http.StatusBadRequest,
	storage.InvalidCode:        http.StatusBadRequest,
	storage.SignedOut:          http.StatusUnauthorized,
	storage.NotTrusted:         http.StatusForbidden,
	storage.DeviceRevoked:      http.StatusForbidden,
	storage.Forbidden:          http.StatusForbidden,
	storage.CrossOrigin:        http.StatusForbidden,
	storage.NotFound:           http.StatusNotFound,
	storage.Conflict:           http.StatusConflict,
	storage.WrongState:         http.StatusConflict,
	storage.DestinationOffline: http.StatusConflict,
	storage.DestinationRevoked: http.StatusConflict,
	storage.StaleKey:           http.StatusConflict,
	storage.MissingChunks:      http.StatusConflict,
	storage.TooLarge:           http.StatusRequestEntityTooLarge,
	storage.DigestMismatch:     http.StatusUnprocessableEntity,
	storage.ClientTooOld:       http.StatusUpgradeRequired,
	storage.RateLimited:        http.StatusTooManyRequests,
	storage.QuotaFull:          http.StatusTooManyRequests,
	storage.BufferFull:         http.StatusTooManyRequests,
	storage.Internal:           http.StatusInternalServerError,
	storage.Unavailable:        http.StatusServiceUnavailable,
}

// decode reads the request's JSON body into v.
func (c *call) decode(v any) error {
	d := json.NewDecoder(http.MaxBytesReader(c.w, c.r.Body, maxBody))
	err := d.Decode(v)
	if err == nil {
		if _, err = d.Token(); err == io.EOF {
			return nil
		}
		err = errors.New("something follows the JSON value")
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return storage.Refuse(storage.TooLarge, "The request is over 2 MiB.")
	}
	return storage.Refuse(storage.InvalidRequest, "The request isn't valid JSON of the right form.")
}

func (c *call) json(status int, v any) error {
	c.w.Header().Set("Content-Type", "application/json")
	c.w.WriteHeader(status)
	json.NewEncoder(c.w).Encode(v) // a failure means the client is gone
	return nil
}

func (c *call) noContent() error {
	c.w.WriteHeader(http.StatusNoContent)
	return nil
}

type errorBody struct {
	Code         storage.Code    `json:"code"`
	Message      string          `json:"message"`
	Missing      []storage.Range `json:"missing,omitempty"`
	KeepReceived bool            `json:"keep_received,omitempty"`
}

// writeError answers with a refusal, or logs what broke and answers "internal".
func (s *Server) writeError(w http.ResponseWriter, r *http.Request, err error) {
	var refused *storage.Refusal
	if !errors.As(err, &refused) {
		if errors.Is(err, context.Canceled) && r.Context().Err() != nil {
			return // the client left
		}
		s.log.ErrorContext(r.Context(), "request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		refused = &storage.Refusal{Code: storage.Internal, Message: "Something went wrong on the server."}
	}
	if refused.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int((refused.RetryAfter+time.Second-1)/time.Second)))
	}
	c := call{w: w, r: r}
	c.json(statuses[refused.Code], map[string]errorBody{"error": {refused.Code, refused.Message, refused.Missing, refused.KeepReceived}})
}
