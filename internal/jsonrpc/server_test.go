package jsonrpc_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zion-off/blanc-d1/internal/jsonrpc"
)

type handlerFunc func(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error)

func (f handlerFunc) Handle(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	return f(ctx, method, params)
}

type peer struct {
	t        *testing.T
	in       *io.PipeWriter
	out      *bufio.Scanner
	stopped  chan struct{}
	serveErr error
	closed   sync.Once
}

func start(t *testing.T, handler handlerFunc, stopAfter string) *peer {
	t.Helper()
	p, _ := startServer(t, jsonrpc.Server{Handler: handler, StopAfter: stopAfter})
	return p
}

func startServer(t *testing.T, server jsonrpc.Server) (*peer, *jsonrpc.Writer) {
	t.Helper()
	inReader, inWriter := io.Pipe()
	outReader, outWriter := io.Pipe()
	server.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	out := jsonrpc.NewWriter(outWriter)
	p := &peer{t: t, in: inWriter, out: bufio.NewScanner(outReader), stopped: make(chan struct{})}
	go func() {
		p.serveErr = server.Serve(context.Background(), inReader, out)
		outWriter.Close()
		close(p.stopped)
	}()
	p.out.Buffer(make([]byte, 0, 1<<20), 1<<24)
	t.Cleanup(p.close)
	return p, out
}

func (p *peer) send(line string) {
	p.t.Helper()
	if _, err := io.WriteString(p.in, line+"\n"); err != nil {
		p.t.Fatalf("send: %v", err)
	}
}

func (p *peer) read() map[string]any {
	p.t.Helper()
	got := make(chan string, 1)
	go func() {
		if p.out.Scan() {
			got <- p.out.Text()
		} else {
			got <- ""
		}
	}()
	select {
	case line := <-got:
		if line == "" {
			p.t.Fatal("the server closed its output without a reply")
		}
		var decoded map[string]any
		if err := json.Unmarshal([]byte(line), &decoded); err != nil {
			p.t.Fatalf("reply %q is not JSON: %v", line, err)
		}
		return decoded
	case <-time.After(5 * time.Second):
		p.t.Fatal("no reply within 5s")
		return nil
	}
}

func (p *peer) close() {
	p.closed.Do(func() { p.in.Close() })
	select {
	case <-p.stopped:
	case <-time.After(5 * time.Second):
		p.t.Error("the server did not stop after its input closed")
	}
}

func echo(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	if len(params) == 0 {
		params = json.RawMessage("null")
	}
	return json.RawMessage(`{"method":"` + method + `","params":` + string(params) + `}`), nil
}

func TestRepliesToARequestWithItsIDAndResult(t *testing.T) {
	p := start(t, echo, "")

	p.send(`{"jsonrpc":"2.0","id":7,"method":"lists.get","params":{"id":3}}`)
	reply := p.read()

	if reply["id"] != float64(7) || reply["jsonrpc"] != "2.0" {
		t.Errorf("reply = %v", reply)
	}
	result := reply["result"].(map[string]any)
	if result["method"] != "lists.get" {
		t.Errorf("result = %v", result)
	}
}

func TestAnEmptyResultIsSentAsNull(t *testing.T) {
	p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) { return nil, nil }, "")

	p.send(`{"jsonrpc":"2.0","id":1,"method":"lists.delete"}`)
	reply := p.read()

	if value, present := reply["result"]; !present || value != nil {
		t.Errorf("reply = %v, want an explicit null result", reply)
	}
}

func TestAnErrorKeepsItsCodeAndKind(t *testing.T) {
	p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "not_found", Message: `list "9" not found`}
	}, "")

	p.send(`{"jsonrpc":"2.0","id":2,"method":"lists.get"}`)
	reply := p.read()

	got := reply["error"].(map[string]any)
	if got["code"] != float64(jsonrpc.CodeDomain) || got["message"] != `list "9" not found` || got["data"].(map[string]any)["kind"] != "not_found" {
		t.Errorf("error = %v", got)
	}
}

func TestAnErrorNamesTheEntryOfABatchThatFailed(t *testing.T) {
	cases := []struct {
		entry *jsonrpc.Entry
		want  string
	}{
		{&jsonrpc.Entry{Index: 1, ID: 12}, `{"id":12,"index":1,"kind":"conflict"}`},
		{&jsonrpc.Entry{Index: 0}, `{"index":0,"kind":"conflict"}`},
		{nil, `{"kind":"conflict"}`},
	}
	for _, tc := range cases {
		p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
			return nil, &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "conflict", Message: "changed", Entry: tc.entry}
		}, "")

		p.send(`{"jsonrpc":"2.0","id":2,"method":"items.update"}`)
		data, _ := json.Marshal(p.read()["error"].(map[string]any)["data"])

		if string(data) != tc.want {
			t.Errorf("data = %s, want %s", data, tc.want)
		}
	}
}

func TestAPlainErrorBecomesAnInternalOne(t *testing.T) {
	p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
		return nil, io.ErrUnexpectedEOF
	}, "")

	p.send(`{"jsonrpc":"2.0","id":2,"method":"x"}`)
	got := p.read()["error"].(map[string]any)

	if got["data"].(map[string]any)["kind"] != "internal" {
		t.Errorf("error = %v", got)
	}
}

func TestALineThatIsNotJSONGetsAParseErrorWithANullID(t *testing.T) {
	p := start(t, echo, "")

	p.send(`{nope`)
	reply := p.read()

	if value, present := reply["id"]; !present || value != nil {
		t.Errorf("id = %v, want null", reply["id"])
	}
	if reply["error"].(map[string]any)["code"] != float64(jsonrpc.CodeParse) {
		t.Errorf("error = %v", reply["error"])
	}
	p.send(`{"jsonrpc":"2.0","id":1,"method":"still.works"}`)
	if p.read()["id"] != float64(1) {
		t.Error("the server must keep serving after a bad line")
	}
}

func TestNotificationsGetNoReply(t *testing.T) {
	p := start(t, echo, "")

	p.send(`{"jsonrpc":"2.0","method":"changes.watch","params":{}}`)
	p.send(`{"jsonrpc":"2.0","id":1,"method":"after"}`)

	if reply := p.read(); reply["id"] != float64(1) {
		t.Errorf("the first reply must belong to the request, got %v", reply)
	}
}

func TestASlowRequestDoesNotBlockALaterOne(t *testing.T) {
	release := make(chan struct{})
	p := start(t, func(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
		if method == "slow" {
			<-release
		}
		return echo(ctx, method, params)
	}, "")

	p.send(`{"jsonrpc":"2.0","id":1,"method":"slow"}`)
	p.send(`{"jsonrpc":"2.0","id":2,"method":"fast"}`)
	if first := p.read(); first["id"] != float64(2) {
		t.Errorf("the fast request must be answered first, got %v", first)
	}
	close(release)
	if second := p.read(); second["id"] != float64(1) {
		t.Errorf("then the slow one, got %v", second)
	}
}

func TestARequestForAMethodNamedInOrderIsHandledBeforeAnythingSentAfterIt(t *testing.T) {
	release := make(chan struct{})
	p, _ := startServer(t, jsonrpc.Server{
		Handler: handlerFunc(func(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
			if method == "subscribe" {
				<-release
			}
			return echo(ctx, method, params)
		}),
		InOrder: []string{"subscribe"},
	})

	time.AfterFunc(50*time.Millisecond, func() { close(release) })
	p.send(`{"jsonrpc":"2.0","id":1,"method":"subscribe"}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"read"}`)

	if first := p.read(); first["id"] != float64(1) {
		t.Errorf("the request sent after the ordered one was answered first: %v", first)
	}
	if second := p.read(); second["id"] != float64(2) {
		t.Errorf("then the later one, got %v", second)
	}
}

func TestACancelNotificationStopsTheRequest(t *testing.T) {
	started := make(chan struct{})
	p := start(t, func(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}, "")

	p.send(`{"jsonrpc":"2.0","id":41,"method":"slow"}`)
	<-started
	p.send(`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":41}}`)
	reply := p.read()

	if reply["id"] != float64(41) || reply["error"].(map[string]any)["code"] != float64(jsonrpc.CodeCancelled) {
		t.Errorf("reply = %v", reply)
	}
}

func TestACancelForAnUnknownRequestIsIgnored(t *testing.T) {
	p := start(t, echo, "")

	p.send(`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":999}}`)
	p.send(`{"jsonrpc":"2.0","id":1,"method":"ok"}`)

	if p.read()["id"] != float64(1) {
		t.Error("an unknown cancel must not disturb the server")
	}
}

func TestAPanickingHandlerBecomesAnInternalError(t *testing.T) {
	p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) { panic("boom") }, "")

	p.send(`{"jsonrpc":"2.0","id":1,"method":"x"}`)
	got := p.read()["error"].(map[string]any)

	if got["data"].(map[string]any)["kind"] != "internal" || strings.Contains(got["message"].(string), "boom") {
		t.Errorf("error = %v, want a generic internal error", got)
	}
	p.send(`{"jsonrpc":"2.0","id":2,"method":"y"}`)
	if p.read()["id"] != float64(2) {
		t.Error("the server must survive a panic")
	}
}

func TestStopsAfterRepliedToTheStopMethod(t *testing.T) {
	p := start(t, echo, "shutdown")

	p.send(`{"jsonrpc":"2.0","id":1,"method":"shutdown"}`)
	reply := p.read()

	if reply["id"] != float64(1) {
		t.Errorf("reply = %v", reply)
	}
	select {
	case <-p.stopped:
		if p.serveErr != nil {
			t.Errorf("Serve = %v", p.serveErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the server kept running after shutdown")
	}
}

func TestHandlesALineLongerThanAnyBuffer(t *testing.T) {
	p := start(t, func(_ context.Context, _ string, params json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(strconv.Itoa(len(params))), nil
	}, "")
	long := `{"jsonrpc":"2.0","id":1,"method":"big","params":{"notes":"` + strings.Repeat("x", 3<<20) + `"}}`

	p.send(long)

	reply := p.read()
	if reply["id"] != float64(1) || reply["result"].(float64) < 3<<20 {
		t.Errorf("a 3 MiB request line must be handled whole, got %v", reply)
	}
}

func TestAHandlerThatReturnsInvalidJSONGetsAnInternalError(t *testing.T) {
	p := start(t, func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"broken":`), nil
	}, "")

	p.send(`{"jsonrpc":"2.0","id":1,"method":"x"}`)
	reply := p.read()

	if reply["id"] != float64(1) || reply["error"].(map[string]any)["data"].(map[string]any)["kind"] != "internal" {
		t.Errorf("reply = %v", reply)
	}
}

type notificationRecorder struct {
	got chan string
}

func (r notificationRecorder) HandleNotification(_ context.Context, method string, params json.RawMessage) {
	if method == "boom" {
		panic("handler failed")
	}
	r.got <- method + " " + string(params)
}

func TestAnUnknownNotificationReachesTheNotificationHandler(t *testing.T) {
	recorder := notificationRecorder{got: make(chan string, 1)}
	p, _ := startServer(t, jsonrpc.Server{Handler: handlerFunc(echo), Notifications: recorder})

	p.send(`{"jsonrpc":"2.0","method":"changes.watch","params":{"subscription_id":"sub-1"}}`)

	select {
	case got := <-recorder.got:
		if got != `changes.watch {"subscription_id":"sub-1"}` {
			t.Errorf("notification = %s", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the notification was not delivered")
	}
}

func TestAPanickingNotificationHandlerDoesNotStopTheServer(t *testing.T) {
	recorder := notificationRecorder{got: make(chan string, 1)}
	p, _ := startServer(t, jsonrpc.Server{Handler: handlerFunc(echo), Notifications: recorder})

	p.send(`{"jsonrpc":"2.0","method":"boom"}`)
	p.send(`{"jsonrpc":"2.0","id":1,"method":"lists.all"}`)

	if reply := p.read(); reply["id"] != float64(1) {
		t.Errorf("reply = %v", reply)
	}
}

func TestANotificationFromTheBackendIsOneLineOfJSON(t *testing.T) {
	p, out := startServer(t, jsonrpc.Server{Handler: handlerFunc(echo)})

	sent := make(chan error, 1)
	go func() { sent <- out.Notify("changes.event", map[string]any{"subscription_id": "sub-1"}) }()
	got := p.read()
	if err := <-sent; err != nil {
		t.Fatal(err)
	}

	if got["method"] != "changes.event" || got["jsonrpc"] != "2.0" || got["id"] != nil {
		t.Errorf("notification = %v", got)
	}
	if got["params"].(map[string]any)["subscription_id"] != "sub-1" {
		t.Errorf("params = %v", got["params"])
	}
}

func TestNotificationsAndRepliesNeverShareALine(t *testing.T) {
	p, out := startServer(t, jsonrpc.Server{Handler: handlerFunc(echo)})
	const messages = 50

	go func() {
		for i := 0; i < messages; i++ {
			out.Notify("changes.event", map[string]any{"n": i})
		}
	}()
	go func() {
		for i := 0; i < messages; i++ {
			p.send(`{"jsonrpc":"2.0","id":` + strconv.Itoa(i) + `,"method":"lists.all"}`)
		}
	}()

	for i := 0; i < 2*messages; i++ {
		p.read()
	}
}
