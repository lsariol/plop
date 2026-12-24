package protocol

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"testing"
)

// TestDirectVectors checks the signatures devices put on the direct route's session descriptions, which the server only passes on.
func TestDirectVectors(t *testing.T) {
	var shared vectors
	readVectors(t, vectorsPath, &shared)
	var v struct {
		Account     ID     `json:"account_id"`
		Transfer    ID     `json:"transfer_id"`
		Session     ID     `json:"session"`
		Sender      string `json:"sender"`
		Destination string `json:"destination"`
		OfferSDP    string `json:"offer_sdp"`
		OfferSig    Bytes  `json:"offer_sig"`
		AnswerSDP   string `json:"answer_sdp"`
		AnswerSig   Bytes  `json:"answer_sig"`
	}
	readVectors(t, "../../protocol/vectors/direct.json", &v)
	devices := map[string]*Identity{}
	for _, d := range shared.Devices {
		devices[d.Name] = d.identity(t)
	}
	from, to := devices[v.Sender], devices[v.Destination]
	if from == nil || to == nil {
		t.Fatalf("no devices called %q and %q in v1.json", v.Sender, v.Destination)
	}
	sender, destination := from.DeviceID(), to.DeviceID()
	offer, answer := sha256.Sum256([]byte(v.OfferSDP)), sha256.Sum256([]byte(v.AnswerSDP))
	signed := func(label string, hashes ...[]byte) []byte {
		return tuple(label, append([][]byte{v.Account[:], v.Transfer[:], v.Session[:], sender[:], destination[:]}, hashes...)...)
	}
	if err := verify(from.SignPub(), signed("direct-offer", offer[:]), v.OfferSig); err != nil {
		t.Error("offer:", err)
	}
	if err := verify(to.SignPub(), signed("direct-answer", offer[:], answer[:]), v.AnswerSig); err != nil {
		t.Error("answer:", err)
	}
}

func readVectors(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}
