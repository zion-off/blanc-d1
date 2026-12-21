package feed_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strconv"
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
	// linger, when set, holds Close until it is closed, the way a
	// WebSocket waits for the close handshake while reads still return
	// the messages that arrive.
	linger chan struct{}
	// writeErr, when set, fails every write.
	writeErr error
}

func newFakeConn() *fakeConn {
	return &fakeConn{incoming: make(chan []byte, 16), written: make(chan []byte, 16), closed: make(chan struct{})}
}

func (c *fakeConn) Read(ctx context.Context) ([]byte, error) {
	select {
	case payload := <-c.incoming:
		return payload, nil
	default:
	}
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
	if c.writeErr != nil {
		return c.writeErr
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
	if c.linger != nil {
		<-c.linger
	}
	c.once.Do(func() { close(c.closed) })
	return nil
}

func (c *fakeConn) drop() { c.Close() }

type fakeDialer struct {
	mu       sync.Mutex
	conns    chan *fakeConn
	failures int
	dials    int
	cursors  []feed.Cursor
	gate     chan struct{}
	block    bool
}

func newFakeDialer() *fakeDialer { return &fakeDialer{conns: make(chan *fakeConn, 16)} }

func (d *fakeDialer) Dial(ctx context.Context, from feed.Cursor) (feed.Conn, error) {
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
	d.cursors = append(d.cursors, from)
	if d.failures > 0 {
		d.failures--
		return nil, errors.New("the Worker is unreachable")
	}
	conn := newFakeConn()
	conn.gate = d.gate
	d.conns <- conn
	return conn, nil
}

type change struct {
	Entity         string          `json:"entity"`
	Op             string          `json:"op"`
	ListID         int64           `json:"list_id"`
	Ref            string          `json:"ref"`
	PreviousListID int64           `json:"previous_list_id"`
	Item           json.RawMessage `json:"item"`
}

type event struct {
	SubscriptionID string `json:"subscription_id"`
	Change         change `json:"change"`
}

// changeAt is a message of the Worker carrying a change with its seq.
func changeAt(seq int, change string) []byte {
	return []byte(`{"seq":` + strconv.Itoa(seq) + `,"change":` + change + `}`)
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

func TestChangesFromTheWorkerReachBlancWithTheSubscriptionIDAndTheirRecords(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{3}})

	conn.incoming <- changeAt(1, `{"entity":"item","op":"created","list_id":3,"ref":"9","item":{"id":9,"title":"x"}}`)

	got := rec.next(t)
	if got.SubscriptionID != "sub-1" || got.Change.Op != "created" || got.Change.ListID != 3 || string(got.Change.Item) != `{"id":9,"title":"x"}` {
		t.Errorf("event = %+v", got)
	}
}

func TestAPositionOrAResyncFromTheWorkerIsHandledHere(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	conn.incoming <- []byte(`{"seq":4}`)
	conn.incoming <- []byte(`{"seq":9,"resync":true}`)

	if got := rec.next(t); got.Change.Op != "resync" {
		t.Errorf("event = %+v, want a resync", got)
	}
	rec.none(t)
}

func TestEachSubscriptionHasItsOwnConnection(t *testing.T) {
	hub, dialer, rec := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")
	second := subscribe(t, hub, dialer, "sub-2")

	second.incoming <- changeAt(1, `{"entity":"list","op":"updated","list_id":1,"ref":"1"}`)
	first.incoming <- changeAt(2, `{"entity":"list","op":"deleted","list_id":2,"ref":"2"}`)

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

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{4, 5}})

	if got := conn.nextWrite(t); got.AllLists || len(got.ListIDs) != 2 || got.ListIDs[0] != 4 {
		t.Errorf("scope = %+v", got)
	}
}

func TestAScopeWithoutListsIsSentAsAnEmptyArray(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	hub.Watch(context.Background(), "sub-1", feed.Scope{AllLists: true})

	if got := string(conn.nextRaw(t)); got != `{"all_lists":true,"list_ids":[]}` {
		t.Errorf("scope sent = %s", got)
	}
}

func TestAWatchForAnUnknownSubscriptionIsIgnored(t *testing.T) {
	hub, _, _ := newHub(t)

	hub.Watch(context.Background(), "nobody", feed.Scope{AllLists: true})
}

func TestADuplicateIDIsRefusedAndKeepsTheFirstSubscription(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	if err := hub.Subscribe(context.Background(), "sub-1"); !errors.Is(err, feed.ErrDuplicate) {
		t.Fatalf("second Subscribe = %v, want ErrDuplicate", err)
	}
	conn.incoming <- changeAt(1, `{"entity":"list","op":"created","list_id":1,"ref":"1"}`)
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

func TestALostConnectionResumesAfterTheLastSeqWithItsScopeAndNoResync(t *testing.T) {
	hub, dialer, rec := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{7}})
	first.nextWrite(t)
	first.incoming <- []byte(`{"seq":3}`)
	first.incoming <- changeAt(5, `{"entity":"list","op":"created","list_id":2,"ref":"2"}`)
	rec.next(t)

	first.drop()
	second := nextConn(t, dialer)

	if got := second.nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 7 {
		t.Errorf("scope after reconnecting = %+v", got)
	}
	dialer.mu.Lock()
	cursors := append([]feed.Cursor(nil), dialer.cursors...)
	dialer.mu.Unlock()
	if want := []feed.Cursor{{}, {Seq: 5, Known: true}}; len(cursors) != 2 || cursors[0] != want[0] || cursors[1] != want[1] {
		t.Errorf("dialled from %+v, want %+v", cursors, want)
	}
	rec.none(t)
}

func TestAResumingConnectionSendsItsScopeEvenWhenItIsEmpty(t *testing.T) {
	hub, dialer, _ := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")
	first.incoming <- []byte(`{"seq":3}`)
	time.Sleep(20 * time.Millisecond)

	first.drop()
	second := nextConn(t, dialer)

	if got := string(second.nextRaw(t)); got != `{"all_lists":false,"list_ids":[]}` {
		t.Errorf("scope sent = %s", got)
	}
}

func TestAConnectionLostBeforeItsPositionArrivedAsksBlancToReload(t *testing.T) {
	hub, dialer, rec := newHub(t)
	first := subscribe(t, hub, dialer, "sub-1")

	first.drop()
	nextConn(t, dialer)

	if got := rec.next(t); got.Change.Op != "resync" || got.SubscriptionID != "sub-1" {
		t.Errorf("event after reconnecting = %+v, want a resync", got)
	}
}

func TestTheFirstReconnectAfterAConnectionThatHeldIsImmediate(t *testing.T) {
	dialer := newFakeDialer()
	rec := recorder{events: make(chan event, 64)}
	slow := feed.Backoff{Initial: 100 * time.Millisecond, Max: time.Hour}
	hub := feed.NewHub(slog.New(slog.NewTextHandler(io.Discard, nil)), dialer, rec, slow)
	t.Cleanup(hub.Close)
	first := subscribe(t, hub, dialer, "sub-1")
	time.Sleep(150 * time.Millisecond)

	started := time.Now()
	first.drop()
	nextConn(t, dialer)

	if took := time.Since(started); took >= slow.Initial {
		t.Errorf("reconnecting took %v", took)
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

func TestAnUnreadableMessageAsksBlancToReload(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")

	for _, payload := range []string{`not json`, `{"change":{"entity":"list"}}`, `{"seq":1,"change":"x"}`} {
		conn.incoming <- []byte(payload)

		if got := rec.next(t); got.Change.Op != "resync" {
			t.Errorf("%s: event = %+v", payload, got)
		}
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

func TestAnItemChangeOutsideTheLatestScopeIsDroppedHereWhateverTheWorkerSent(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	conn.incoming <- changeAt(1, `{"entity":"item","op":"created","list_id":1,"ref":"1"}`)
	rec.none(t)

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1, 2}})
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1}})
	conn.incoming <- changeAt(2, `{"entity":"item","op":"created","list_id":2,"ref":"2"}`)
	conn.incoming <- changeAt(3, `{"entity":"item","op":"created","list_id":1,"ref":"3"}`)

	if got := rec.next(t); got.Change.Ref != "3" {
		t.Errorf("event = %+v, want only the change in the watched list", got)
	}
}

// watchReturns runs a watch and tells when it returns.
func watchReturns(hub *feed.Hub, scope feed.Scope) <-chan struct{} {
	returned := make(chan struct{})
	go func() {
		defer close(returned)
		hub.Watch(context.Background(), "sub-1", scope)
	}()
	return returned
}

func returnsSoon(returned <-chan struct{}) bool {
	select {
	case <-returned:
		return true
	case <-time.After(50 * time.Millisecond):
		return false
	}
}

const confirmed = `{"seq":4,"watched":true}`

func TestTheFirstWatchOfANewSubscriptionReturnsWithoutTheWorkerConfirmingIt(t *testing.T) {
	hub, dialer, _ := newHub(t)
	hub.SetConfirmTimeout(time.Hour)
	conn := subscribe(t, hub, dialer, "sub-1")

	select {
	case <-watchReturns(hub, feed.Scope{ListIDs: []int64{1}}):
	case <-time.After(wait):
		t.Fatal("the watch waited for a confirmation, holding back what blanc sent after it")
	}
	if got := conn.nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 1 {
		t.Errorf("scope sent = %+v", got)
	}
}

func TestAWatchWiderThanTheScopeTheWorkerConfirmedReturnsOnceItConfirmsTheNewOne(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	if !returnsSoon(watchReturns(hub, feed.Scope{ListIDs: []int64{1, 2}})) {
		t.Fatal("a watch on a new connection, which hears every list, waited")
	}
	conn.nextWrite(t)
	conn.incoming <- []byte(confirmed)
	if !returnsSoon(watchReturns(hub, feed.Scope{ListIDs: []int64{1}})) {
		t.Fatal("a narrower watch waited")
	}
	conn.nextWrite(t)

	returned := watchReturns(hub, feed.Scope{ListIDs: []int64{1, 3}})

	if returnsSoon(returned) {
		t.Fatal("a wider watch returned before the Worker confirmed it")
	}
	conn.nextWrite(t)
	conn.incoming <- []byte(confirmed)
	if returnsSoon(returned) {
		t.Fatal("a wider watch returned when the Worker confirmed an older scope")
	}
	conn.incoming <- []byte(confirmed)
	if !returnsSoon(returned) {
		t.Fatal("the watch did not return once the Worker confirmed it")
	}
}

func TestAWatchStopsWaitingWhenTheConnectionDropsAndTheScopeIsSentOnResuming(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	conn.incoming <- []byte(`{"seq":4}`)
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1}})
	conn.nextWrite(t)
	conn.incoming <- []byte(confirmed)

	returned := watchReturns(hub, feed.Scope{ListIDs: []int64{2}})
	conn.nextWrite(t)
	conn.drop()

	if !returnsSoon(returned) {
		t.Fatal("the watch kept waiting after the connection dropped")
	}
	if got := nextConn(t, dialer).nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 2 {
		t.Errorf("scope sent on resuming = %+v", got)
	}
}

func TestAWatchTheWorkerDoesNotConfirmResumesAfterTheLastSeqWithTheNewScope(t *testing.T) {
	hub, dialer, _ := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	conn.incoming <- []byte(`{"seq":4}`)
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1}})
	conn.nextWrite(t)
	conn.incoming <- []byte(confirmed)

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{2}})

	resumed := nextConn(t, dialer)
	if got := resumed.nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 2 {
		t.Errorf("scope sent on resuming = %+v", got)
	}
	dialer.mu.Lock()
	defer dialer.mu.Unlock()
	if from := dialer.cursors[len(dialer.cursors)-1]; from != (feed.Cursor{Seq: 4, Known: true}) {
		t.Errorf("resumed from %+v, want after seq 4", from)
	}
}

// lastDial is the cursor of the latest connection to the Worker.
func (d *fakeDialer) lastDial() feed.Cursor {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.cursors[len(d.cursors)-1]
}

func TestAWatchTheWorkerDoesNotConfirmIgnoresWhatTheDroppedConnectionSendsWhileItCloses(t *testing.T) {
	hub, dialer, rec := newHub(t)
	hub.SetConfirmTimeout(100 * time.Millisecond)
	conn := subscribe(t, hub, dialer, "sub-1")
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1}})
	conn.nextWrite(t)
	conn.incoming <- changeAt(4, `{"entity":"item","op":"created","list_id":1,"ref":"4"}`)
	rec.next(t)
	conn.incoming <- []byte(confirmed)
	conn.linger = make(chan struct{})

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1, 2}})
	conn.incoming <- []byte(`{"seq":5}`)
	conn.incoming <- []byte(`{"seq":5,"watched":true}`)
	close(conn.linger)

	nextConn(t, dialer)
	if from := dialer.lastDial(); from != (feed.Cursor{Seq: 4, Known: true}) {
		t.Errorf("resumed from %+v, want after seq 4, the last change heard before the watch returned", from)
	}
}

func TestAScopeThatCannotBeSentIgnoresWhatTheDroppedConnectionSendsWhileItCloses(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{1}})
	conn.nextWrite(t)
	conn.incoming <- changeAt(4, `{"entity":"item","op":"created","list_id":1,"ref":"4"}`)
	rec.next(t)
	conn.writeErr = errors.New("the connection broke")
	conn.linger = make(chan struct{})

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{2}})
	conn.incoming <- []byte(`{"seq":5}`)
	close(conn.linger)

	resumed := nextConn(t, dialer)
	if from := dialer.lastDial(); from != (feed.Cursor{Seq: 4, Known: true}) {
		t.Errorf("resumed from %+v, want after seq 4", from)
	}
	if got := resumed.nextWrite(t); len(got.ListIDs) != 1 || got.ListIDs[0] != 2 {
		t.Errorf("scope sent on resuming = %+v", got)
	}
	rec.none(t)
}

func TestAScopeLargerThanTheWorkerAcceptsWatchesEverythingAndFiltersHere(t *testing.T) {
	hub, dialer, rec := newHub(t)
	conn := subscribe(t, hub, dialer, "sub-1")
	ids := make([]int64, feed.MaxScopeLists+1)
	for i := range ids {
		ids[i] = int64(i + 1)
	}

	hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: ids})

	if got := conn.nextWrite(t); !got.AllLists {
		t.Fatalf("scope sent = %+v, want all lists", got)
	}
	conn.incoming <- changeAt(1, `{"entity":"item","op":"created","list_id":9999,"ref":"1"}`)
	conn.incoming <- changeAt(2, `{"entity":"item","op":"updated","list_id":9998,"ref":"2","previous_list_id":5}`)
	conn.incoming <- changeAt(3, `{"entity":"item","op":"created","list_id":5,"ref":"3"}`)
	if got := rec.next(t); got.Change.PreviousListID != 5 {
		t.Errorf("event = %+v, want the move out of the watched list", got)
	}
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

func TestAStuckConnectionHoldsAWatchNoLongerThanTheConfirmationTimeoutAndTheLastScopeWins(t *testing.T) {
	hub, dialer, _ := newHub(t)
	dialer.gate = make(chan struct{})
	conn := subscribe(t, hub, dialer, "sub-1")

	started := time.Now()
	for i := int64(1); i <= 5; i++ {
		hub.Watch(context.Background(), "sub-1", feed.Scope{ListIDs: []int64{i}})
	}
	if took := time.Since(started); took > 3*time.Second {
		t.Fatalf("five watches took %v while the connection was stuck", took)
	}

	close(dialer.gate)
	deadline := time.After(wait)
	for {
		select {
		case payload := <-conn.written:
			if string(payload) == `{"all_lists":false,"list_ids":[5]}` {
				return
			}
		case conn = <-dialer.conns:
		case <-deadline:
			t.Fatal("the last scope was not sent")
		}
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
