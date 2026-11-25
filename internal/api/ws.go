package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

// checkWSOrigin allows the desktop client (which sends no Origin header) and,
// if PUBLIC_ORIGIN is configured, browsers on that exact origin.
func (h *Handler) checkWSOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin == "" || (h.cfg.PublicOrigin != "" && origin == h.cfg.PublicOrigin)
}

func (h *Handler) HandleWS(w http.ResponseWriter, r *http.Request) {
	upgrader := websocket.Upgrader{CheckOrigin: h.checkWSOrigin}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.log.Error("ws upgrade", "err", err)
		return
	}

	clientID := uuid.New().String()
	userID := desktopUserFromCtx(r)
	h.hub.Register(clientID, userID, conn)
	h.log.Info("desktop connected", "client_id", clientID, "user", userID)
	defer func() {
		h.hub.Unregister(clientID)
		h.log.Info("desktop disconnected", "client_id", clientID, "user", userID)
	}()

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
				h.log.Warn("ws unexpected close", "client_id", clientID, "err", err)
			}
			return
		}

		switch msg.Type {
		case "hello":
			payloads, err := h.store.PendingPayloads(r.Context(), userID)
			if err != nil {
				h.log.Error("pending payloads", "client_id", clientID, "err", err)
				continue
			}
			pendingJSON, _ := json.Marshal(store.PendingMsg{Payloads: payloads})
			h.hub.Send(clientID, notify.WSMessage{
				Type:    "pending",
				Payload: pendingJSON,
			})
			if len(payloads) > 0 {
				h.log.Info("sent pending payloads", "client_id", clientID, "count", len(payloads))
			}

		case "ack":
			var ack store.AckMsg
			if err := json.Unmarshal(msg.Payload, &ack); err != nil {
				h.log.Warn("bad ack", "client_id", clientID, "err", err)
				continue
			}
			if ack.Success {
				if err := h.markDelivered(r.Context(), ack.ID, userID); err != nil {
					h.log.Error("ack payload", "id", ack.ID, "err", err)
				}
			} else {
				status, err := h.store.RecordFailure(r.Context(), ack.ID, userID, ack.Error)
				switch {
				case errors.Is(err, store.ErrNotFound):
				case err != nil:
					h.log.Error("record failed delivery", "id", ack.ID, "err", err)
				case status == "failed":
					h.log.Warn("payload delivery given up", "id", ack.ID, "client_id", clientID, "reason", ack.Error)
				default:
					h.log.Warn("payload delivery failed, will retry", "id", ack.ID, "client_id", clientID, "reason", ack.Error)
				}
			}
		}
	}
}
