package worker

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// silencer relays TCP connections to an address until it is told to
// silence them: from then on the connections open at that moment pass no
// more bytes, like connections that died while the machine slept, and new
// connections work.
type silencer struct {
	listener net.Listener
	mu       sync.Mutex
	open     []*atomic.Bool
}

func newSilencer(t *testing.T, target string) *silencer {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &silencer{listener: listener}
	t.Cleanup(func() { listener.Close() })
	go s.serve(target)
	return s
}

func (s *silencer) serve(target string) {
	for {
		client, err := s.listener.Accept()
		if err != nil {
			return
		}
		server, err := net.Dial("tcp", target)
		if err != nil {
			client.Close()
			continue
		}
		silenced := &atomic.Bool{}
		s.mu.Lock()
		s.open = append(s.open, silenced)
		s.mu.Unlock()
		go relay(server, client, silenced)
		go relay(client, server, silenced)
	}
}

func relay(to, from net.Conn, silenced *atomic.Bool) {
	defer to.Close()
	buf := make([]byte, 32<<10)
	for {
		n, err := from.Read(buf)
		if n > 0 && !silenced.Load() {
			if _, werr := to.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *silencer) silenceOpenConnections() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, silenced := range s.open {
		silenced.Store(true)
	}
}

func TestARequestAfterTheConnectionDiedGoesOutOnANewOne(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{}`)
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	t.Cleanup(server.Close)
	relay := newSilencer(t, server.Listener.Addr().String())

	transport := newTransport(keepalive{sendPing: 50 * time.Millisecond, timeout: 50 * time.Millisecond})
	transport.TLSClientConfig = server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	const timeout = 5 * time.Second
	client, err := New("https://"+relay.listener.Addr().String(), "0123456789abcdef0123456789abcdef", &http.Client{Timeout: timeout, Transport: transport})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Call(context.Background(), "lists.all", nil); err != nil {
		t.Fatal(err)
	}

	relay.silenceOpenConnections()
	time.Sleep(300 * time.Millisecond)
	started := time.Now()
	_, err = client.Call(context.Background(), "lists.all", nil)

	if err != nil || time.Since(started) > timeout/2 {
		t.Fatalf("Call = %v after %v, want an answer well before the %v timeout", err, time.Since(started), timeout)
	}
}
