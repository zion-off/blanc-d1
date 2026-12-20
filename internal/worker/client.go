package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
)

const (
	maxResponseBytes = 64 << 20
	requestTimeout   = 2 * time.Minute
)

// keepalive is how idle HTTP/2 connections are checked: a connection that
// has been silent for sendPing is pinged, and closed when the ping is not
// answered within timeout, so a request after a connection died while the
// machine slept goes out on a new one instead of waiting for
// requestTimeout.
type keepalive struct {
	sendPing, timeout time.Duration
}

var defaultKeepalive = keepalive{sendPing: 15 * time.Second, timeout: 5 * time.Second}

// ErrAnswerTooLarge is the failure of a call whose answer is larger than
// blanc-store-d1 reads.
var ErrAnswerTooLarge = fmt.Errorf("the Worker's answer is larger than %d MiB, the most blanc-store-d1 reads", maxResponseBytes>>20)

type Error struct {
	Kind    string
	Message string
	// Entry names the entry of a batch write that failed, if one did.
	Entry *Entry
}

// Entry is an entry of a batch write: its position and the item it names.
type Entry struct {
	Index int
	ID    int64
}

func (e *Error) Error() string { return e.Message }

type Client struct {
	base  *url.URL
	host  string
	token string
	http  *http.Client
}

func New(rawURL, token string, httpClient *http.Client) (*Client, error) {
	base, err := parseURL(rawURL)
	if err != nil {
		return nil, err
	}
	if token == "" || strings.IndexFunc(token, unicode.IsSpace) >= 0 {
		return nil, errors.New("store.d1.token must be set and must not contain whitespace")
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: requestTimeout, Transport: newTransport(defaultKeepalive)}
	}
	return &Client{base: base, host: base.Host, token: token, http: httpClient}, nil
}

func newTransport(k keepalive) *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.HTTP2 = &http.HTTP2Config{SendPingTimeout: k.sendPing, PingTimeout: k.timeout}
	return transport
}

func parseURL(raw string) (*url.URL, error) {
	base, err := url.Parse(raw)
	if err != nil || base.Host == "" {
		return nil, fmt.Errorf("store.d1.url %q is not a valid URL", raw)
	}
	loopback := isLoopback(base.Hostname())
	if base.Scheme != "https" && !(base.Scheme == "http" && loopback) {
		return nil, errors.New("store.d1.url must use https, because the token is sent with every request")
	}
	if base.User != nil {
		return nil, errors.New("store.d1.url must not contain credentials")
	}
	return base, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (c *Client) Host() string { return c.host }

func (c *Client) Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	if len(params) == 0 {
		params = json.RawMessage("{}")
	}
	endpoint := c.base.JoinPath("v1", method).String()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(params))
	if err != nil {
		return nil, fmt.Errorf("build request for %s: %w", method, err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return nil, fmt.Errorf("reach the Worker at %s: %w", c.host, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read the Worker's answer to %s: %w", method, err)
	}
	if len(body) > maxResponseBytes {
		return nil, fmt.Errorf("%s: %w", method, ErrAnswerTooLarge)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, failure(resp.StatusCode, body)
	}
	return json.RawMessage(bytes.TrimSpace(body)), nil
}

func failure(status int, body []byte) error {
	if status == http.StatusRequestEntityTooLarge {
		return &Error{Kind: "invalid", Message: "the request is too large for Cloudflare to pass to the Worker (HTTP 413, a limit of 100 MB on most plans); send fewer entries at a time"}
	}
	var payload struct {
		Error struct {
			Kind    string `json:"kind"`
			Message string `json:"message"`
			Index   *int   `json:"index"`
			ID      int64  `json:"id"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Error.Kind == "" {
		return &Error{Kind: "internal", Message: fmt.Sprintf("the Worker answered HTTP %d without an error body", status)}
	}
	failed := &Error{Kind: payload.Error.Kind, Message: payload.Error.Message}
	if payload.Error.Index != nil {
		failed.Entry = &Entry{Index: *payload.Error.Index, ID: payload.Error.ID}
	}
	return failed
}
