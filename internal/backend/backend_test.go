package backend_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zion-off/blanc-d1/internal/backend"
	"github.com/zion-off/blanc-d1/internal/feed"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
	"github.com/zion-off/blanc-d1/internal/worker"
)

const secret = "0123456789abcdef0123456789abcdef"

type call struct {
	method string
	params string
}

type fakeSocket struct {
	incoming chan []byte
	written  chan []byte
	closed   chan struct{}
	once     sync.Once
}

func newFakeSocket() *fakeSocket {
	return &fakeSocket{incoming: make(chan []byte, 8), written: make(chan []byte, 8), closed: make(chan struct{})}
}

func (s *fakeSocket) Read(ctx context.Context) ([]byte, error) {
	select {
	case payload := <-s.incoming:
		return payload, nil
	case <-s.closed:
		return nil, errors.New("closed")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *fakeSocket) Write(_ context.Context, payload []byte) error {
	s.written <- payload
	return nil
}

func (s *fakeSocket) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

type fakeRemote struct {
	mu      sync.Mutex
	calls   []call
	result  string
	err     error
	failOn  string
	dialErr error
	sockets []*fakeSocket
	// seedGate, when set, holds statuses.seed until it is closed.
	seedGate chan struct{}
}

func (f *fakeRemote) Dial(context.Context, feed.Cursor) (feed.Conn, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.dialErr != nil {
		return nil, f.dialErr
	}
	socket := newFakeSocket()
	f.sockets = append(f.sockets, socket)
	return socket, nil
}

type notified struct {
	method string
	params string
}

type fakeNotifier struct{ sent chan notified }

func (n fakeNotifier) Notify(method string, params any) error {
	encoded, _ := json.Marshal(params)
	n.sent <- notified{method, string(encoded)}
	return nil
}

func (f *fakeRemote) Host() string { return "worker.example" }

func (f *fakeRemote) Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	f.mu.Lock()
	gate := f.seedGate
	f.mu.Unlock()
	if method == "statuses.seed" && gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call{method, string(params)})
	if f.err != nil && (f.failOn == "" || f.failOn == method) {
		return nil, f.err
	}
	return json.RawMessage(f.result), nil
}

type fixture struct {
	backend *backend.Backend
	remote  *fakeRemote
	sent    chan notified
	logs    *bytes.Buffer
	url     string
	token   string
}

func newFixture() *fixture {
	f := &fixture{remote: &fakeRemote{result: `{"ok":true}`}, logs: &bytes.Buffer{}, sent: make(chan notified, 8)}
	log := slog.New(slog.NewTextHandler(f.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	f.backend = backend.New(log, func(url, token string) (backend.Remote, error) {
		f.url, f.token = url, token
		if url == "" {
			return nil, errors.New("store.d1.url must be set")
		}
		return f.remote, nil
	}, fakeNotifier{f.sent})
	return f
}

func (f *fakeRemote) methods() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var methods []string
	for _, c := range f.calls {
		methods = append(methods, c.method)
	}
	return methods
}

// calledExcept returns the calls other than the background seed.
func (f *fakeRemote) calledExcept(method string) []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	var calls []call
	for _, c := range f.calls {
		if c.method != method {
			calls = append(calls, c)
		}
	}
	return calls
}

const initParams = `{"protocol_version":2,"options":{"url":"https://worker.example","token":"` + secret + `"},"builtin_statuses":[{"key":"todo"}]}`

// initialize initializes the backend and, unless the seed is held, waits
// until the background seed has reached the Worker.
func (f *fixture) initialize(t *testing.T) {
	t.Helper()
	if _, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.backend.Close)
	if f.remote.seedGate != nil {
		return
	}
	for deadline := time.Now().Add(5 * time.Second); !slices.Contains(f.remote.methods(), "statuses.seed"); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the built-in statuses were not seeded")
		}
	}
}

func rpcError(t *testing.T, err error) *jsonrpc.Error {
	t.Helper()
	var rpc *jsonrpc.Error
	if !errors.As(err, &rpc) {
		t.Fatalf("err = %v, want a *jsonrpc.Error", err)
	}
	return rpc
}

func TestInitializeConnectsAndReportsTheChangeFeedWithoutWaitingForTheSeed(t *testing.T) {
	f := newFixture()
	f.remote.seedGate = make(chan struct{})
	defer close(f.remote.seedGate)

	result, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams))

	if err != nil {
		t.Fatal(err)
	}
	defer f.backend.Close()
	var reply struct {
		ProtocolVersion int             `json:"protocol_version"`
		Name            string          `json:"name"`
		Capabilities    map[string]bool `json:"capabilities"`
	}
	if err := json.Unmarshal(result, &reply); err != nil {
		t.Fatal(err)
	}
	if reply.ProtocolVersion != 2 || reply.Name != "d1" || !reply.Capabilities["changes"] {
		t.Errorf("reply = %+v", reply)
	}
	if f.url != "https://worker.example" || f.token != secret {
		t.Errorf("connected with url %q and token %q", f.url, f.token)
	}
}

func TestReadsDoNotWaitForTheSeedButWritesDo(t *testing.T) {
	f := newFixture()
	f.remote.seedGate = make(chan struct{})
	f.initialize(t)

	if _, err := f.backend.Handle(context.Background(), "lists.all", nil); err != nil {
		t.Fatal(err)
	}
	written := make(chan error, 1)
	go func() {
		_, err := f.backend.Handle(context.Background(), "lists.create", json.RawMessage(`{}`))
		written <- err
	}()
	select {
	case <-written:
		t.Fatal("a write went ahead of the seed")
	case <-time.After(50 * time.Millisecond):
	}
	close(f.remote.seedGate)

	if err := <-written; err != nil {
		t.Fatal(err)
	}
	want := []string{"lists.all", "statuses.seed", "lists.create"}
	if got := f.remote.methods(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("calls = %v, want %v", got, want)
	}
	if seed := f.remote.calls[1]; seed.params != `{"statuses":[{"key":"todo"}]}` {
		t.Errorf("seed params = %s", seed.params)
	}
}

func TestRetentionReadsDoNotWaitForTheSeedButSweepsAndRetentionChangesDo(t *testing.T) {
	f := newFixture()
	f.remote.seedGate = make(chan struct{})
	f.initialize(t)

	if _, err := f.backend.Handle(context.Background(), "retention.get", nil); err != nil {
		t.Fatal(err)
	}
	written := make(chan error, 2)
	for _, method := range []string{"lists.sweep", "retention.set"} {
		go func() {
			_, err := f.backend.Handle(context.Background(), method, json.RawMessage(`{}`))
			written <- err
		}()
	}
	select {
	case <-written:
		t.Fatal("a write went ahead of the seed")
	case <-time.After(50 * time.Millisecond):
	}
	close(f.remote.seedGate)

	for range 2 {
		if err := <-written; err != nil {
			t.Fatal(err)
		}
	}
	got := f.remote.methods()
	if len(got) == 4 {
		slices.Sort(got[2:]) // the two writes run concurrently
	}
	want := []string{"retention.get", "statuses.seed", "lists.sweep", "retention.set"}
	if !slices.Equal(got, want) {
		t.Errorf("calls = %v, want %v, the writes in any order", got, want)
	}
}

func TestStatusReadsWaitForTheSeedAndStatusesAllAnswersWithItsResult(t *testing.T) {
	f := newFixture()
	f.remote.seedGate = make(chan struct{})
	f.remote.result = `{"statuses":[{"key":"todo"}]}`
	f.initialize(t)

	type answer struct {
		result json.RawMessage
		err    error
	}
	answered := make(chan answer, 1)
	go func() {
		result, err := f.backend.Handle(context.Background(), "statuses.all", nil)
		answered <- answer{result, err}
	}()
	select {
	case <-answered:
		t.Fatal("statuses.all went ahead of the seed")
	case <-time.After(50 * time.Millisecond):
	}
	close(f.remote.seedGate)

	got := <-answered
	if got.err != nil || string(got.result) != f.remote.result {
		t.Fatalf("statuses.all = %s, %v", got.result, got.err)
	}
	if _, err := f.backend.Handle(context.Background(), "statuses.all", nil); err != nil {
		t.Fatal(err)
	}
	want := []string{"statuses.seed", "statuses.all"}
	if got := f.remote.methods(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("calls = %v, want %v: the first statuses.all is answered by the seed", got, want)
	}
}

func TestInitializeRefusesAnotherProtocolVersion(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(`{"protocol_version":1,"options":{}}`))

	got := rpcError(t, err)
	if got.Code != jsonrpc.CodeDomain || got.Kind != "invalid" || got.Message != "protocol version 1 is not supported; this store speaks version 2" {
		t.Errorf("err = %+v", got)
	}
}

func TestInitializeReportsAnUnusableOption(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(`{"protocol_version":2,"options":{}}`))

	if got := rpcError(t, err); got.Code != jsonrpc.CodeInvalidParams || !strings.Contains(got.Message, "store.d1.url") {
		t.Errorf("err = %+v", got)
	}
}

func TestInitializeCanOnlyHappenOnce(t *testing.T) {
	f := newFixture()
	f.initialize(t)

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams))

	if got := rpcError(t, err); got.Code != jsonrpc.CodeInvalidRequest {
		t.Errorf("err = %+v", got)
	}
}

func TestAFailedSeedFailsTheNextWriteAndTheWriteAfterItSeedsAgain(t *testing.T) {
	f := newFixture()
	f.remote.err = &worker.Error{Kind: "unauthorized", Message: "Unauthorized"}
	f.remote.failOn = "statuses.seed"
	f.initialize(t)

	_, err := f.backend.Handle(context.Background(), "lists.create", json.RawMessage(`{}`))

	got := rpcError(t, err)
	if got.Kind != "internal" || !strings.Contains(got.Message, "store.d1.token") {
		t.Errorf("err = %+v, want a hint about the token", got)
	}
	f.remote.mu.Lock()
	f.remote.err = nil
	f.remote.mu.Unlock()
	if _, err := f.backend.Handle(context.Background(), "lists.create", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if got := f.remote.methods(); got[len(got)-2] != "statuses.seed" || got[len(got)-1] != "lists.create" {
		t.Errorf("calls = %v, want the seed again before the write", got)
	}
}

func TestMethodsBeforeInitializeAreRefused(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "lists.all", nil)

	if got := rpcError(t, err); got.Code != jsonrpc.CodeNotInitialized {
		t.Errorf("err = %+v", got)
	}
	if len(f.remote.calls) != 0 {
		t.Errorf("calls = %v, want none", f.remote.calls)
	}
}

func TestEveryStoreMethodIsForwardedWithItsParametersAndResultUntouched(t *testing.T) {
	methods := []string{
		"lists.create", "lists.get", "lists.find_by_name", "lists.all", "lists.summaries", "lists.update", "lists.delete",
		"lists.sweep", "items.get", "items.by_lists", "items.create", "items.update", "items.delete",
		"statuses.create", "statuses.get", "statuses.all", "statuses.delete", "retention.get", "retention.set",
	}
	f := newFixture()
	f.initialize(t)
	f.remote.result = `{"answer":[1,2,3]}`

	for _, method := range methods {
		params := `{"marker":"` + method + `"}`
		result, err := f.backend.Handle(context.Background(), method, json.RawMessage(params))

		if err != nil || string(result) != `{"answer":[1,2,3]}` {
			t.Errorf("%s: result %q, err %v", method, result, err)
		}
		calls := f.remote.calledExcept("statuses.seed")
		if last := calls[len(calls)-1]; last.method != method || last.params != params {
			t.Errorf("%s: forwarded %+v", method, last)
		}
	}
	if calls := f.remote.calledExcept("statuses.seed"); len(calls) != len(methods) {
		t.Errorf("%d calls for %d methods", len(calls), len(methods))
	}
}

func TestAuthorshipAndMetadataTravelBothWaysByteForByte(t *testing.T) {
	const fields = `"created_by":"alice","updated_by":"bob","meta":{"zeta":"1","alpha":"ünï \"q\"","empty":""}`
	cases := map[string]string{
		"lists.create": `{"list":{"id":0,"name":"Work",` + fields + `}}`,
		"items.create": `{"list_id":1,"items":[{"title":"write",` + fields + `}]}`,
		"lists.update": `{"list":{"id":1,"name":"Work","updated_by":"bob","meta":{"k":"v"}},"expected_updated_at":"2026-01-02T03:04:05Z"}`,
		"items.update": `{"updates":[{"id":1,"updated_by":"bob","meta":{},"expected_updated_at":"2026-01-02T03:04:05Z"}]}`,
	}
	for method, params := range cases {
		f := newFixture()
		f.initialize(t)
		f.remote.result = `{"items":[{"id":1,` + fields + `}],"respaced":[]}`

		result, err := f.backend.Handle(context.Background(), method, json.RawMessage(params))

		if err != nil || string(result) != f.remote.result {
			t.Errorf("%s: result %q, err %v", method, result, err)
		}
		if calls := f.remote.calledExcept("statuses.seed"); len(calls) != 1 || calls[0].params != params {
			t.Errorf("%s: forwarded %+v, want %s", method, calls, params)
		}
	}
}

func TestUnknownMethodsAndInternalOnesAreNotFound(t *testing.T) {
	f := newFixture()
	f.initialize(t)

	for _, method := range []string{"lists.explode", "changes.watch", "statuses.seed", ""} {
		_, err := f.backend.Handle(context.Background(), method, nil)

		if got := rpcError(t, err); got.Code != jsonrpc.CodeMethodNotFound {
			t.Errorf("%q: err = %+v", method, got)
		}
	}
}

func TestAFailedEntryOfABatchIsNamedInTheError(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.remote.err = &worker.Error{Kind: "conflict", Message: "item 12 changed", Entry: &worker.Entry{Index: 0, ID: 12}}
	f.remote.failOn = "items.update"

	_, err := f.backend.Handle(context.Background(), "items.update", json.RawMessage(`{"updates":[]}`))

	got := rpcError(t, err)
	if got.Kind != "conflict" || got.Entry == nil || *got.Entry != (jsonrpc.Entry{Index: 0, ID: 12}) {
		t.Errorf("err = %+v", got)
	}
}

func TestShutdownAnswersWithoutTouchingTheWorker(t *testing.T) {
	f := newFixture()

	result, err := f.backend.Handle(context.Background(), "shutdown", nil)

	if err != nil || len(result) != 0 || len(f.remote.calls) != 0 {
		t.Errorf("result %q, err %v, calls %v", result, err, f.remote.calls)
	}
}

func TestWorkerErrorsKeepTheirKindsAndHideInternalDetail(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantKind string
		wantCode int
		wantText string
	}{
		{"not found", &worker.Error{Kind: "not_found", Message: `list "9" not found`}, "not_found", jsonrpc.CodeDomain, `list "9" not found`},
		{"already exists", &worker.Error{Kind: "already_exists", Message: "x"}, "already_exists", jsonrpc.CodeDomain, "x"},
		{"in use", &worker.Error{Kind: "in_use", Message: "x"}, "in_use", jsonrpc.CodeDomain, "x"},
		{"invalid", &worker.Error{Kind: "invalid", Message: "x"}, "invalid", jsonrpc.CodeDomain, "x"},
		{"conflict", &worker.Error{Kind: "conflict", Message: "x"}, "conflict", jsonrpc.CodeDomain, "x"},
		{"unauthorized", &worker.Error{Kind: "unauthorized", Message: "Unauthorized"}, "internal", jsonrpc.CodeDomain, "store.d1.token"},
		{"rate limited", &worker.Error{Kind: "rate_limited", Message: "x"}, "internal", jsonrpc.CodeDomain, "store.d1.token"},
		{"unknown method", &worker.Error{Kind: "unknown_method", Message: "x"}, "internal", jsonrpc.CodeDomain, "lists.all"},
		{"worker failure", &worker.Error{Kind: "internal", Message: "Internal error"}, "internal", jsonrpc.CodeDomain, "Internal error"},
		{"cancelled", context.Canceled, "", jsonrpc.CodeCancelled, "cancelled"},
		{"deadline", context.DeadlineExceeded, "internal", jsonrpc.CodeDomain, "timed out"},
		{"network", errors.New("reach the Worker at worker.example: refused"), "internal", jsonrpc.CodeDomain, "worker.example"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture()
			f.initialize(t)
			f.remote.err = tc.err

			_, err := f.backend.Handle(context.Background(), "lists.all", nil)

			got := rpcError(t, err)
			if got.Kind != tc.wantKind || got.Code != tc.wantCode || !strings.Contains(got.Message, tc.wantText) {
				t.Errorf("got %+v, want kind %q code %d containing %q", got, tc.wantKind, tc.wantCode, tc.wantText)
			}
		})
	}
}

func TestAReadWhoseAnswerIsTooLargeIsInvalidButAWriteIsInternal(t *testing.T) {
	for method, wantKind := range map[string]string{"items.by_lists": "invalid", "statuses.all": "invalid", "items.update": "internal"} {
		f := newFixture()
		f.initialize(t)
		// A status read waits for the seed to finish, so statuses.all below
		// reaches the Worker instead of taking the seed's answer.
		if _, err := f.backend.Handle(context.Background(), "statuses.get", json.RawMessage(`{"key":"todo"}`)); err != nil {
			t.Fatal(err)
		}
		f.remote.err = fmt.Errorf("%s: %w", method, worker.ErrAnswerTooLarge)

		_, err := f.backend.Handle(context.Background(), method, json.RawMessage(`{}`))

		if got := rpcError(t, err); got.Kind != wantKind || !strings.Contains(got.Message, "MiB") {
			t.Errorf("%s: got %+v, want kind %q naming the limit", method, got, wantKind)
		}
	}
}

func TestLogsNameTheMethodAndOutcomeButNeverTheTokenOrTheParameters(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.remote.err = &worker.Error{Kind: "not_found", Message: "not found"}

	f.backend.Handle(context.Background(), "items.create", json.RawMessage(`{"item":{"title":"private note"}}`))
	f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams))

	logs := f.logs.String()
	for _, leaked := range []string{secret, "private note"} {
		if strings.Contains(logs, leaked) {
			t.Errorf("the log contains %q:\n%s", leaked, logs)
		}
	}
	if !strings.Contains(logs, "method=items.create") || !strings.Contains(logs, "kind=not_found") {
		t.Errorf("the log should name the method and kind:\n%s", logs)
	}
}

func subscribeParams(id string) json.RawMessage {
	return json.RawMessage(`{"subscription_id":"` + id + `"}`)
}

func TestSubscribeOpensTheFeedAndRepliesWithTheID(t *testing.T) {
	f := newFixture()
	f.initialize(t)

	result, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	if err != nil || string(result) != `{"subscription_id":"sub-1"}` {
		t.Fatalf("result %q, err %v", result, err)
	}
	f.remote.sockets[0].incoming <- []byte(`{"seq":3,"change":{"entity":"list","op":"created","list_id":1,"ref":"1","list":{"id":1}}}`)
	got := <-f.sent
	want := `{"subscription_id":"sub-1","change":{"entity":"list","op":"created","list_id":1,"ref":"1","list":{"id":1}}}`
	if got.method != "changes.event" || got.params != want {
		t.Errorf("notification = %+v", got)
	}
}

func TestSubscribeWaitsForTheSeedSoItsChangesComeBeforeTheStart(t *testing.T) {
	f := newFixture()
	f.remote.seedGate = make(chan struct{})
	f.initialize(t)

	subscribed := make(chan error, 1)
	go func() {
		_, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))
		subscribed <- err
	}()
	select {
	case <-subscribed:
		t.Fatal("changes.subscribe went ahead of the seed")
	case <-time.After(50 * time.Millisecond):
	}
	f.remote.mu.Lock()
	dialled := len(f.remote.sockets)
	f.remote.mu.Unlock()
	if dialled != 0 {
		t.Fatal("the feed was dialled before the seed committed")
	}
	close(f.remote.seedGate)

	if err := <-subscribed; err != nil {
		t.Fatal(err)
	}
	if len(f.remote.sockets) != 1 {
		t.Errorf("dialled %d feeds, want 1", len(f.remote.sockets))
	}
}

func TestWatchPassesTheScopeToTheWorker(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	f.backend.HandleNotification(context.Background(), "changes.watch",
		json.RawMessage(`{"subscription_id":"sub-1","scope":{"all_lists":false,"list_ids":[3]}}`))

	if got := string(<-f.remote.sockets[0].written); got != `{"all_lists":false,"list_ids":[3]}` {
		t.Errorf("scope sent = %s", got)
	}
}

func TestOtherNotificationsAndBrokenWatchesAreIgnored(t *testing.T) {
	f := newFixture()
	f.backend.HandleNotification(context.Background(), "changes.watch", json.RawMessage(`{}`))
	f.initialize(t)

	f.backend.HandleNotification(context.Background(), "changes.other", nil)
	f.backend.HandleNotification(context.Background(), "changes.watch", json.RawMessage(`[`))
	f.backend.HandleNotification(context.Background(), "changes.watch", json.RawMessage(`{"subscription_id":"nobody","scope":{}}`))
}

func TestUnsubscribeClosesTheFeedAndForgetsTheID(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	result, err := f.backend.Handle(context.Background(), "changes.unsubscribe", subscribeParams("sub-1"))

	if err != nil || result != nil {
		t.Fatalf("result %q, err %v", result, err)
	}
	<-f.remote.sockets[0].closed
	if _, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1")); err != nil {
		t.Errorf("the id was not freed: %v", err)
	}
	_, err = f.backend.Handle(context.Background(), "changes.unsubscribe", subscribeParams("nobody"))
	if got := rpcError(t, err); got.Kind != "not_found" {
		t.Errorf("unknown id: err = %+v", got)
	}
}

func TestSubscribeRefusesADuplicateAndAMissingID(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	_, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))
	if got := rpcError(t, err); got.Kind != "already_exists" {
		t.Errorf("duplicate: err = %+v", got)
	}
	_, err = f.backend.Handle(context.Background(), "changes.subscribe", json.RawMessage(`{}`))
	if got := rpcError(t, err); got.Code != jsonrpc.CodeInvalidParams {
		t.Errorf("missing id: err = %+v", got)
	}
	_, err = f.backend.Handle(context.Background(), "changes.unsubscribe", json.RawMessage(`{}`))
	if got := rpcError(t, err); got.Code != jsonrpc.CodeInvalidParams {
		t.Errorf("unsubscribe without id: err = %+v", got)
	}
}

func TestSubscribeBeforeInitializeIsRefused(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	if got := rpcError(t, err); got.Code != jsonrpc.CodeNotInitialized {
		t.Errorf("err = %+v", got)
	}
}

func TestSubscribeExplainsARejectedToken(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.remote.dialErr = &worker.Error{Kind: "unauthorized", Message: "Unauthorized"}

	_, err := f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	got := rpcError(t, err)
	if got.Kind != "internal" || !strings.Contains(got.Message, "store.d1.token") {
		t.Errorf("err = %+v", got)
	}
}

func TestShutdownClosesEveryFeed(t *testing.T) {
	f := newFixture()
	f.initialize(t)
	f.backend.Handle(context.Background(), "changes.subscribe", subscribeParams("sub-1"))

	f.backend.Handle(context.Background(), "shutdown", nil)

	select {
	case <-f.remote.sockets[0].closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the feed stayed open after shutdown")
	}
}
