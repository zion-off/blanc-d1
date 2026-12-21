package feed

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"
)

type eventParams struct {
	SubscriptionID string `json:"subscription_id"`
	Change         Change `json:"change"`
}

type subscription struct {
	hub    *Hub
	id     string
	log    *slog.Logger
	ctx    context.Context
	cancel context.CancelFunc

	scopeDirty chan struct{}

	mu      sync.Mutex
	conn    Conn
	scope   Scope
	widened bool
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
	s.attach(conn)
	go s.sendScopes()
	go s.run()
}

func (s *subscription) attach(conn Conn) {
	s.mu.Lock()
	s.conn = conn
	hasScope := s.scope.AllLists || len(s.scope.ListIDs) > 0
	s.mu.Unlock()
	if hasScope {
		s.markScopeDirty()
	}
}

func (s *subscription) watch(scope Scope) {
	_, widened := scope.forWorker()
	s.mu.Lock()
	s.scope = Scope{AllLists: scope.AllLists, ListIDs: append([]int64(nil), scope.ListIDs...)}
	s.widened = widened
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

func (s *subscription) wanted(change Change) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.widened || change.inScope(s.scope)
}

func (s *subscription) run() {
	defer s.hub.wg.Done()
	defer s.detach()
	for {
		s.pump()
		if s.ctx.Err() != nil {
			return
		}
		if !s.reconnect() {
			return
		}
		s.emit(Change{Op: opResync})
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
		var change Change
		if err := json.Unmarshal(payload, &change); err != nil || change.Entity == "" {
			s.log.Warn("unreadable change from the Worker; asking the host to reload", "error", err)
			s.emit(Change{Op: opResync})
			continue
		}
		if s.wanted(change) {
			s.emit(change)
		}
	}
}

func (s *subscription) reconnect() bool {
	s.detach()
	var wait time.Duration
	for attempt := 1; ; attempt++ {
		wait = s.hub.backoff.next(wait)
		select {
		case <-s.ctx.Done():
			return false
		case <-time.After(wait):
		}
		conn, err := s.hub.dialer.Dial(s.ctx, Cursor{})
		if err != nil {
			s.log.Warn("change feed not reachable", "attempt", attempt, "retry_in", s.hub.backoff.next(wait), "error", err)
			continue
		}
		s.attach(conn)
		s.log.Info("change feed restored", "attempt", attempt)
		return true
	}
}

func (s *subscription) emit(change Change) {
	params := eventParams{SubscriptionID: s.id, Change: change}
	if err := s.hub.notifier.Notify("changes.event", params); err != nil {
		s.log.Error("change not delivered to blanc", "error", err)
	}
}
