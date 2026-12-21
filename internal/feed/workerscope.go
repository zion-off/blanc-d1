package feed

import (
	"context"
	"sync"
)

// workerScope holds the connection in use and follows the scope the Worker
// applies to it: the last one it confirmed, and the ones sent since, oldest
// first, any of which it may apply by now.
type workerScope struct {
	mu        sync.Mutex
	conn      Conn
	confirmed Scope
	sent      []Scope
	changed   chan struct{}
}

func newWorkerScope() *workerScope {
	return &workerScope{changed: make(chan struct{})}
}

// connect follows conn, dialled from cursor from. Until a scope arrives the
// Worker sends a connection that starts from the present every list, and one
// that resumes nothing.
func (w *workerScope) connect(conn Conn, from Cursor) {
	applied := Scope{AllLists: !from.Known}
	w.update(func() {
		w.conn, w.confirmed, w.sent = conn, applied, nil
	})
}

// disconnect stops following conn.
func (w *workerScope) disconnect(conn Conn) {
	w.update(func() {
		if conn == w.conn {
			w.conn, w.confirmed, w.sent = nil, Scope{}, nil
		}
	})
}

// current returns the connection in use, or nil when there is none.
func (w *workerScope) current() Conn {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.conn
}

// follows tells whether conn is the connection in use.
func (w *workerScope) follows(conn Conn) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return conn == w.conn
}

// send records that scope is being sent on the connection in use, and
// returns that connection, or nil when there is none.
func (w *workerScope) send(scope Scope) Conn {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.conn != nil {
		w.sent = append(w.sent, scope)
	}
	return w.conn
}

// confirm records that the Worker confirmed the oldest scope sent on conn.
func (w *workerScope) confirm(conn Conn) {
	w.update(func() {
		if conn == w.conn && len(w.sent) > 0 {
			w.confirmed, w.sent = w.sent[0], w.sent[1:]
		}
	})
}

// await returns once the Worker applies a scope that covers scope on conn,
// or when conn is no longer in use: the next connection resumes with the
// latest scope. It reports false when ctx ended first.
func (w *workerScope) await(ctx context.Context, conn Conn, scope Scope) bool {
	for {
		w.mu.Lock()
		done := conn == nil || w.conn != conn || w.covers(scope)
		changed := w.changed
		w.mu.Unlock()
		if done {
			return true
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return false
		}
	}
}

// covers tells whether the Worker passes every item change scope does,
// whichever of the scopes it was sent it applies by now.
func (w *workerScope) covers(scope Scope) bool {
	if !w.confirmed.covers(scope) {
		return false
	}
	for _, sent := range w.sent {
		if !sent.covers(scope) {
			return false
		}
	}
	return true
}

func (w *workerScope) update(change func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	change()
	close(w.changed)
	w.changed = make(chan struct{})
}
