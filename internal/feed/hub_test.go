package feed_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/zion-off/blanc-d1/internal/feed"
)

const wait = 5 * time.Second

type fakeConn struct {
	incoming chan []byte
	written  chan []byte
	closed   chan struct{}
	once     sync.Once
	gate     chan struct{}
}

func newFakeConn() *fakeConn {
	return &fakeConn{incoming: make(chan []byte, 16), written: make(chan []byte, 16), closed: make(chan struct{})}
}

func (c *fakeConn) Read(ctx context.Context) ([]byte, error) {
	select {
	case payload := <-c.incoming:
		return payload, nil
	case <-c.closed:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *fakeConn) Write(ctx context.Context, payload []byte) error {
	if c.gate != nil {
		select {
		case <-c.gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	select {
	case <-c.closed:
		return io.ErrClosedPipe
	default:
	}
	c.written <- payload
	return nil
}

func (c *fakeConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return nil
}

func (c *fakeConn) drop() { c.Close() }

type fakeDialer struct {
	mu       sync.Mutex
	conns    chan *fakeConn
	failures int
	dials    int
	gate     chan struct{}
	block    bool
}

func newFakeDialer() *fakeDialer { return &fakeDialer{conns: make(chan *fakeConn, 16)} }

func (d *fakeDialer) Dial(ctx context.Context, _ feed.Cursor) (feed.Conn, error) {
	d.mu.Lock()
	block := d.block
	d.mu.Unlock()
	if block {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.dials++
	if d.failures > 0 {
		d.failures--
		return nil, errors.New("the Worker is unreachable")
	}
	conn := newFakeConn()
	conn.gate = d.gate
	d.conns <- conn
	return conn, nil
}

type event struct {
	SubscriptionID string      `json:"subscription_id"`
	Change         feed.Change `json:"change"`
}

type recorder struct{ events chan event }

func (r recorder) Notify(method string, params any) error {
	if method != "changes.event" {
		panic("unexpected method " + method)
	}
	encoded, _ := json.Marshal(params)
	var got event
	json.Unmarshal(encoded, &got)
	r.events <- got
	return nil
}

var fast = feed.Backoff{Initial: time.Millisecond, Max: 4 * time.Millisecond}

func newHub(t *testing.T) (*feed.Hub, *fakeDialer, recorder) {
	t.Helper()
	dialer := newFakeDialer()
	rec := recorder{events: make(chan event, 64)}
	hub := feed.NewHub(slog.New(slog.NewTextHandler(io.Discard, nil)), dialer, rec, fast)
	t.Cleanup(hub.Close)
	return hub, dialer, rec
}

func subscribe(t *testing.T, hub *feed.Hub, dialer *fakeDialer, id string) *fakeConn {
	t.Helper()
	if err := hub.Subscribe(context.Background(), id); err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	return nextConn(t, dialer)
}

func nextConn(t *testing.T, dialer *fakeDialer) *fakeConn {
	t.Helper()
	select {
	case conn := <-dialer.conns:
		return conn
	case <-time.After(wait):
		t.Fatal("the Worker was not dialled")
		return nil
	}
}

func (r recorder) next(t *testing.T) event {
	t.Helper()
	select {
	case got := <-r.events:
		return got
	case <-time.After(wait):
		t.Fatal("no change reached blanc")
		return event{}
	}
}

func (r recorder) none(t *testing.T) {
	t.Helper()
	select {
	case got := <-r.events:
		t.Fatalf("unexpected change %+v", got)
	case <-time.After(50 * time.Millisecond):
	}
}

func (c *fakeConn) nextRaw(t *testing.T) []byte {
	t.Helper()
	select {
	case payload := <-c.written:
		return payload
	case <-time.After(wait):
		t.Fatal("no scope was sent")
		return nil
	}
}

func (c *fakeConn) nextWrite(t *testing.T) feed.Scope {
	t.Helper()
	payload := c.nextRaw(t)
	var scope feed.Scope
	if err := json.Unmarshal(payload, &scope); err != nil {
		t.Fatalf("scope %s: %v", payload, err)
	}
	return scope
}

func TestChangesFromTheWorkerReachBlancWithTheSubscriptionID(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	conn.incoming <- []byte(`{"entity":"item","op":"created","list_id":3,"ref":"9"}`)

	got := rec.next(t)
	want := feed.Change{Entity: "item", Op: "created", ListID: 3, Ref: "9"}
	if got.SubscriptionID != "sub-1" || got.Change != want {
		t.Errorf("event = %+v", got)
	}
}

func TestEachSubscriptionHasItsOwnConnection(t *testing.T) {
	hub, dialer, rec := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")
	second := subscribe(t, hub, dialer, "sub-2")

	second.incoming <- []byte(`{"entity":"list","op":"updated","list_id":1,"ref":"1"}`)
	first.incoming <- []byte(`{"entity":"list","op":"deleted","list_id":2,"ref":"2"}`)

	seen := map[string]string{}
	for i := 0; i < 2; i++ {
		got := rec.next(t)
		seen[got.SubscriptionID] = got.Change.Op
	}
	if seen["sub-1"] != "deleted" || seen["sub-2"] != "updated" {
		t.Errorf("events by subscription = %v", seen)
	}
}

func TestAWatchSendsTheScopeToTheWorker(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	hub.Watch("sub-1", feed.Scope{ListIDs: []int64{4, 5}})

	if got := conn.nextWrite(t); got.AllLists || len(got.ListIDs) != 2 || got.ListIDs[0] != 4 {
		t.Errorf("scope = %+v", got)
	}
}

func TestAScopeWithoutListsIsSentAsAnEmptyArray(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	hub.Watch("sub-1", feed.Scope{AllLists: true})

	if got := string(conn.nextRaw(t)); got != `{"all_lists":true,"list_ids":[]}` {
		t.Errorf("scope sent = %s", got)
	}
}

func TestAWatchForAnUnknownSubscriptionIsIgnored(t *testing.T) {
	hub, _, _ := newHub(t)

	hub.Watch("nobody", feed.Scope{AllLists: true})
}

func TestADuplicateIDIsRefusedAndKeepsTheFirstSubscription(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	if err := hub.Subscribe(context.Background(), "sub-1"); !errors.Is(err, feed.ErrDuplicate) {
		t.Fatalf("second Subscribe = %v, want ErrDuplicate", err)
	}
	conn.incoming <- []byte(`{"entity":"list","op":"created","list_id":1,"ref":"1"}`)
	rec.next(t)
	if dialer.dials != 1 {
		t.Errorf("dials = %d, want 1", dialer.dials)
	}
}

func TestAFailedConnectionFreesTheID(t *testing.T) {
	hub, dialer, _ := newHub(t)
	dialer.failures = 1

	if err := hub.Subscribe(context.Background(), "sub-1"); err == nil {
		t.Fatal("Subscribe succeeded although the Worker is unreachable")
	}
	subscribe(t, hub, dialer, "sub-1")
}

func TestALostConnectionIsRestoredWithItsScopeAndAResync(t *testing.T) {
	hub, dialer, rec := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")
	hub.Watch("sub-1", feed.Scope{ListIDs: []int64{7}})
	first.nextWrite(t)

	first.drop()
	second := nextConn(t, dialer)

	if got := second.nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 7 {
		t.Errorf("scope after reconnecting = %+v", got)
	}
	if got := rec.next(t); got.Change.Op != "resync" || got.SubscriptionID != "sub-1" {
		t.Errorf("event after reconnecting = %+v, want a resync", got)
	}
}

func TestReconnectingKeepsTryingWhileTheWorkerIsDown(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	dialer.mu.Lock()
	dialer.failures = 3
	dialer.mu.Unlock()

	conn.drop()
	nextConn(t, dialer)

	if got := rec.next(t); got.Change.Op != "resync" {
		t.Errorf("event = %+v, want a resync", got)
	}
	dialer.mu.Lock()
	defer dialer.mu.Unlock()
	if dialer.dials != 5 {
		t.Errorf("dials = %d, want 1 + 3 failures + 1 success", dialer.dials)
	}
}

func TestAnUnreadableChangeAsksBlancToReload(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	conn.incoming <- []byte(`not json`)

	if got := rec.next(t); got.Change.Op != "resync" {
		t.Errorf("event = %+v", got)
	}
}

func TestUnsubscribingClosesTheConnectionAndStopsEvents(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	if err := hub.Unsubscribe("sub-1"); err != nil {
		t.Fatalf("Unsubscribe = %v", err)
	}
	if err := hub.Unsubscribe("sub-1"); !errors.Is(err, feed.ErrUnknown) {
		t.Fatalf("second Unsubscribe = %v, want ErrUnknown", err)
	}

	select {
	case <-conn.closed:
	case <-time.After(wait):
		t.Fatal("the connection stayed open")
	}
	rec.none(t)
	subscribe(t, hub, dialer, "sub-1")
}

func TestAScopeLargerThanTheWorkerAcceptsWatchesEverythingAndFiltersHere(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	ids := make([]int64, feed.MaxScopeLists+1)
	for i := range ids {
		ids[i] = int64(i + 1)
	}

	hub.Watch("sub-1", feed.Scope{ListIDs: ids})

	if got := conn.nextWrite(t); !got.AllLists {
		t.Fatalf("scope sent = %+v, want all lists", got)
	}
	conn.incoming <- []byte(`{"entity":"item","op":"created","list_id":9999,"ref":"1"}`)
	conn.incoming <- []byte(`{"entity":"item","op":"created","list_id":5,"ref":"2"}`)
	if got := rec.next(t); got.Change.ListID != 5 {
		t.Errorf("event = %+v, want only the watched list", got)
	}
}

func TestCloseStopsEverySubscriptionAndRefusesNewOnes(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	hub.Close()

	select {
	case <-conn.closed:
	case <-time.After(wait):
		t.Fatal("the connection stayed open")
	}
	if err := hub.Subscribe(context.Background(), "sub-2"); !errors.Is(err, feed.ErrClosed) {
		t.Errorf("Subscribe after Close = %v, want ErrClosed", err)
	}
}

func TestAWatchNeverWaitsForTheConnectionAndTheLastScopeWins(t *testing.T) {
	hub, dialer, _ := newHub(t)
	dialer.gate = make(chan struct{})
	conn := subscribe(t, hub, dialer, "sub-1")

	started := time.Now()
	for i := int64(1); i <= 5; i++ {
		hub.Watch("sub-1", feed.Scope{ListIDs: []int64{i}})
	}
	if took := time.Since(started); took > time.Second {
		t.Fatalf("five watches took %v while the connection was stuck", took)
	}

	close(dialer.gate)
	var last feed.Scope
	for last.ListIDs == nil || last.ListIDs[0] != 5 {
		last = conn.nextWrite(t)
	}
}

func TestCloseCancelsASubscribeThatIsStillConnecting(t *testing.T) {
	hub, dialer, _ := newHub(t)
	dialer.block = true
	result := make(chan error, 1)
	go func() { result <- hub.Subscribe(context.Background(), "sub-1") }()
	time.Sleep(50 * time.Millisecond)

	closed := make(chan struct{})
	go func() { hub.Close(); close(closed) }()

	select {
	case <-closed:
	case <-time.After(wait):
		t.Fatal("Close waited for the connection attempt")
	}
	if err := <-result; err == nil {
		t.Error("Subscribe succeeded although the feed was closed")
	}
}
