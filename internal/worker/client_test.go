package worker_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zion-off/blanc-d1/internal/worker"
)

const token = "0123456789abcdef0123456789abcdef"

type seen struct {
	method, path, auth, contentType, body string
}

func serve(t *testing.T, status int, body string) (*worker.Client, *seen) {
	t.Helper()
	got := &seen{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		*got = seen{r.Method, r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type"), string(payload)}
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)
	client, err := worker.New(server.URL+"/base", token, nil)
	if err != nil {
		t.Fatal(err)
	}
	return client, got
}

func TestCallPostsTheParametersWithTheTokenAndReturnsTheBody(t *testing.T) {
	client, got := serve(t, 200, `{"lists":[]}`+"\n")

	result, err := client.Call(context.Background(), "lists.all", json.RawMessage(`{"a":1}`))

	if err != nil {
		t.Fatal(err)
	}
	if string(result) != `{"lists":[]}` {
		t.Errorf("result = %q", result)
	}
	want := seen{"POST", "/base/v1/lists.all", "Bearer " + token, "application/json", `{"a":1}`}
	if *got != want {
		t.Errorf("request = %+v, want %+v", *got, want)
	}
}

func TestCallSendsAnEmptyObjectWhenThereAreNoParameters(t *testing.T) {
	client, got := serve(t, 200, `null`)

	if _, err := client.Call(context.Background(), "lists.all", nil); err != nil {
		t.Fatal(err)
	}

	if got.body != "{}" {
		t.Errorf("body = %q, want {}", got.body)
	}
}

func TestCallReportsTheWorkersErrorKindAndMessage(t *testing.T) {
	for _, kind := range []string{"not_found", "already_exists", "in_use", "invalid", "conflict", "rate_limited", "unauthorized", "unknown_method", "internal"} {
		client, _ := serve(t, 409, `{"error":{"kind":"`+kind+`","message":"a message"}}`)

		_, err := client.Call(context.Background(), "x", nil)

		var failure *worker.Error
		if !errors.As(err, &failure) || failure.Kind != kind || failure.Message != "a message" {
			t.Errorf("%s: err = %v", kind, err)
		}
	}
}

func TestCallReportsTheEntryOfABatchThatFailed(t *testing.T) {
	cases := map[string]*worker.Entry{
		`{"error":{"kind":"conflict","message":"m","index":1,"id":12}}`: {Index: 1, ID: 12},
		`{"error":{"kind":"invalid","message":"m","index":0}}`:          {Index: 0},
		`{"error":{"kind":"invalid","message":"m"}}`:                    nil,
	}
	for body, want := range cases {
		client, _ := serve(t, 409, body)

		_, err := client.Call(context.Background(), "items.update", nil)

		var failure *worker.Error
		if !errors.As(err, &failure) {
			t.Fatalf("%s: err = %v", body, err)
		}
		if (want == nil) != (failure.Entry == nil) || (want != nil && *failure.Entry != *want) {
			t.Errorf("%s: entry = %+v, want %+v", body, failure.Entry, want)
		}
	}
}

func TestCallTurnsAnUnreadableErrorBodyIntoAnInternalError(t *testing.T) {
	client, _ := serve(t, 502, `<html>bad gateway</html>`)

	_, err := client.Call(context.Background(), "x", nil)

	var failure *worker.Error
	if !errors.As(err, &failure) || failure.Kind != "internal" || !strings.Contains(failure.Message, "502") {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(failure.Message, "bad gateway") {
		t.Error("the message must not repeat the body, which may be HTML")
	}
}

func TestCallReportsARequestTooLargeForCloudflareAsInvalid(t *testing.T) {
	client, _ := serve(t, http.StatusRequestEntityTooLarge, `<html>413</html>`)

	_, err := client.Call(context.Background(), "items.create", nil)

	var failure *worker.Error
	if !errors.As(err, &failure) || failure.Kind != "invalid" || !strings.Contains(failure.Message, "too large") {
		t.Fatalf("err = %v", err)
	}
}

func TestCallRefusesAnAnswerLargerThanItReads(t *testing.T) {
	client, _ := serve(t, 200, `"`+strings.Repeat("x", 64<<20)+`"`)

	_, err := client.Call(context.Background(), "items.by_lists", nil)

	if !errors.Is(err, worker.ErrAnswerTooLarge) {
		t.Fatalf("err = %v, want ErrAnswerTooLarge", err)
	}
}

func TestCallStopsWhenTheContextIsCancelled(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer server.Close()
	defer close(release)
	client, _ := worker.New(server.URL, token, nil)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)

	_, err := client.Call(ctx, "x", nil)

	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
}

func TestCallNamesTheHostButNeverTheTokenWhenTheWorkerIsUnreachable(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	url := server.URL
	server.Close()
	client, _ := worker.New(url, token, nil)

	_, err := client.Call(context.Background(), "x", nil)

	if err == nil || !strings.Contains(err.Error(), client.Host()) {
		t.Fatalf("err = %v, want it to name the host", err)
	}
	if strings.Contains(err.Error(), token) {
		t.Error("the error must not contain the token")
	}
}

func TestNewAcceptsHTTPSAndLoopbackHTTP(t *testing.T) {
	for _, url := range []string{"https://blanc.example.workers.dev", "http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"} {
		if _, err := worker.New(url, token, nil); err != nil {
			t.Errorf("%s: %v", url, err)
		}
	}
}

func TestNewRefusesAnAddressThatWouldSendTheTokenInTheClear(t *testing.T) {
	for _, url := range []string{"http://blanc.example.com", "ftp://blanc.example.com", "blanc.example.com", "", "https://user:pw@blanc.example.com", "http://127.0.0.1.example.com"} {
		_, err := worker.New(url, token, nil)

		if err == nil {
			t.Errorf("%q was accepted", url)
		} else if strings.Contains(err.Error(), token) {
			t.Errorf("%q: the error contains the token", url)
		}
	}
}

func TestNewRefusesAnEmptyTokenOrOneWithWhitespace(t *testing.T) {
	for _, bad := range []string{"", " ", "a b", token + "\n", " " + token} {
		_, err := worker.New("https://blanc.example.com", bad, nil)

		if err == nil {
			t.Errorf("token %q was accepted", bad)
		} else if bad != "" && strings.Contains(err.Error(), strings.TrimSpace(bad)) && strings.TrimSpace(bad) != "" {
			t.Errorf("token %q: the error repeats it", bad)
		}
	}
}
