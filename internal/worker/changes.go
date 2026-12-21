package worker

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/zion-off/blanc-d1/internal/feed"
)

const (
	handshakeTimeout = 15 * time.Second
	pingInterval     = 30 * time.Second
	pingTimeout      = 10 * time.Second
	maxErrorBody     = 1024

	// maxChangeMessage bounds one message of the change feed. The largest
	// the Worker sends carries an item with every text field at its limit
	// in the characters that take the most bytes in JSON, about 520 KB
	// (worker/test/feed.test.ts checks the Worker stays under this bound).
	maxChangeMessage = 1 << 20
)

// Dial opens the change feed. With a known cursor the Worker resumes after
// it, sending what was missed.
func (c *Client) Dial(ctx context.Context, from feed.Cursor) (feed.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	endpoint := c.base.JoinPath("v1", "changes")
	if from.Known {
		endpoint.RawQuery = url.Values{"after": {strconv.FormatInt(from.Seq, 10)}}.Encode()
	}
	conn, resp, err := websocket.Dial(ctx, endpoint.String(), &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + c.token}},
	})
	if err != nil {
		if resp != nil {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
			return nil, failure(resp.StatusCode, body)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("reach the Worker's change feed at %s: %w", c.host, err)
	}
	conn.SetReadLimit(maxChangeMessage)
	return newSocket(conn, pingInterval, pingTimeout), nil
}

type Socket struct {
	conn *websocket.Conn
	stop context.CancelFunc

	mu      sync.Mutex
	pingErr error
}

func newSocket(conn *websocket.Conn, interval, timeout time.Duration) *Socket {
	ctx, stop := context.WithCancel(context.Background())
	s := &Socket{conn: conn, stop: stop}
	go s.keepAlive(ctx, interval, timeout)
	return s
}

func (s *Socket) keepAlive(ctx context.Context, interval, timeout time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		pingCtx, cancel := context.WithTimeout(ctx, timeout)
		err := s.conn.Ping(pingCtx)
		cancel()
		if err != nil && ctx.Err() == nil {
			s.mu.Lock()
			s.pingErr = fmt.Errorf("the Worker stopped answering pings: %w", err)
			s.mu.Unlock()
			s.conn.CloseNow()
			return
		}
	}
}

func (s *Socket) Read(ctx context.Context) ([]byte, error) {
	_, payload, err := s.conn.Read(ctx)
	if err != nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.pingErr != nil {
			return nil, s.pingErr
		}
	}
	return payload, err
}

func (s *Socket) Write(ctx context.Context, payload []byte) error {
	return s.conn.Write(ctx, websocket.MessageText, payload)
}

func (s *Socket) Close() error {
	s.stop()
	return s.conn.Close(websocket.StatusNormalClosure, "")
}
