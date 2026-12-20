package selfupdate

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	EnvInstallURL = "BLANC_D1_INSTALL_URL"
	envRelease    = "BLANC_D1_RELEASE"

	DefaultInstallURL = "https://raw.githubusercontent.com/zion-off/blanc-d1/main/install.sh"

	shell         = "sh"
	maxScriptSize = 1 << 20
	headerTimeout = 30 * time.Second
	stopTimeout   = 10 * time.Second
)

var packageManagerRoots = []struct{ marker, name string }{
	{"/Cellar/", "Homebrew"},
	{"/nix/store/", "Nix"},
}

type Options struct {
	Getenv func(string) string
	Stdout io.Writer
	Stderr io.Writer
}

type Request struct {
	Release string
	Quiet   bool
}

type Updater struct {
	url        string
	stdout     io.Writer
	stderr     io.Writer
	client     *http.Client
	executable func() (string, error)
	log        *slog.Logger
}

func New(opts Options, log *slog.Logger) *Updater {
	address := opts.Getenv(EnvInstallURL)
	if address == "" {
		address = DefaultInstallURL
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = headerTimeout
	client := &http.Client{Transport: transport, CheckRedirect: refuseDowngrade}
	return &Updater{url: address, stdout: opts.Stdout, stderr: opts.Stderr, client: client, executable: os.Executable, log: log}
}

func refuseDowngrade(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	if via[len(via)-1].URL.Scheme == "https" && req.URL.Scheme != "https" {
		return fmt.Errorf("refused a redirect from https to %s", req.URL.Redacted())
	}
	return nil
}

func (u *Updater) Update(ctx context.Context, req Request) error {
	prefix, err := u.prefix(ctx)
	if err != nil {
		u.log.WarnContext(ctx, "cannot choose an install prefix", "error", err)
		return err
	}
	script, err := u.fetch(ctx)
	if err != nil {
		return err
	}
	u.log.InfoContext(ctx, "running the install script", "prefix", prefix, "release", req.Release, "bytes", len(script))
	if err := u.run(ctx, script, installArgs(prefix, req)); err != nil {
		u.log.ErrorContext(ctx, "the install script failed", "prefix", prefix, "error", err)
		return err
	}
	u.log.InfoContext(ctx, "the install script finished", "prefix", prefix)
	return nil
}

func (u *Updater) run(ctx context.Context, script []byte, args []string) error {
	cmd := exec.CommandContext(ctx, shell, append([]string{"-s", "--"}, args...)...)
	cmd.Stdin = bytes.NewReader(script)
	cmd.Stdout, cmd.Stderr = u.stdout, u.stderr
	cmd.Env = slices.DeleteFunc(os.Environ(), func(entry string) bool { return strings.HasPrefix(entry, envRelease+"=") })
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = stopTimeout
	if err := cmd.Run(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return fmt.Errorf("%s is required to run the install script but was not found", shell)
		}
		return fmt.Errorf("the install script failed: %w", err)
	}
	return nil
}

func installArgs(prefix string, req Request) []string {
	args := []string{"--prefix", prefix}
	if req.Release != "" {
		args = append(args, "--release", req.Release)
	}
	if req.Quiet {
		args = append(args, "--quiet")
	}
	return args
}

func (u *Updater) prefix(ctx context.Context) (string, error) {
	exe, err := u.executable()
	if err != nil {
		return "", fmt.Errorf("cannot find where blanc-store-d1 is installed: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		u.log.DebugContext(ctx, "could not resolve the executable path", "executable", exe, "error", err)
	} else {
		exe = resolved
	}
	for _, root := range packageManagerRoots {
		if strings.Contains(exe, root.marker) {
			return "", fmt.Errorf("blanc-store-d1 is at %s, which %s manages; update it with %s instead", exe, root.name, strings.ToLower(root.name))
		}
	}
	dir := filepath.Dir(exe)
	if filepath.Base(dir) != "bin" {
		return "", fmt.Errorf("blanc-store-d1 is at %s, which is not in a bin directory, so there is no install prefix to update; run install.sh with --prefix instead", exe)
	}
	return filepath.Dir(dir), nil
}

func (u *Updater) fetch(ctx context.Context) ([]byte, error) {
	address, err := u.checkedURL()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("%s is not a usable address: %w", EnvInstallURL, err)
	}
	started := time.Now()
	resp, err := u.client.Do(req)
	if err != nil {
		u.log.ErrorContext(ctx, "could not fetch the install script", "url", address.Redacted(), "error", err)
		return nil, fmt.Errorf("could not fetch the install script: %w", err)
	}
	defer resp.Body.Close()
	u.log.DebugContext(ctx, "fetched the install script", "url", address.Redacted(), "status", resp.StatusCode, "elapsed", time.Since(started))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("could not fetch the install script: %s answered %s", address.Host, resp.Status)
	}
	script, err := io.ReadAll(io.LimitReader(resp.Body, maxScriptSize+1))
	if err != nil {
		return nil, fmt.Errorf("could not read the install script: %w", err)
	}
	if len(script) > maxScriptSize {
		return nil, errors.New("the install script is larger than 1 MiB, which is not expected; stopping")
	}
	return script, nil
}

func (u *Updater) checkedURL() (*url.URL, error) {
	address, err := url.Parse(u.url)
	if err != nil || address.Host == "" {
		return nil, fmt.Errorf("%s is not a usable address", EnvInstallURL)
	}
	if address.Scheme != "https" && !(address.Scheme == "http" && isLoopback(address.Hostname())) {
		return nil, fmt.Errorf("%s must be an https address, or an http address on this machine, not %s", EnvInstallURL, address.Redacted())
	}
	return address, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
