package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/zion-off/blanc-d1/internal/selfupdate"
)

type fakeUpdater struct {
	got    selfupdate.Request
	called bool
	err    error
}

func (f *fakeUpdater) Update(_ context.Context, req selfupdate.Request) error {
	f.got, f.called = req, true
	return f.err
}

func runFake(f *fakeUpdater, args ...string) (int, string) {
	var stderr bytes.Buffer
	code := update(context.Background(), args, &stderr, func(*slog.Logger) updater { return f })
	return code, stderr.String()
}

func TestUpdate_AsksForTheLatestReleaseByDefault(t *testing.T) {
	f := &fakeUpdater{}

	if code, stderr := runFake(f); code != 0 || stderr != "" {
		t.Fatalf("code = %d, stderr = %q", code, stderr)
	}

	if f.got.Release != "" || f.got.Quiet {
		t.Errorf("request = %+v, want the latest release and no quiet flag", f.got)
	}
}

func TestUpdate_PassesTheReleaseAndQuietOn(t *testing.T) {
	f := &fakeUpdater{}

	if code, _ := runFake(f, "--release", "0.1.0", "-q"); code != 0 {
		t.Fatalf("code = %d", code)
	}

	if f.got.Release != "0.1.0" || !f.got.Quiet {
		t.Errorf("request = %+v, want release 0.1.0 and quiet", f.got)
	}
}

func TestUpdate_FailsWithTheErrorOfTheUpdater(t *testing.T) {
	f := &fakeUpdater{err: errors.New("the install script failed: exit status 1")}

	code, stderr := runFake(f)

	if code != exitFailure || !strings.Contains(stderr, "the install script failed: exit status 1") {
		t.Errorf("code = %d, stderr = %q", code, stderr)
	}
}

func TestUpdate_LogsToStandardErrorOnlyWhenVerbose(t *testing.T) {
	logging := func(log *slog.Logger) updater {
		log.Debug("tracing")
		return &fakeUpdater{}
	}
	for args, want := range map[string]bool{"": false, "--verbose": true} {
		var stderr bytes.Buffer
		var argv []string
		if args != "" {
			argv = []string{args}
		}

		update(context.Background(), argv, &stderr, logging)

		if got := strings.Contains(stderr.String(), "tracing"); got != want {
			t.Errorf("args %q: logged = %v, want %v; stderr = %q", args, got, want, stderr.String())
		}
	}
}

func TestUpdate_RefusesOperandsAndUnknownOptions(t *testing.T) {
	for _, args := range [][]string{{"now"}, {"--nope"}} {
		f := &fakeUpdater{}

		code, _ := runFake(f, args...)

		if code != exitUsage || f.called {
			t.Errorf("%v: code = %d, called = %v, want a usage error and no update", args, code, f.called)
		}
	}
}

func TestUpdate_HelpExitsWithoutUpdating(t *testing.T) {
	f := &fakeUpdater{}

	code, stderr := runFake(f, "--help")

	if code != 0 || f.called || !strings.Contains(stderr, "blanc-store-d1 update") {
		t.Errorf("code = %d, called = %v, stderr = %q", code, f.called, stderr)
	}
}
