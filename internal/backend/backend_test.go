package backend_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/zion-off/blanc-d1/internal/backend"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
	"github.com/zion-off/blanc-d1/internal/worker"
)

const secret = "0123456789abcdef0123456789abcdef"

type call struct {
	method string
	params string
}

type fakeRemote struct {
	mu     sync.Mutex
	calls  []call
	result string
	err    error
	failOn string
}

func (f *fakeRemote) Host() string { return "worker.example" }

func (f *fakeRemote) Call(_ context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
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
	logs    *bytes.Buffer
	url     string
	token   string
}

func newFixture() *fixture {
	f := &fixture{remote: &fakeRemote{result: `{"ok":true}`}, logs: &bytes.Buffer{}}
	log := slog.New(slog.NewTextHandler(f.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	f.backend = backend.New(log, func(url, token string) (backend.Remote, error) {
		f.url, f.token = url, token
		if url == "" {
			return nil, errors.New("store.d1.url must be set")
		}
		return f.remote, nil
	})
	return f
}

const initParams = `{"protocol_version":1,"options":{"url":"https://worker.example","token":"` + secret + `"},"builtin_statuses":[{"key":"todo"}]}`

func (f *fixture) initialize(t *testing.T) {
	t.Helper()
	if _, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams)); err != nil {
		t.Fatal(err)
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

func TestInitializeConnectsSeedsTheBuiltinStatusesAndReportsNoChangeFeed(t *testing.T) {
	f := newFixture()

	result, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams))

	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		ProtocolVersion int             `json:"protocol_version"`
		Name            string          `json:"name"`
		Capabilities    map[string]bool `json:"capabilities"`
	}
	if err := json.Unmarshal(result, &reply); err != nil {
		t.Fatal(err)
	}
	if reply.ProtocolVersion != 1 || reply.Name != "d1" || reply.Capabilities["changes"] {
		t.Errorf("reply = %+v", reply)
	}
	if f.url != "https://worker.example" || f.token != secret {
		t.Errorf("connected with url %q and token %q", f.url, f.token)
	}
	want := []call{{"statuses.seed", `{"statuses":[{"key":"todo"}]}`}}
	if len(f.remote.calls) != 1 || f.remote.calls[0] != want[0] {
		t.Errorf("calls = %v, want %v", f.remote.calls, want)
	}
}

func TestInitializeRefusesAnotherProtocolVersion(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(`{"protocol_version":2,"options":{}}`))

	if got := rpcError(t, err); got.Code != jsonrpc.CodeInvalidParams || !strings.Contains(got.Message, "version 2") {
		t.Errorf("err = %+v", got)
	}
}

func TestInitializeReportsAnUnusableOption(t *testing.T) {
	f := newFixture()

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(`{"protocol_version":1,"options":{}}`))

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

func TestAFailedSeedLeavesTheBackendUninitialized(t *testing.T) {
	f := newFixture()
	f.remote.err = &worker.Error{Kind: "unauthorized", Message: "Unauthorized"}

	_, err := f.backend.Handle(context.Background(), "initialize", json.RawMessage(initParams))

	got := rpcError(t, err)
	if got.Kind != "internal" || !strings.Contains(got.Message, "store.d1.token") {
		t.Errorf("err = %+v, want a hint about the token", got)
	}
	f.remote.err = nil
	if _, err := f.backend.Handle(context.Background(), "lists.all", nil); rpcError(t, err).Code != jsonrpc.CodeNotInitialized {
		t.Error("the backend must stay uninitialized after a failed handshake")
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
		"items.create", "items.get", "items.by_list", "items.update", "items.delete",
		"statuses.create", "statuses.get", "statuses.all", "statuses.delete",
	}
	f := newFixture()
	f.initialize(t)
	f.remote.calls = nil
	f.remote.result = `{"answer":[1,2,3]}`

	for _, method := range methods {
		params := `{"marker":"` + method + `"}`
		result, err := f.backend.Handle(context.Background(), method, json.RawMessage(params))

		if err != nil || string(result) != `{"answer":[1,2,3]}` {
			t.Errorf("%s: result %q, err %v", method, result, err)
		}
		last := f.remote.calls[len(f.remote.calls)-1]
		if last.method != method || last.params != params {
			t.Errorf("%s: forwarded %+v", method, last)
		}
	}
	if len(f.remote.calls) != len(methods) {
		t.Errorf("%d calls for %d methods", len(f.remote.calls), len(methods))
	}
}

func TestUnknownMethodsAndChangeMethodsAreNotFound(t *testing.T) {
	f := newFixture()
	f.initialize(t)

	for _, method := range []string{"lists.explode", "changes.subscribe", "statuses.seed", ""} {
		_, err := f.backend.Handle(context.Background(), method, nil)

		if got := rpcError(t, err); got.Code != jsonrpc.CodeMethodNotFound {
			t.Errorf("%q: err = %+v", method, got)
		}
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
		{"unauthorized", &worker.Error{Kind: "unauthorized", Message: "Unauthorized"}, "internal", jsonrpc.CodeDomain, "store.d1.token"},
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
