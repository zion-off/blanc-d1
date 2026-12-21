package backend_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/zion-off/blanc-d1/internal/backend"
	"github.com/zion-off/blanc-d1/internal/feed"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
)

// modelWorker stands in for the Worker, the way blanc sees it through the
// feed. A socket hears a change committed while it is open when the scope
// the Worker holds for it passes the change. A new socket hears every list
// until a scope it sends takes effect, scopeDelay after it was sent, and the
// Worker confirms each scope. Every other request is answered at once.
type modelWorker struct {
	dialDelay, scopeDelay time.Duration
	// applied receives each scope as it takes effect.
	applied chan feed.Scope

	mu      sync.Mutex
	seq     int
	sockets []*modelSocket
}

type modelSocket struct {
	worker   *modelWorker
	incoming chan []byte
	closed   chan struct{}
	once     sync.Once
	scope    feed.Scope
}

func (w *modelWorker) Dial(ctx context.Context, from feed.Cursor) (feed.Conn, error) {
	select {
	case <-time.After(w.dialDelay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	socket := &modelSocket{worker: w, incoming: make(chan []byte, 64), closed: make(chan struct{}), scope: feed.Scope{AllLists: true}}
	w.sockets = append(w.sockets, socket)
	socket.incoming <- []byte(`{"seq":` + strconv.Itoa(w.seq) + `}`)
	return socket, nil
}

func (w *modelWorker) Call(context.Context, string, json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{"statuses":[],"list":{"id":1}}`), nil
}

func (w *modelWorker) Host() string { return "worker.example" }

// commit records an item change in list and relays it.
func (w *modelWorker) commit(list int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seq++
	change := `{"entity":"item","op":"created","list_id":` + strconv.FormatInt(list, 10) + `,"ref":"` + strconv.Itoa(w.seq) + `"}`
	for _, socket := range w.sockets {
		if socket.scope.AllLists || slices.Contains(socket.scope.ListIDs, list) {
			socket.incoming <- []byte(`{"seq":` + strconv.Itoa(w.seq) + `,"change":` + change + `}`)
		}
	}
}

func (s *modelSocket) Read(ctx context.Context) ([]byte, error) {
	select {
	case payload := <-s.incoming:
		return payload, nil
	case <-s.closed:
		return nil, errors.New("closed")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *modelSocket) Write(_ context.Context, payload []byte) error {
	var scope feed.Scope
	if err := json.Unmarshal(payload, &scope); err != nil {
		return err
	}
	time.AfterFunc(s.worker.scopeDelay, func() {
		s.worker.mu.Lock()
		defer s.worker.mu.Unlock()
		s.scope = scope
		s.incoming <- []byte(`{"seq":` + strconv.Itoa(s.worker.seq) + `,"watched":true}`)
		if s.worker.applied != nil {
			s.worker.applied <- scope
		}
	})
	return nil
}

func (s *modelSocket) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

// host is blanc on the other end of blanc-store-d1's standard input and
// output.
type host struct {
	t        *testing.T
	in       *io.PipeWriter
	messages chan map[string]json.RawMessage
}

func serve(t *testing.T, worker *modelWorker) *host {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	out := jsonrpc.NewWriter(outW)
	store := backend.New(log, func(string, string) (backend.Remote, error) { return worker, nil }, out)
	server := store.Server()
	done := make(chan struct{})
	go func() {
		defer close(done)
		server.Serve(context.Background(), inR, out)
	}()
	h := &host{t: t, in: inW, messages: make(chan map[string]json.RawMessage, 64)}
	go func() {
		scanner := bufio.NewScanner(outR)
		for scanner.Scan() {
			var message map[string]json.RawMessage
			json.Unmarshal(scanner.Bytes(), &message)
			h.messages <- message
		}
	}()
	t.Cleanup(func() {
		inW.Close()
		<-done
		store.Close()
		outW.Close()
	})
	return h
}

// send writes messages in one go, without waiting for any answer.
func (h *host) send(messages ...string) {
	h.t.Helper()
	var all []byte
	for _, message := range messages {
		all = append(append(all, message...), '\n')
	}
	if _, err := h.in.Write(all); err != nil {
		h.t.Fatal(err)
	}
}

// awaitReply waits for the answer to the request with id, failing on an
// error.
func (h *host) awaitReply(id string) {
	h.t.Helper()
	for {
		message := h.next("the answer to request " + id)
		if string(message["id"]) != id {
			continue
		}
		if message["error"] != nil {
			h.t.Fatalf("request %s failed: %s", id, message["error"])
		}
		return
	}
}

// awaitEvent waits for a change event.
func (h *host) awaitEvent() string {
	h.t.Helper()
	for {
		message := h.next("a change event")
		if string(message["method"]) == `"changes.event"` {
			return string(message["params"])
		}
	}
}

func (h *host) next(what string) map[string]json.RawMessage {
	h.t.Helper()
	select {
	case message := <-h.messages:
		return message
	case <-time.After(2 * time.Second):
		h.t.Fatalf("waited in vain for %s", what)
		return nil
	}
}

func TestAChangeInAWatchedListReachesTheHost(t *testing.T) {
	worker := &modelWorker{}
	h := serve(t, worker)
	h.send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":` + initParams + `}`)
	h.awaitReply("1")
	h.send(`{"jsonrpc":"2.0","id":2,"method":"changes.subscribe","params":{"subscription_id":"s"}}`)
	h.awaitReply("2")

	h.send(
		`{"jsonrpc":"2.0","method":"changes.watch","params":{"subscription_id":"s","scope":{"all_lists":false,"list_ids":[1]}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"lists.get","params":{"id":1}}`,
	)
	h.awaitReply("3")
	worker.commit(1)

	if got, want := h.awaitEvent(), `{"subscription_id":"s","change":{"entity":"item","op":"created","list_id":1,"ref":"1"}}`; got != want {
		t.Errorf("event = %s, want %s", got, want)
	}
}

func TestAChangeAfterAReadThatFollowedSubscribeAndWatchIsDelivered(t *testing.T) {
	worker := &modelWorker{dialDelay: 50 * time.Millisecond, scopeDelay: 50 * time.Millisecond}
	h := serve(t, worker)
	h.send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":` + initParams + `}`)
	h.awaitReply("1")

	h.send(
		`{"jsonrpc":"2.0","id":2,"method":"changes.subscribe","params":{"subscription_id":"s"}}`,
		`{"jsonrpc":"2.0","method":"changes.watch","params":{"subscription_id":"s","scope":{"all_lists":false,"list_ids":[1]}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"lists.get","params":{"id":1}}`,
	)
	h.awaitReply("3")
	worker.commit(1)

	if got, want := h.awaitEvent(), `{"subscription_id":"s","change":{"entity":"item","op":"created","list_id":1,"ref":"1"}}`; got != want {
		t.Errorf("event = %s, want %s", got, want)
	}
}

func TestAChangeAfterAReadThatFollowedAWiderWatchIsDelivered(t *testing.T) {
	worker := &modelWorker{scopeDelay: 50 * time.Millisecond, applied: make(chan feed.Scope, 4)}
	h := serve(t, worker)
	h.send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":` + initParams + `}`)
	h.awaitReply("1")
	h.send(`{"jsonrpc":"2.0","id":2,"method":"changes.subscribe","params":{"subscription_id":"s"}}`)
	h.awaitReply("2")
	h.send(`{"jsonrpc":"2.0","method":"changes.watch","params":{"subscription_id":"s","scope":{"all_lists":false,"list_ids":[1]}}}`)
	<-worker.applied

	h.send(
		`{"jsonrpc":"2.0","method":"changes.watch","params":{"subscription_id":"s","scope":{"all_lists":false,"list_ids":[2]}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"lists.get","params":{"id":2}}`,
	)
	h.awaitReply("3")
	worker.commit(2)

	if got, want := h.awaitEvent(), `{"subscription_id":"s","change":{"entity":"item","op":"created","list_id":2,"ref":"1"}}`; got != want {
		t.Errorf("event = %s, want %s", got, want)
	}
}
