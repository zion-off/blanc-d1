package feed

import (
	"context"
	"io"
	"testing"
	"time"
)

// nopConn is a connection that is told apart from others by its name.
type nopConn struct{ name string }

func (nopConn) Read(context.Context) ([]byte, error) { return nil, io.EOF }
func (nopConn) Write(context.Context, []byte) error  { return nil }
func (nopConn) Close() error                         { return nil }

func lists(ids ...int64) Scope { return Scope{ListIDs: ids} }

// settles tells whether await returns within a moment.
func settles(w *workerScope, conn Conn, scope Scope) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	return w.await(ctx, conn, scope)
}

func TestScopeCovers(t *testing.T) {
	for _, c := range []struct {
		outer, inner Scope
		want         bool
	}{
		{Scope{AllLists: true}, Scope{AllLists: true}, true},
		{Scope{AllLists: true}, lists(1), true},
		{lists(1, 2), lists(2), true},
		{lists(1, 2), Scope{}, true},
		{lists(1), lists(1, 2), false},
		{lists(1), Scope{AllLists: true}, false},
	} {
		if got := c.outer.covers(c.inner); got != c.want {
			t.Errorf("%+v covers %+v = %v, want %v", c.outer, c.inner, got, c.want)
		}
	}
}

func TestANewConnectionPassesEveryListAndAResumedOneNoneUntilAScopeIsConfirmed(t *testing.T) {
	w := newWorkerScope()
	fresh, resumed := &nopConn{"fresh"}, &nopConn{"resumed"}

	w.connect(fresh, Cursor{})
	if !settles(w, fresh, lists(1)) {
		t.Error("a new connection does not pass every list")
	}
	w.connect(resumed, Cursor{Seq: 3, Known: true})
	if settles(w, resumed, lists(1)) {
		t.Error("a resumed connection passes a list before its scope is confirmed")
	}
	w.send(resumed, lists(1))
	w.confirm(resumed)
	if !settles(w, resumed, lists(1)) {
		t.Error("a confirmed scope does not pass its list")
	}
}

func TestAScopeIsCoveredOnlyWhenEveryScopeTheWorkerMayApplyCoversIt(t *testing.T) {
	w := newWorkerScope()
	conn := &nopConn{"conn"}
	w.connect(conn, Cursor{})
	w.send(conn, lists(1))
	w.send(conn, lists(1, 2))

	if settles(w, conn, lists(2)) {
		t.Error("covered while the Worker may still apply a scope without list 2")
	}
	w.confirm(conn)
	if settles(w, conn, lists(2)) {
		t.Error("covered when the Worker confirmed the older scope")
	}
	w.confirm(conn)
	if !settles(w, conn, lists(2)) {
		t.Error("not covered once the Worker confirmed the newer scope")
	}
}

func TestAwaitEndsWhenItsConnectionIsNoLongerInUse(t *testing.T) {
	w := newWorkerScope()
	old, next := &nopConn{"old"}, &nopConn{"next"}
	w.connect(old, Cursor{Seq: 1, Known: true})
	done := make(chan bool)
	go func() { done <- w.await(context.Background(), old, lists(1)) }()

	w.send(next, lists(1))
	w.confirm(next)
	w.connect(next, Cursor{Seq: 1, Known: true})

	select {
	case covered := <-done:
		if !covered {
			t.Error("await reported a timeout")
		}
	case <-time.After(time.Second):
		t.Fatal("await kept waiting for a connection no longer in use")
	}
	w.disconnect(old)
	if settles(w, next, lists(1)) {
		t.Error("disconnecting an old connection reset the one in use")
	}
}
