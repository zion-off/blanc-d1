package worker_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/zion-off/blanc-d1/internal/feed"
	"github.com/zion-off/blanc-d1/internal/worker"
)

func feedServer(t *testing.T, handle func(ctx context.Context, conn *websocket.Conn, r *http.Request)) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/base/v1/changes" || r.Header.Get("Authorization") != "Bearer "+token {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			w.Write([]byte(`{"error":{"kind":"unauthorized","message":"Unauthorized"}}`))
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		handle(r.Context(), conn, r)
	}))
	t.Cleanup(server.Close)
	return server
}

func clientFor(t *testing.T, server *httptest.Server, token string) *worker.Client {
	t.Helper()
	client, err := worker.New(server.URL+"/base", token, nil)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestDialOpensTheFeedWithTheTokenAndExchangesText(t *testing.T) {
	received := make(chan string, 1)
	client := clientFor(t, feedServer(t, func(ctx context.Context, conn *websocket.Conn, _ *http.Request) {
		conn.Write(ctx, websocket.MessageText, []byte(`{"entity":"list"}`))
		_, scope, err := conn.Read(ctx)
		if err == nil {
			received <- string(scope)
		}
	}), token)

	conn, err := client.Dial(context.Background(), feed.Cursor{})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer conn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	got, err := conn.Read(ctx)
	if err != nil || string(got) != `{"entity":"list"}` {
		t.Fatalf("Read = %q, %v", got, err)
	}
	if err := conn.Write(ctx, []byte(`{"all_lists":true}`)); err != nil {
		t.Fatalf("Write: %v", err)
	}
	select {
	case scope := <-received:
		if scope != `{"all_lists":true}` {
			t.Errorf("server received %q", scope)
		}
	case <-ctx.Done():
		t.Fatal("the server received nothing")
	}
}

func TestDialResumesAfterAKnownCursorOnly(t *testing.T) {
	queries := make(chan string, 2)
	client := clientFor(t, feedServer(t, func(_ context.Context, _ *websocket.Conn, r *http.Request) {
		queries <- r.URL.RawQuery
	}), token)

	for _, from := range []feed.Cursor{{}, {Seq: 42, Known: true}} {
		conn, err := client.Dial(context.Background(), from)
		if err != nil {
			t.Fatal(err)
		}
		conn.Close()
	}

	if first, second := <-queries, <-queries; first != "" || second != "after=42" {
		t.Errorf("queries = %q, %q", first, second)
	}
}

func TestDialReportsARejectedTokenAsAWorkerError(t *testing.T) {
	client := clientFor(t, feedServer(t, nil), "ffffffffffffffffffffffffffffffff")

	_, err := client.Dial(context.Background(), feed.Cursor{})

	var remote *worker.Error
	if !errors.As(err, &remote) || remote.Kind != "unauthorized" {
		t.Fatalf("Dial = %v, want an unauthorized Worker error", err)
	}
}

func TestDialFailsWhenTheWorkerIsUnreachable(t *testing.T) {
	client, err := worker.New("http://127.0.0.1:1", token, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := client.Dial(context.Background(), feed.Cursor{}); err == nil {
		t.Fatal("Dial succeeded against a closed port")
	}
}

func TestReadEndsWhenTheServerClosesTheFeed(t *testing.T) {
	client := clientFor(t, feedServer(t, func(_ context.Context, conn *websocket.Conn, _ *http.Request) {
		conn.Close(websocket.StatusGoingAway, "restarting")
	}), token)
	conn, err := client.Dial(context.Background(), feed.Cursor{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := conn.Read(ctx); err == nil {
		t.Fatal("Read succeeded after the server closed the feed")
	}
}

// A change carrying an item with every text field at its limit is about
// 520 KB of JSON, far over the 32 KiB a WebSocket reader takes by default.
// This one is larger still.
func TestReadTakesAChangeCarryingTheLargestItemTheWorkerStores(t *testing.T) {
	large := append([]byte(`{"seq":1,"change":{"item":{"notes":"`), bytes.Repeat([]byte(`\u0001`), 100_000)...)
	large = append(large, `"}}}`...)
	client := clientFor(t, feedServer(t, func(ctx context.Context, conn *websocket.Conn, _ *http.Request) {
		conn.Write(ctx, websocket.MessageText, large)
		conn.Read(ctx)
	}), token)
	conn, err := client.Dial(context.Background(), feed.Cursor{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	got, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("Read a %d-byte change: %v", len(large), err)
	}
	if !bytes.Equal(got, large) {
		t.Errorf("Read returned %d bytes, want the %d sent", len(got), len(large))
	}
}
