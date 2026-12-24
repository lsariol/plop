package v1

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

func (s *Server) listTags(c *call) error {
	var after *int64
	if text := c.r.URL.Query().Get("after"); text != "" {
		revision, err := strconv.ParseInt(text, 10, 64)
		if err != nil || revision < 0 {
			return storage.Refuse(storage.InvalidRequest, "after must be a revision from an earlier answer.")
		}
		after = &revision
	}
	list, err := s.storage.Tags(c.r.Context(), c.caller.Account, after)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, list)
}

type tagResult struct {
	Tag   *storage.Tag `json:"tag,omitempty"`
	Error *errorBody   `json:"error,omitempty"`
}

func (s *Server) changeTags(c *call) error {
	var body struct{ Changes []json.RawMessage }
	if err := c.decode(&body); err != nil {
		return err
	}
	out, err := s.storage.ChangeTags(c.r.Context(), c.caller, body.Changes)
	if err != nil {
		return err
	}
	if out.Changed {
		s.hub.toTrusted(c.caller.Account, protocol.ID{}, tagsEvent{"tags", out.Revision})
	}
	results := make([]tagResult, len(out.Results))
	for i, r := range out.Results {
		results[i].Tag = r.Tag
		if r.Refused != nil {
			results[i].Error = &errorBody{Code: r.Refused.Code, Message: r.Refused.Message}
		}
	}
	return c.json(http.StatusOK, map[string]any{"revision": out.Revision, "results": results})
}
