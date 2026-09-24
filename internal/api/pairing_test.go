package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestPairingFlow(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	newCode := func() string {
		t.Helper()
		resp, err := c.Post(ts.URL+"/pairing-code", "application/json", nil)
		if err != nil {
			t.Fatalf("pairing-code request: %v", err)
		}
		defer resp.Body.Close()
		var out struct {
			Code string `json:"code"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || len(out.Code) != 8 {
			t.Fatalf("pairing-code response: err=%v code=%q", err, out.Code)
		}
		return out.Code
	}
	pair := func(code, machine string) (int, string) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"pairing_code": code, "machine_name": machine})
		resp, err := ts.client(t).Post(ts.URL+"/pair", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("pair request: %v", err)
		}
		defer resp.Body.Close()
		var out map[string]string
		json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out["desktop_token"] + out["error"]
	}

	first := newCode()
	second := newCode()

	if status, _ := pair(first, "old-pc"); status != http.StatusBadRequest {
		t.Errorf("superseded code: status = %d, want 400", status)
	}
	status, token := pair(second, "my-pc")
	if status != http.StatusOK || token == "" {
		t.Fatalf("newest code: status = %d, token = %q; want 200 and a token", status, token)
	}
	if status, _ := pair(second, "my-pc"); status != http.StatusBadRequest {
		t.Errorf("reused code: status = %d, want 400 (codes are single-use)", status)
	}
}

func TestPairRejectsOverlongMachineName(t *testing.T) {
	ts := newTestServer(t)
	body, _ := json.Marshal(map[string]string{"pairing_code": "ABCD2345", "machine_name": strings.Repeat("m", maxMachineNameLen+1)})
	resp, err := ts.client(t).Post(ts.URL+"/pair", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("pair request: %v", err)
	}
	defer resp.Body.Close()
	var out struct {
		Error string `json:"error"`
	}
	json.NewDecoder(resp.Body).Decode(&out)
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(out.Error, "too long") {
		t.Errorf("status = %d, error = %q; want 400 mentioning too long", resp.StatusCode, out.Error)
	}
}
