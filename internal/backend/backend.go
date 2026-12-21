package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync/atomic"
	"time"

	"github.com/zion-off/blanc-d1/internal/feed"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
	"github.com/zion-off/blanc-d1/internal/worker"
)

const (
	Name            = "d1"
	ProtocolVersion = 2

	optionURL   = "url"
	optionToken = "token"

	methodInitialize = "initialize"
	methodShutdown   = "shutdown"
	methodSeed       = "statuses.seed"

	methodAllStatuses = "statuses.all"

	methodSubscribe   = "changes.subscribe"
	methodUnsubscribe = "changes.unsubscribe"
	methodWatch       = "changes.watch"
)

// The store methods the Worker answers. Reads of lists and items go ahead at
// once. Writes and status reads wait until the built-in statuses are seeded,
// so blanc never sees a store without them; so does changes.subscribe, so a
// subscription never hears them being seeded.
var (
	unseededReads = []string{
		"lists.get", "lists.find_by_name", "lists.all", "lists.summaries", "items.get", "items.by_lists",
		"retention.get",
	}
	seededReads  = []string{"statuses.get", methodAllStatuses}
	seededWrites = []string{
		"lists.create", "lists.update", "lists.delete", "lists.sweep", "items.create", "items.update", "items.delete",
		"statuses.create", "statuses.delete", "retention.set",
	}
)

func isRead(method string) bool {
	return slices.Contains(unseededReads, method) || slices.Contains(seededReads, method)
}

// route answers a method once initialize has completed.
type route func(ctx context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error)

type Remote interface {
	feed.Dialer
	Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error)
	Host() string
}

type Connect func(url, token string) (Remote, error)

type connection struct {
	remote Remote
	hub    *feed.Hub
	seeder *seeder
}

type Backend struct {
	log      *slog.Logger
	connect  Connect
	notifier feed.Notifier
	routes   map[string]route
	conn     atomic.Pointer[connection]
	ctx      context.Context
	stop     context.CancelFunc
}

func New(log *slog.Logger, connect Connect, notifier feed.Notifier) *Backend {
	ctx, stop := context.WithCancel(context.Background())
	b := &Backend{log: log, connect: connect, notifier: notifier, ctx: ctx, stop: stop}
	b.routes = b.newRoutes()
	return b
}

func (b *Backend) newRoutes() map[string]route {
	routes := map[string]route{
		methodSubscribe: afterSeed(func(ctx context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error) {
			return b.subscribe(ctx, conn.hub, params)
		}),
		methodUnsubscribe: func(_ context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error) {
			return b.unsubscribe(conn.hub, params)
		},
	}
	for _, method := range unseededReads {
		routes[method] = b.forwarder(method)
	}
	for _, method := range slices.Concat(seededReads, seededWrites) {
		routes[method] = afterSeed(b.forwarder(method))
	}
	routes[methodAllStatuses] = b.allStatuses
	return routes
}

// forwarder sends method to the Worker as it is.
func (b *Backend) forwarder(method string) route {
	return func(ctx context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error) {
		return b.forward(ctx, conn.remote, method, params)
	}
}

// afterSeed runs next once the built-in statuses are seeded.
func afterSeed(next route) route {
	return func(ctx context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error) {
		if _, err := conn.seeder.wait(ctx); err != nil {
			return nil, err
		}
		return next(ctx, conn, params)
	}
}

// allStatuses waits for the seed like other status reads. statuses.seed
// answers what statuses.all would have right after it, so a statuses.all
// that waited for it needs no request of its own.
func (b *Backend) allStatuses(ctx context.Context, conn *connection, params json.RawMessage) (json.RawMessage, error) {
	seeded, err := conn.seeder.wait(ctx)
	if err != nil {
		return nil, err
	}
	if seeded != nil {
		return seeded, nil
	}
	return b.forward(ctx, conn.remote, methodAllStatuses, params)
}

// Server serves the backend over JSON-RPC until shutdown. A subscription
// starts, with its starting position fixed, before anything sent after
// changes.subscribe is handled, so the watch that follows applies to it and
// no change committed after the requests that follow is missed.
func (b *Backend) Server() jsonrpc.Server {
	return jsonrpc.Server{
		Handler:       b,
		Notifications: b,
		Log:           b.log,
		StopAfter:     methodShutdown,
		InOrder:       []string{methodSubscribe},
	}
}

func (b *Backend) Close() {
	b.stop()
	if conn := b.conn.Load(); conn != nil {
		conn.hub.Close()
	}
}

func (b *Backend) Handle(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	switch method {
	case methodInitialize:
		return b.initialize(ctx, params)
	case methodShutdown:
		b.Close()
		return nil, nil
	}
	answer, known := b.routes[method]
	if !known {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeMethodNotFound, Message: fmt.Sprintf("method not found: %s", method)}
	}
	conn := b.conn.Load()
	if conn == nil {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeNotInitialized, Message: "initialize has not completed"}
	}
	return answer(ctx, conn, params)
}

type initializeParams struct {
	ProtocolVersion int               `json:"protocol_version"`
	Options         map[string]string `json:"options"`
	BuiltinStatuses json.RawMessage   `json:"builtin_statuses"`
}

func (b *Backend) initialize(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	if b.conn.Load() != nil {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidRequest, Message: "initialize was already called"}
	}
	var params initializeParams
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "invalid initialize parameters: " + err.Error()}
	}
	if params.ProtocolVersion != ProtocolVersion {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "invalid", Message: fmt.Sprintf("protocol version %d is not supported; this store speaks version %d", params.ProtocolVersion, ProtocolVersion)}
	}
	remote, err := b.connect(params.Options[optionURL], params.Options[optionToken])
	if err != nil {
		b.log.Warn("invalid store options", "error", err)
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: err.Error()}
	}
	seed, err := seedParams(params.BuiltinStatuses)
	if err != nil {
		return nil, err
	}
	conn := &connection{
		remote: remote,
		hub:    feed.NewHub(b.log, remote, b.notifier, feed.DefaultBackoff),
		seeder: newSeeder(b.ctx, func(ctx context.Context) (json.RawMessage, error) {
			return b.forward(ctx, remote, methodSeed, seed)
		}),
	}
	if !b.conn.CompareAndSwap(nil, conn) {
		conn.hub.Close()
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidRequest, Message: "initialize was already called"}
	}
	conn.seeder.start()
	b.log.Info("connected to the Worker", "host", remote.Host())
	return json.Marshal(map[string]any{
		"protocol_version": ProtocolVersion,
		"name":             Name,
		"capabilities":     map[string]bool{"changes": true},
	})
}

// seedParams are the parameters of statuses.seed: the built-in statuses the
// host sent, which are the only ones the store knows.
func seedParams(statuses json.RawMessage) (json.RawMessage, error) {
	if len(statuses) == 0 || string(statuses) == "null" {
		statuses = json.RawMessage("[]")
	}
	body, err := json.Marshal(map[string]json.RawMessage{"statuses": statuses})
	if err != nil {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "invalid builtin_statuses: " + err.Error()}
	}
	return body, nil
}

func (b *Backend) forward(ctx context.Context, remote Remote, method string, params json.RawMessage) (json.RawMessage, error) {
	started := time.Now()
	result, err := remote.Call(ctx, method, params)
	if err != nil {
		rpcErr := translate(method, err)
		b.log.Warn("request failed", "method", method, "kind", rpcErr.Kind, "code", rpcErr.Code, "took", time.Since(started))
		return nil, rpcErr
	}
	b.log.Debug("request done", "method", method, "took", time.Since(started))
	return result, nil
}

func translate(method string, err error) *jsonrpc.Error {
	var remoteErr *worker.Error
	switch {
	case errors.As(err, &remoteErr):
		return fromWorker(method, remoteErr)
	case errors.Is(err, worker.ErrAnswerTooLarge) && isRead(method):
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "invalid", Message: fmt.Sprintf("%v; read fewer lists or items at a time", err)}
	case errors.Is(err, worker.ErrAnswerTooLarge):
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: fmt.Sprintf("the write was applied, but %v", err)}
	case errors.Is(err, context.Canceled):
		return &jsonrpc.Error{Code: jsonrpc.CodeCancelled, Message: "request cancelled"}
	case errors.Is(err, context.DeadlineExceeded):
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: fmt.Sprintf("%s timed out", method)}
	default:
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: err.Error()}
	}
}

func fromWorker(method string, err *worker.Error) *jsonrpc.Error {
	switch err.Kind {
	case "not_found", "already_exists", "in_use", "invalid", "conflict":
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: err.Kind, Message: err.Message, Entry: entryOf(err.Entry)}
	case "unauthorized":
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: "the Worker rejected the token; check store.d1.token"}
	case "rate_limited":
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: "the Worker is refusing requests from this address after repeated failed attempts; check store.d1.token and try again in a minute"}
	case "unknown_method":
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: fmt.Sprintf("the Worker does not know %s; deploy a matching version", method)}
	default:
		return &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "internal", Message: "the Worker failed: " + err.Message}
	}
}

func entryOf(entry *worker.Entry) *jsonrpc.Entry {
	if entry == nil {
		return nil
	}
	return &jsonrpc.Entry{Index: entry.Index, ID: entry.ID}
}
