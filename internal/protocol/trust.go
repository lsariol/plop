package protocol

import (
	"crypto/ed25519"
	"errors"
)

// StatementKind says what a Statement claims.
type StatementKind string

const (
	Approval   StatementKind = "approval"
	Revocation StatementKind = "revocation"
)

// Statement is one device's signed word on whether another belongs to the account.
type Statement struct {
	Kind     StatementKind `json:"kind"`
	By       ID            `json:"by"`
	SignPub  Bytes         `json:"by_sign_pub"` // By's signing key, so it can be checked once By is gone
	Subject  ID            `json:"subject"`
	IssuedAt uint64        `json:"issued_at"`
	Sig      Bytes         `json:"sig"`
}

func (s Statement) bytes(account ID) []byte {
	return tuple(string(s.Kind), account[:], s.By[:], s.Subject[:], u64(s.IssuedAt))
}

// State signs a statement about subject at the given Unix time.
func (i *Identity) State(kind StatementKind, account, subject ID, unix uint64) Statement {
	s := Statement{Kind: kind, By: i.DeviceID(), SignPub: Bytes(i.SignPub()), Subject: subject, IssuedAt: unix}
	s.Sig = ed25519.Sign(i.Sign, s.bytes(account))
	return s
}

// Verify checks the statement was signed by the device it names.
func (s Statement) Verify(account ID) error {
	if s.Kind != Approval && s.Kind != Revocation {
		return errors.New("protocol: unknown kind of statement")
	}
	if len(s.SignPub) != ed25519.PublicKeySize || DeviceID(ed25519.PublicKey(s.SignPub)) != s.By {
		return errors.New("protocol: the signing key isn't the statement's signer")
	}
	return verify(s.SignPub, s.bytes(account), s.Sig)
}

// Trusted works out which devices me trusts. It always trusts itself, even once revoked.
func Trusted(account, me ID, statements []Statement) map[ID]bool {
	approvals := make(map[ID][]ID)
	revocations := make(map[ID][]ID)
	for _, s := range statements {
		if s.Verify(account) != nil {
			continue
		}
		if s.Kind == Approval {
			approvals[s.By] = append(approvals[s.By], s.Subject)
		} else {
			revocations[s.By] = append(revocations[s.By], s.Subject)
		}
	}
	revoked := make(map[ID]bool)
	for by := range follow(me, approvals, nil) {
		for _, subject := range revocations[by] {
			revoked[subject] = true
		}
	}
	return follow(me, approvals, revoked)
}

// follow returns me and every device reachable from it through edges without entering skip.
func follow(me ID, edges map[ID][]ID, skip map[ID]bool) map[ID]bool {
	seen := map[ID]bool{me: true}
	queue := []ID{me}
	for len(queue) > 0 {
		next := queue[0]
		queue = queue[1:]
		for _, to := range edges[next] {
			if !seen[to] && !skip[to] {
				seen[to] = true
				queue = append(queue, to)
			}
		}
	}
	return seen
}
