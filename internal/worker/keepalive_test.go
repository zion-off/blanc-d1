package worker

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestASocketWhosePeerStopsAnsweringPingsIsClosed(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		<-release
	}))
	defer server.Close()
	defer close(release)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	socket := newSocket(conn, 10*time.Millisecond, 30*time.Millisecond)
	defer socket.Close()

	_, err = socket.Read(ctx)
	if err == nil || ctx.Err() != nil || !strings.Contains(err.Error(), "stopped answering pings") {
		t.Fatalf("Read = %v (context %v), want the failed ping reported", err, ctx.Err())
	}
}
