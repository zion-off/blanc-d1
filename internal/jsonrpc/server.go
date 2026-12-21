package jsonrpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"sync"
)

const cancelMethod = "$/cancel"

var nullID = json.RawMessage("null")

type Handler interface {
	Handle(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error)
}

type NotificationHandler interface {
	HandleNotification(ctx context.Context, method string, params json.RawMessage)
}

type Server struct {
	Handler       Handler
	Notifications NotificationHandler
	Log           *slog.Logger
	StopAfter     string
	// InOrder names the methods handled before the next message is read.
	// Every other request runs concurrently with the ones after it.
	InOrder []string
}

type session struct {
	server *Server
	out    *Writer
	ctx    context.Context

	mu     sync.Mutex
	active map[string]context.CancelFunc
	wg     sync.WaitGroup
}

func (s *Server) Serve(ctx context.Context, in io.Reader, out *Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	sess := &session{server: s, out: out, ctx: ctx, active: map[string]context.CancelFunc{}}
	defer sess.wg.Wait()

	reader := bufio.NewReader(in)
	for {
		line, readErr := reader.ReadBytes('\n')
		if line = bytes.TrimSpace(line); len(line) > 0 && sess.handleLine(line) {
			return nil
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return fmt.Errorf("read request: %w", readErr)
		}
	}
}

func (sess *session) handleLine(line []byte) (stop bool) {
	var req request
	if err := json.Unmarshal(line, &req); err != nil {
		sess.server.Log.Warn("received a line that is not JSON", "error", err)
		sess.fail(nullID, &Error{Code: CodeParse, Message: "parse error: " + err.Error()})
		return false
	}
	if req.Method == "" {
		sess.server.Log.Debug("ignoring a message without a method")
		return false
	}
	if len(req.ID) == 0 {
		sess.notify(req)
		return false
	}
	return sess.request(req)
}

func (sess *session) notify(req request) {
	if req.Method != cancelMethod {
		sess.dispatch(req)
		return
	}
	var params struct {
		ID json.RawMessage `json:"id"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil || len(params.ID) == 0 {
		sess.server.Log.Warn("ignoring a cancel without an id")
		return
	}
	sess.mu.Lock()
	cancel := sess.active[string(params.ID)]
	sess.mu.Unlock()
	if cancel != nil {
		sess.server.Log.Debug("cancelling a request", "id", string(params.ID))
		cancel()
	}
}

func (sess *session) dispatch(req request) {
	if sess.server.Notifications == nil {
		sess.server.Log.Debug("ignoring an unknown notification", "method", req.Method)
		return
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			sess.server.Log.Error("notification handler panicked", "method", req.Method, "panic", fmt.Sprint(recovered))
		}
	}()
	sess.server.Notifications.HandleNotification(sess.ctx, req.Method, req.Params)
}

func (sess *session) request(req request) (stop bool) {
	key := string(req.ID)
	ctx, cancel := context.WithCancel(sess.ctx)
	sess.mu.Lock()
	sess.active[key] = cancel
	sess.mu.Unlock()

	stop = req.Method == sess.server.StopAfter
	inOrder := stop || slices.Contains(sess.server.InOrder, req.Method)
	sess.wg.Add(1)
	run := func() {
		defer sess.wg.Done()
		defer func() {
			sess.mu.Lock()
			delete(sess.active, key)
			sess.mu.Unlock()
			cancel()
		}()
		sess.respond(ctx, req)
	}
	if inOrder {
		run()
		return stop
	}
	go run()
	return false
}

func (sess *session) respond(ctx context.Context, req request) {
	result, err := sess.call(ctx, req)
	if err != nil {
		sess.fail(req.ID, asError(err))
		return
	}
	if len(result) == 0 {
		result = json.RawMessage("null")
	}
	if !json.Valid(result) {
		sess.server.Log.Error("handler returned invalid JSON", "method", req.Method)
		sess.fail(req.ID, &Error{Code: CodeDomain, Kind: "internal", Message: "internal error"})
		return
	}
	sess.write(response{JSONRPC: "2.0", ID: req.ID, Result: result})
}

func asError(err error) *Error {
	var rpcErr *Error
	switch {
	case errors.As(err, &rpcErr):
		return rpcErr
	case errors.Is(err, context.Canceled):
		return &Error{Code: CodeCancelled, Message: "request cancelled"}
	default:
		return &Error{Code: CodeDomain, Kind: "internal", Message: err.Error()}
	}
}

func (sess *session) call(ctx context.Context, req request) (result json.RawMessage, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			sess.server.Log.Error("handler panicked", "method", req.Method, "panic", fmt.Sprint(recovered))
			err = &Error{Code: CodeDomain, Kind: "internal", Message: "internal error"}
		}
	}()
	return sess.server.Handler.Handle(ctx, req.Method, req.Params)
}

func (sess *session) fail(id json.RawMessage, err *Error) {
	sess.write(errorResponse{JSONRPC: "2.0", ID: id, Error: err.payload()})
}

func (sess *session) write(message any) {
	if err := sess.out.write(message); err != nil {
		sess.server.Log.Error("write response failed", "error", err)
	}
}
