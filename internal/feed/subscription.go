package feed

import (
	"context"
	"encoding/json"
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
	// wait is the delay before the next reconnect attempt.
	wait time.Duration

	mu     sync.Mutex
	conn   Conn
	scope  Scope
	cursor Cursor
}

func newSubscription(hub *Hub, id string) *subscription {
	sub := &subscription{
		hub:        hub,
		id:         id,
		log:        hub.log.With("subscription_id", id),
		scopeDirty: make(chan struct{}, 1),
	}
	sub.ctx, sub.cancel = context.WithCancel(hub.ctx)
	return sub
}

func (s *subscription) start(conn Conn) {
	s.attach(conn, Cursor{})
	go s.sendScopes()
	go s.run()
}

// attach starts using conn, which was dialled from cursor from. The Worker
// waits for the scope of a connection that resumes before it sends what was
// missed, so the scope is sent then even when it is empty.
func (s *subscription) attach(conn Conn, from Cursor) {
	s.mu.Lock()
	s.conn = conn
	hasScope := s.scope.AllLists || len(s.scope.ListIDs) > 0
	s.mu.Unlock()
	if from.Known || hasScope {
		s.markScopeDirty()
	}
}

// watch replaces the scope. It applies here at once, to every change
// received after it, and is sent to the Worker so it stops sending the
// changes the scope leaves out.
func (s *subscription) watch(scope Scope) {
	_, widened := scope.forWorker()
	s.mu.Lock()
	s.scope = Scope{AllLists: scope.AllLists, ListIDs: append([]int64(nil), scope.ListIDs...)}
	s.mu.Unlock()
	if widened {
		s.log.Warn("watching more lists than the Worker accepts; watching all and filtering here", "lists", len(scope.ListIDs))
	}
	s.markScopeDirty()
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
	conn := s.conn
	sent, _ := s.scope.forWorker()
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
		s.log.Warn("scope not sent; it is sent again after reconnecting", "error", err)
		return
	}
	s.log.Debug("scope sent", "all_lists", sent.AllLists, "list_ids", len(sent.ListIDs))
}

func (s *subscription) wanted(r route) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return r.inScope(s.scope)
}

func (s *subscription) run() {
	defer s.hub.wg.Done()
	defer s.detach()
	for {
		connected := time.Now()
		s.pump()
		if s.ctx.Err() != nil {
			return
		}
		if !s.reconnect(time.Since(connected)) {
			return
		}
	}
}

func (s *subscription) detach() {
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	s.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
}

func (s *subscription) pump() {
	s.mu.Lock()
	conn := s.conn
	s.mu.Unlock()
	for {
		payload, err := conn.Read(s.ctx)
		if err != nil {
			if s.ctx.Err() == nil {
				s.log.Warn("change feed lost", "error", err)
			}
			return
		}
		s.receive(payload)
	}
}

func (s *subscription) receive(payload []byte) {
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
	case msg.Change != nil && s.wanted(r):
		s.emit(msg.Change)
	}
	s.mu.Lock()
	s.cursor = Cursor{Seq: *msg.Seq, Known: true}
	s.mu.Unlock()
}

// reconnect dials until the feed answers. It tries at once after a
// connection that held for a while, and backs off while connections keep
// failing. A subscription that never learned where it was cannot resume, so
// it asks the host to reload.
func (s *subscription) reconnect(held time.Duration) bool {
	s.detach()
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
				return false
			case <-time.After(s.wait):
			}
		}
		conn, err := s.hub.dialer.Dial(s.ctx, from)
		s.wait = s.hub.backoff.next(s.wait)
		if err != nil {
			if s.ctx.Err() != nil {
				return false
			}
			s.log.Warn("change feed not reachable", "attempt", attempt, "retry_in", s.wait, "error", err)
			continue
		}
		s.attach(conn, from)
		s.log.Info("change feed restored", "attempt", attempt, "resumed", from.Known)
		if !from.Known {
			s.emit(json.RawMessage(resyncChange))
		}
		return true
	}
}

func (s *subscription) emit(change json.RawMessage) {
	params := eventParams{SubscriptionID: s.id, Change: change}
	if err := s.hub.notifier.Notify("changes.event", params); err != nil {
		s.log.Error("change not delivered to blanc", "error", err)
	}
}
