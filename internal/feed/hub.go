package feed

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

const (
	writeTimeout = 5 * time.Second
	// confirmTimeout bounds how long a watch waits for the Worker to
	// confirm its scope before it reconnects, which applies the scope to
	// every change after the last one heard.
	confirmTimeout = 2 * time.Second
)

var (
	ErrDuplicate = errors.New("subscription id already in use")
	ErrClosed    = errors.New("the change feed is closed")
	ErrUnknown   = errors.New("unknown subscription id")
)

type Conn interface {
	Read(ctx context.Context) ([]byte, error)
	Write(ctx context.Context, payload []byte) error
	Close() error
}

// Dialer opens a connection to the change feed that resumes from a cursor.
type Dialer interface {
	Dial(ctx context.Context, from Cursor) (Conn, error)
}

type Notifier interface {
	Notify(method string, params any) error
}

type Backoff struct {
	Initial time.Duration
	Max     time.Duration
}

var DefaultBackoff = Backoff{Initial: time.Second, Max: 30 * time.Second}

func (b Backoff) next(current time.Duration) time.Duration {
	if current == 0 {
		return b.Initial
	}
	return min(current*2, b.Max)
}

type Hub struct {
	log            *slog.Logger
	dialer         Dialer
	notifier       Notifier
	backoff        Backoff
	confirmTimeout time.Duration
	ctx            context.Context
	stop           context.CancelFunc

	mu     sync.Mutex
	subs   map[string]*subscription
	closed bool
	wg     sync.WaitGroup
}

func NewHub(log *slog.Logger, dialer Dialer, notifier Notifier, backoff Backoff) *Hub {
	ctx, stop := context.WithCancel(context.Background())
	return &Hub{
		log:            log.With("component", "feed"),
		dialer:         dialer,
		notifier:       notifier,
		backoff:        backoff,
		confirmTimeout: confirmTimeout,
		ctx:            ctx,
		stop:           stop,
		subs:           map[string]*subscription{},
	}
}

func (h *Hub) Subscribe(ctx context.Context, id string) error {
	sub := newSubscription(h, id)
	if err := h.register(sub); err != nil {
		sub.cancel()
		return err
	}
	conn, err := h.dial(ctx)
	if err != nil {
		h.release(sub)
		return fmt.Errorf("open the change feed: %w", err)
	}
	sub.start(conn)
	sub.log.Debug("subscribed")
	return nil
}

func (h *Hub) dial(ctx context.Context) (Conn, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(h.ctx, cancel)
	defer stop()
	return h.dialer.Dial(ctx, Cursor{})
}

// Watch replaces the scope of subscription id. It returns once the scope
// decides every change committed after it, or when ctx ends.
func (h *Hub) Watch(ctx context.Context, id string, scope Scope) {
	sub := h.find(id)
	if sub == nil {
		h.log.Debug("ignoring a watch for an unknown subscription", "subscription_id", id)
		return
	}
	sub.watch(ctx, scope)
}

func (h *Hub) Unsubscribe(id string) error {
	sub := h.unregister(id)
	if sub == nil {
		return ErrUnknown
	}
	sub.cancel()
	sub.log.Debug("unsubscribed")
	return nil
}

func (h *Hub) Close() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
	h.stop()
	h.wg.Wait()
}

func (h *Hub) register(sub *subscription) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return ErrClosed
	}
	if _, taken := h.subs[sub.id]; taken {
		return ErrDuplicate
	}
	h.subs[sub.id] = sub
	h.wg.Add(1)
	return nil
}

func (h *Hub) release(sub *subscription) {
	h.unregister(sub.id)
	sub.cancel()
	h.wg.Done()
}

func (h *Hub) unregister(id string) *subscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	sub := h.subs[id]
	delete(h.subs, id)
	return sub
}

func (h *Hub) find(id string) *subscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.subs[id]
}
