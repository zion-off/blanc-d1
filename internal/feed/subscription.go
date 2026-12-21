package feed

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"
)

type eventParams struct {
	SubscriptionID string          `json:"subscription_id"`
	Change         json.RawMessage `json:"change"`
}

type subscription struct {
	hub    *Hub
	id     string
	log    *slog.Logger
	ctx    context.Context
	cancel context.CancelFunc

	scopeDirty chan struct{}
	worker     *workerScope
	// wait is the delay before the next reconnect attempt.
	wait time.Duration

	mu     sync.Mutex
	scope  Scope
	cursor Cursor
}

func newSubscription(hub *Hub, id string) *subscription {
	sub := &subscription{
		hub:        hub,
		id:         id,
		log:        hub.log.With("subscription_id", id),
		scopeDirty: make(chan struct{}, 1),
		worker:     newWorkerScope(),
	}
	sub.ctx, sub.cancel = context.WithCancel(hub.ctx)
	return sub
}

func (s *subscription) start(conn Conn) {
	s.attach(conn, Cursor{})
	go s.sendScopes()
	go s.run(conn)
}

// attach starts using conn, which was dialled from cursor from. The Worker
// waits for the scope of a connection that resumes before it sends what was
// missed, so the scope is sent then even when it is empty.
func (s *subscription) attach(conn Conn, from Cursor) {
	s.mu.Lock()
	s.worker.connect(conn, from)
	hasScope := s.scope.AllLists || len(s.scope.ListIDs) > 0
	s.mu.Unlock()
	if from.Known || hasScope {
		s.markScopeDirty()
	}
}

// watch replaces the scope. It applies here at once, to every change
// received after it, and is sent to the Worker so it stops sending the
// changes the scope leaves out. When the Worker may not pass every change
// the scope does, watch waits for it to confirm the scope, so that the
// scope decides every change committed after watch returns.
func (s *subscription) watch(ctx context.Context, scope Scope) {
	sent, widened := scope.forWorker()
	s.mu.Lock()
	s.scope = Scope{AllLists: scope.AllLists, ListIDs: append([]int64(nil), scope.ListIDs...)}
	s.mu.Unlock()
	if widened {
		s.log.Warn("watching more lists than the Worker accepts; watching all and filtering here", "lists", len(scope.ListIDs))
	}
	s.markScopeDirty()
	s.awaitConfirmation(ctx, sent)
}

// awaitConfirmation waits until the Worker applies a scope that covers
// scope. When it does not confirm in time, the connection is dropped: the
// subscription resumes after the last change it heard, all of which were
// committed before this returns, and the Worker applies the latest scope
// to everything after that.
func (s *subscription) awaitConfirmation(ctx context.Context, scope Scope) {
	conn := s.worker.current()
	ctx, cancel := context.WithTimeout(ctx, s.hub.confirmTimeout)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	if s.worker.await(ctx, conn, scope) || !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return
	}
	s.log.Warn("the Worker did not confirm the scope in time; reconnecting", "after", s.hub.confirmTimeout)
	s.drop(conn)
}

func (s *subscription) markScopeDirty() {
	select {
	case s.scopeDirty <- struct{}{}:
	default:
	}
}

func (s *subscription) sendScopes() {
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.scopeDirty:
			s.sendScope()
		}
	}
}

func (s *subscription) sendScope() {
	s.mu.Lock()
	sent, _ := s.scope.forWorker()
	// Recorded with the read of the scope, so a watch that replaces it
	// meanwhile knows this one may take effect first.
	conn := s.worker.send(sent)
	s.mu.Unlock()
	if conn == nil {
		return
	}
	payload, err := json.Marshal(sent)
	if err != nil {
		s.log.Error("encode scope failed", "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(s.ctx, writeTimeout)
	defer cancel()
	if err := conn.Write(ctx, payload); err != nil {
		s.log.Warn("scope not sent; reconnecting to send it again", "error", err)
		s.drop(conn)
		return
	}
	s.log.Debug("scope sent", "all_lists", sent.AllLists, "list_ids", len(sent.ListIDs))
}

func (s *subscription) wanted(r route) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return r.inScope(s.scope)
}

// run reads conn, and each connection that replaces it, until the
// subscription ends.
func (s *subscription) run(conn Conn) {
	defer s.hub.wg.Done()
	for conn != nil {
		connected := time.Now()
		s.pump(conn)
		s.detach(conn)
		conn = s.reconnect(time.Since(connected))
	}
}

func (s *subscription) detach(conn Conn) {
	s.worker.disconnect(conn)
	conn.Close()
}

// drop ends conn without waiting for it to close, and ignores whatever it
// delivers meanwhile. When it is the connection in use, the subscription
// then reconnects.
func (s *subscription) drop(conn Conn) {
	s.worker.disconnect(conn)
	go conn.Close()
}

func (s *subscription) pump(conn Conn) {
	for {
		payload, err := conn.Read(s.ctx)
		if err != nil {
			if s.ctx.Err() == nil {
				s.log.Warn("change feed lost", "error", err)
			}
			return
		}
		s.receive(conn, payload)
	}
}

// receive handles a message read on conn. A dropped connection can still
// deliver messages while it closes, sent under a scope the Worker may since
// have replaced. They are left for the next connection, which resumes after
// the last message received on the connection in use and sends them again.
func (s *subscription) receive(conn Conn, payload []byte) {
	if s.worker.current() != conn {
		return
	}
	msg, r, err := parseMessage(payload)
	if err != nil {
		s.log.Warn("unreadable message from the Worker; asking the host to reload", "error", err)
		s.emit(json.RawMessage(resyncChange))
		return
	}
	switch {
	case msg.Resync:
		s.log.Info("the Worker no longer has the changes this subscription missed; asking the host to reload")
		s.emit(json.RawMessage(resyncChange))
	case msg.Watched:
		s.worker.confirm(conn)
	case msg.Change != nil && s.wanted(r):
		s.emit(msg.Change)
	}
	s.mu.Lock()
	s.cursor = Cursor{Seq: *msg.Seq, Known: true}
	s.mu.Unlock()
}

// reconnect dials until the feed answers, and returns the new connection,
// or nil once the subscription ends. It tries at once after a connection
// that held for a while, and backs off while connections keep failing. A
// subscription that never learned where it was cannot resume, so it asks
// the host to reload.
func (s *subscription) reconnect(held time.Duration) Conn {
	if s.ctx.Err() != nil {
		return nil
	}
	if held >= s.hub.backoff.Initial {
		s.wait = 0
	}
	s.mu.Lock()
	from := s.cursor
	s.mu.Unlock()
	for attempt := 1; ; attempt++ {
		if s.wait > 0 {
			select {
			case <-s.ctx.Done():
				return nil
			case <-time.After(s.wait):
			}
		}
		conn, err := s.hub.dialer.Dial(s.ctx, from)
		s.wait = s.hub.backoff.next(s.wait)
		if err != nil {
			if s.ctx.Err() != nil {
				return nil
			}
			s.log.Warn("change feed not reachable", "attempt", attempt, "retry_in", s.wait, "error", err)
			continue
		}
		s.attach(conn, from)
		s.log.Info("change feed restored", "attempt", attempt, "resumed", from.Known)
		if !from.Known {
			s.emit(json.RawMessage(resyncChange))
		}
		return conn
	}
}

func (s *subscription) emit(change json.RawMessage) {
	params := eventParams{SubscriptionID: s.id, Change: change}
	if err := s.hub.notifier.Notify("changes.event", params); err != nil {
		s.log.Error("change not delivered to blanc", "error", err)
	}
}
