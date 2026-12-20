package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/zion-off/blanc-d1/internal/backend"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
	"github.com/zion-off/blanc-d1/internal/worker"
)

var version = "dev"

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--version":
			fmt.Println(version)
			return
		case "update":
			os.Exit(runUpdate(os.Args[2:]))
		}
	}
	os.Exit(run())
}

func run() int {
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	connect := func(url, token string) (backend.Remote, error) {
		client, err := worker.New(url, token, nil)
		if err != nil {
			return nil, err
		}
		return client, nil
	}
	out := jsonrpc.NewWriter(os.Stdout)
	store := backend.New(log, connect, out)
	defer store.Close()
	server := jsonrpc.Server{
		Handler:       store,
		Notifications: store,
		Log:           log,
		StopAfter:     "shutdown",
	}
	log.Info("started", "version", version)
	if err := server.Serve(ctx, os.Stdin, out); err != nil {
		log.Error("stopped on an error", "error", err)
		return 1
	}
	return 0
}
