package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/zion-off/blanc-d1/internal/selfupdate"
)

const (
	program     = "blanc-store-d1"
	exitFailure = 1
	exitUsage   = 2
)

type updater interface {
	Update(ctx context.Context, req selfupdate.Request) error
}

func runUpdate(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	newUpdater := func(log *slog.Logger) updater {
		return selfupdate.New(selfupdate.Options{Getenv: os.Getenv, Stdout: os.Stdout, Stderr: os.Stderr}, log)
	}
	return update(ctx, args, os.Stderr, newUpdater)
}

func update(ctx context.Context, args []string, stderr io.Writer, newUpdater func(*slog.Logger) updater) int {
	fs := flag.NewFlagSet(program+" update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage:\n  %[1]s update [--release VERSION] [--quiet] [--verbose]\n\nUpdates %[1]s to the latest release by running install.sh for the install\nprefix of this program. A release that is already installed is left alone.\n\nOptions:\n", program)
		fs.PrintDefaults()
	}
	release := fs.String("release", "", "install release `VERSION` instead of the latest")
	quiet := fs.Bool("quiet", false, "print only warnings and errors")
	fs.BoolVar(quiet, "q", false, "same as --quiet")
	verbose := fs.Bool("verbose", false, "log what the update does to standard error")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return exitUsage
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "%s: update takes no arguments, got %q\n", program, fs.Arg(0))
		return exitUsage
	}
	log := slog.New(slog.DiscardHandler)
	if *verbose {
		log = slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	if err := newUpdater(log).Update(ctx, selfupdate.Request{Release: *release, Quiet: *quiet}); err != nil {
		fmt.Fprintf(stderr, "%s: %v\n", program, err)
		return exitFailure
	}
	return 0
}
