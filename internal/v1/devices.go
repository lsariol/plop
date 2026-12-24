package v1

import (
	"encoding/json"
	"net/http"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

// withStatus fills in what the database doesn't know about a device.
func (s *Server) withStatus(account protocol.ID, d storage.Device) storage.Device {
	d.Online, d.Push = s.hub.online(connKey{account, d.ID}), s.canWake(d)
	return d
}

func (s *Server) registerDevice(c *call) error {
	var body storage.Registration
	if err := c.decode(&body); err != nil {
		return err
	}
	done, err := s.storage.Register(c.r.Context(), c.caller, body)
	if err != nil {
		return err
	}
	d := s.withStatus(c.caller.Account, done.Device)
	s.log.InfoContext(c.r.Context(), "device registered", "user", c.caller.Username, "device_id", d.ID.String(), "kind", d.Kind, "state", d.State)
	s.devicesChanged(c.caller.Account)
	// One that scanned a QR code is let in by the device showing it, without anyone being asked.
	if d.State == storage.Pending && !done.ByQR {
		s.hub.toTrusted(c.caller.Account, d.ID, pairingRequestEvent{"pairing_request", d.ID, d.Name, d.Kind, d.Platform})
	}
	return c.json(http.StatusOK, struct {
		Device storage.Device `json:"device"`
		Token  string         `json:"token,omitempty"`
	}{d, s.handOver(c, done.Token, c.caller.Cookie)})
}

func (s *Server) listDevices(c *call) error {
	devices, statements, err := s.storage.Devices(c.r.Context(), c.caller)
	if err != nil {
		return err
	}
	for i, d := range devices {
		devices[i] = s.withStatus(c.caller.Account, d)
	}
	return c.json(http.StatusOK, map[string]any{"devices": devices, "statements": statements})
}

// deviceSaved answers with a changed device, and tells the others.
func (s *Server) deviceSaved(c *call, d storage.Device, err error) error {
	if err != nil {
		return err
	}
	s.devicesChanged(c.caller.Account)
	return c.json(http.StatusOK, s.withStatus(c.caller.Account, d))
}

func (s *Server) changeDevice(c *call) error {
	id, err := c.pathID()
	if err != nil {
		return err
	}
	var body storage.DeviceChange
	if err := c.decode(&body); err != nil {
		return err
	}
	d, err := s.storage.ChangeDevice(c.r.Context(), c.caller, id, body)
	return s.deviceSaved(c, d, err)
}

func (s *Server) setCapabilities(c *call) error {
	var body json.RawMessage
	if err := c.decode(&body); err != nil {
		return err
	}
	d, err := s.storage.SetCapabilities(c.r.Context(), c.caller, body)
	return s.deviceSaved(c, d, err)
}

func (s *Server) setKey(c *call) error {
	var body protocol.KeyStatement
	if err := c.decode(&body); err != nil {
		return err
	}
	d, err := s.storage.SetKey(c.r.Context(), c.caller, body)
	return s.deviceSaved(c, d, err)
}

func (s *Server) addStatements(c *call) error {
	var body struct {
		Statements   []protocol.Statement
		KeepReceived bool `json:"keep_received"`
	}
	if err := c.decode(&body); err != nil {
		return err
	}
	out, err := s.storage.AddStatements(c.r.Context(), c.caller, body.Statements, body.KeepReceived)
	if err != nil {
		return err
	}
	for _, st := range body.Statements {
		s.log.InfoContext(c.r.Context(), "statement added", "user", c.caller.Username, "kind", string(st.Kind),
			"device_id", c.caller.Device.ID.String(), "subject_id", st.Subject.String())
	}
	s.devicesRemoved(c, out)
	return c.noContent()
}

// devicesRemoved deals with what a removed device leaves behind.
func (s *Server) devicesRemoved(c *call, out storage.Removal) {
	s.transfersEnded(c.r.Context(), out.Ended...)
	s.devicesChanged(c.caller.Account)
	if out.AccountDefault {
		s.accountChanged(c.caller.Account)
	}
}

func (s *Server) leave(c *call) error {
	out, err := s.storage.Leave(c.r.Context(), c.caller)
	if err != nil {
		return err
	}
	s.log.InfoContext(c.r.Context(), "device left", "user", c.caller.Username, "device_id", c.caller.Device.ID.String())
	s.devicesRemoved(c, out)
	s.clearCookie(c)
	return c.noContent()
}

// devicesChanged settles what each connection may still do, then tells the trusted ones to look again.
func (s *Server) devicesChanged(account protocol.ID) {
	s.hub.recheck(account)
	s.hub.toTrusted(account, protocol.ID{}, typeOnly{"devices"})
}

func (s *Server) createPairing(c *call) error {
	var body struct {
		PairingID     protocol.ID    `json:"pairing_id"`
		JoinTokenHash protocol.Bytes `json:"join_token_hash"`
	}
	if err := c.decode(&body); err != nil {
		return err
	}
	if body.PairingID == (protocol.ID{}) {
		return storage.Refuse(storage.InvalidRequest, "pairing_id is required.")
	}
	code, expires, err := s.storage.CreatePairing(c.r.Context(), c.caller, body.PairingID, body.JoinTokenHash)
	if err != nil {
		return err
	}
	return c.json(http.StatusCreated, map[string]any{"code": code, "expires_at": stamp(&expires)})
}

func (s *Server) cancelPairing(c *call) error {
	id, err := c.pathID()
	if err != nil {
		return err
	}
	if err := s.storage.CancelPairing(c.r.Context(), c.caller, id); err != nil {
		return err
	}
	return c.noContent()
}

func (s *Server) addPairingStep(c *call) error {
	id, err := c.pathID()
	if err != nil {
		return err
	}
	var body storage.PairingStep
	if err := c.decode(&body); err != nil {
		return err
	}
	out, err := s.storage.AddPairingStep(c.r.Context(), c.caller, id, body)
	if err != nil {
		return err
	}
	// Before the connections are checked again: a rejected device is told, then signed out.
	for _, to := range out.To {
		s.hub.toDevice(connKey{c.caller.Account, to}, pairingEvent{"pairing", id, out.Step})
	}
	if out.Changed {
		s.devicesChanged(c.caller.Account)
	}
	return c.noContent()
}

func (s *Server) listPairingSteps(c *call) error {
	id, err := c.pathID()
	if err != nil {
		return err
	}
	steps, err := s.storage.PairingSteps(c.r.Context(), c.caller, id)
	if err != nil {
		return err
	}
	return c.json(http.StatusOK, map[string]any{"messages": steps})
}
