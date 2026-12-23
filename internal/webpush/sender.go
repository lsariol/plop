// Package webpush wakes web apps through their browsers' push services (RFC 8030, 8291 and 8292).
package webpush

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"sync/atomic"
	"time"
)

const (
	// MaxTTL is the longest a push service is asked to hold a message.
	MaxTTL = 28 * 24 * time.Hour
	// timeout also fits in the time a stopping server has.
	timeout      = 5 * time.Second
	maxAnswer    = 4 << 10
	maxHeader    = 16 << 10
	maxEndpoint  = 2048
	maxPauseHint = MaxTTL
)

// Subscription is where and how to reach one browser.
type Subscription struct {
	Endpoint string
	P256DH   []byte // the browser's public key, uncompressed
	Auth     []byte // its 16-byte secret
}

// Sender signs and sends messages. Client and Hosts are fields only so tests can replace them.
type Sender struct {
	Client *http.Client
	Hosts  []string // push services: a host, or with a leading dot every host below it

	key     *ecdsa.PrivateKey
	public  []byte
	subject string
	now     func() time.Time
}

// New returns a Sender whose key comes from secret; subject is the address push services see as its owner.
func New(secret, subject string, now func() time.Time) (*Sender, error) {
	key, err := deriveKey(secret)
	if err != nil {
		return nil, err
	}
	public, err := key.PublicKey.Bytes()
	if err != nil {
		return nil, fmt.Errorf("web push: encode the public key: %w", err)
	}
	return &Sender{Client: newClient(), Hosts: knownHosts, key: key, public: public, subject: subject, now: now}, nil
}

// PublicKey is what browsers subscribe with, uncompressed.
func (s *Sender) PublicKey() []byte { return bytes.Clone(s.public) }

func newClient() *http.Client {
	dialer := &net.Dialer{Timeout: timeout}
	return &http.Client{
		Timeout: timeout,
		// Only the checked address is called, wherever it points.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			DialContext:            dialer.DialContext,
			TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
			TLSHandshakeTimeout:    timeout,
			ForceAttemptHTTP2:      true,
			MaxIdleConnsPerHost:    2,
			IdleConnTimeout:        time.Minute,
			MaxResponseHeaderBytes: maxHeader,
		},
	}
}

// Failure is a push that wasn't accepted, and what that means for the next one.
type Failure struct {
	Gone       bool // the push service has forgotten the subscription
	Retry      bool // it surely wasn't accepted, and may be later
	Unclear    bool // it was sent whole but not answered: another try could wake the device twice
	RetryAfter time.Duration
	err        error
}

func (f *Failure) Error() string { return "web push: " + f.err.Error() }
func (f *Failure) Unwrap() error { return f.err }

// Send delivers one message to the push service, which holds it for ttl; an error is a *Failure.
func (s *Sender) Send(ctx context.Context, sub Subscription, message []byte, ttl time.Duration) error {
	service, err := s.parseEndpoint(sub.Endpoint)
	if err != nil {
		return &Failure{err: err}
	}
	body, err := encrypt(sub, message)
	if err != nil {
		return &Failure{err: err}
	}
	authorization, err := s.authorize(service)
	if err != nil {
		return &Failure{err: err}
	}

	var written atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				written.Store(true)
			}
		},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, service.String(), bytes.NewReader(body))
	if err != nil {
		return &Failure{err: withoutAddress(service, err)}
	}
	req.Header.Set("Authorization", authorization)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.FormatInt(int64(min(max(ttl, 0), MaxTTL)/time.Second), 10))
	req.Header.Set("Urgency", "high")

	resp, err := s.Client.Do(req)
	if err != nil {
		unclear := written.Load()
		return &Failure{Retry: !unclear, Unclear: unclear, err: withoutAddress(service, err)}
	}
	defer resp.Body.Close()
	io.CopyN(io.Discard, resp.Body, maxAnswer) // so the connection can be used again

	switch code := resp.StatusCode; {
	case code >= 200 && code < 300:
		return nil
	case code == http.StatusNotFound || code == http.StatusGone:
		return &Failure{Gone: true, err: fmt.Errorf("%s has forgotten the subscription: %s", service.Host, resp.Status)}
	case code == http.StatusTooManyRequests || code >= 500:
		return &Failure{Retry: true, RetryAfter: s.retryAfter(resp.Header.Get("Retry-After")),
			err: fmt.Errorf("%s can't take it now: %s", service.Host, resp.Status)}
	default:
		return &Failure{err: fmt.Errorf("%s refused it: %s: check WEBPUSH_SECRET, PUBLIC_ORIGIN and the clock", service.Host, resp.Status)}
	}
}

// withoutAddress names only the service in an error: the rest of the address lets others reach the browser.
func withoutAddress(service *url.URL, err error) error {
	var withURL *url.Error
	if errors.As(err, &withURL) {
		err = withURL.Err
	}
	return fmt.Errorf("%s: %w", service.Host, err)
}

// retryAfter reads the header's seconds or date; anything else counts as absent.
func (s *Sender) retryAfter(header string) time.Duration {
	var wait time.Duration
	if seconds, err := strconv.ParseUint(header, 10, 31); err == nil {
		wait = time.Duration(seconds) * time.Second
	} else if at, err := http.ParseTime(header); err == nil {
		wait = at.Sub(s.now())
	}
	return min(max(wait, 0), maxPauseHint)
}
