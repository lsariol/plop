package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

// maxWSMessage bounds what a desktop may send in one message (hello and acks are tiny).
const maxWSMessage = 64 << 10

// checkWSOrigin allows the desktop (no Origin header) and browsers on PUBLIC_ORIGIN.
func (h *Handler) checkWSOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin == "" || (h.cfg.PublicOrigin != "" && origin == h.cfg.PublicOrigin)
}

func (h *Handler) HandleWS(w http.ResponseWriter, r *http.Request) {
	upgrader := websocket.Upgrader{CheckOrigin: h.checkWSOrigin}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.log.WarnContext(r.Context(), "ws upgrade refused", "err", err)
		return
	}

	clientID := uuid.New().String()
	desktop := desktopFromCtx(r)
	userID := desktop.UserID
	h.hub.Register(clientID, userID, desktop.ID, conn)
	defer h.hub.Unregister(clientID)

	// A revoke just before registering wouldn't have closed this connection, so check again.
	if paired, err := h.store.DesktopBelongsTo(r.Context(), desktop.ID, userID); err != nil || !paired {
		return
	}
	if err := h.store.TouchDesktop(r.Context(), desktop.ID); err != nil {
		h.log.WarnContext(r.Context(), "desktop last seen not recorded", "desktop_id", desktop.ID, "err", err)
	}
	h.log.InfoContext(r.Context(), "desktop connected", "client_id", clientID, "user", userID, "desktop_id", desktop.ID)
	defer h.log.InfoContext(r.Context(), "desktop disconnected", "client_id", clientID, "user", userID, "desktop_id", desktop.ID)

	conn.SetReadLimit(maxWSMessage)

	// Pings are sent by writePump's ticker. Reset the read deadline on each pong.
	conn.SetReadDeadline(time.Now().Add(40 * time.Second))
	conn.SetPongHandler(func(string) error {
		conn.SetReadDeadline(time.Now().Add(40 * time.Second))
		return nil
	})

	for {
		var msg notify.WSMessage
		if err := conn.ReadJSON(&msg); err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway) {
				h.log.WarnContext(r.Context(), "ws unexpected close", "client_id", clientID, "err", err)
			}
			return
		}

		switch msg.Type {
		case "hello":
			payloads, err := h.store.PendingPayloads(r.Context(), desktop)
			if err != nil {
				h.log.ErrorContext(r.Context(), "pending payloads", "client_id", clientID, "err", err)
				continue
			}
			pendingJSON, _ := json.Marshal(store.PendingMsg{Payloads: payloads})
			h.hub.Send(clientID, notify.WSMessage{
				Type:    "pending",
				Payload: pendingJSON,
			})
			if len(payloads) > 0 {
				h.log.InfoContext(r.Context(), "sent pending payloads", "client_id", clientID, "count", len(payloads))
			}

		case "ack":
			var ack store.AckMsg
			if err := json.Unmarshal(msg.Payload, &ack); err != nil {
				h.log.WarnContext(r.Context(), "bad ack", "client_id", clientID, "err", fmt.Errorf("json: %w", err))
				continue
			}
			if ack.Success {
				if err := h.markDelivered(r.Context(), ack.ID, desktop); err != nil {
					h.log.ErrorContext(r.Context(), "ack payload", "id", ack.ID, "err", err)
				}
			} else {
				status, err := h.store.RecordFailure(r.Context(), ack.ID, desktop, ack.Error)
				switch {
				case errors.Is(err, store.ErrNotFound):
				case err != nil:
					h.log.ErrorContext(r.Context(), "record failed delivery", "id", ack.ID, "err", err)
				case status == "failed":
					h.log.WarnContext(r.Context(), "payload delivery given up", "id", ack.ID, "client_id", clientID, "reason", ack.Error)
					h.publishStatus(userID, ack.ID, "failed", ack.Error)
				default:
					h.log.WarnContext(r.Context(), "payload delivery failed, will retry", "id", ack.ID, "client_id", clientID, "reason", ack.Error)
				}
			}
		}
	}
}
