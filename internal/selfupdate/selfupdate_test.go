package selfupdate

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func serve(t *testing.T, status int, body string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func executableAt(t *testing.T, path string) func() (string, error) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	return func() (string, error) { return path, nil }
}

func installedAt(t *testing.T, prefix string) func() (string, error) {
	t.Helper()
	return executableAt(t, filepath.Join(prefix, "bin", "blanc-store-d1"))
}

func updater(url string, exe func() (string, error)) (*Updater, *bytes.Buffer, *bytes.Buffer) {
	var out, errOut bytes.Buffer
	u := New(Options{Getenv: func(string) string { return url }, Stdout: &out, Stderr: &errOut}, nil)
	u.executable = exe
	return u, &out, &errOut
}

func resolved(t *testing.T, dir string) string {
	t.Helper()
	path, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestUpdate_RunsTheFetchedScriptWithThePrefixOfTheRunningBinary(t *testing.T) {
	prefix := t.TempDir()
	u, out, _ := updater(serve(t, http.StatusOK, `printf '%s\n' "$@"; echo "script ran"`), installedAt(t, prefix))

	if err := u.Update(context.Background(), Request{Release: "0.5.0", Quiet: true}); err != nil {
		t.Fatal(err)
	}

	want := "--prefix\n" + resolved(t, prefix) + "\n--release\n0.5.0\n--quiet\nscript ran\n"
	if out.String() != want {
		t.Errorf("script output = %q, want %q", out.String(), want)
	}
}

func TestUpdate_PassesOnlyThePrefixByDefault(t *testing.T) {
	prefix := t.TempDir()
	u, out, _ := updater(serve(t, http.StatusOK, `printf '%s\n' "$@"`), installedAt(t, prefix))

	if err := u.Update(context.Background(), Request{}); err != nil {
		t.Fatal(err)
	}

	if want := "--prefix\n" + resolved(t, prefix) + "\n"; out.String() != want {
		t.Errorf("arguments = %q, want %q", out.String(), want)
	}
}

func TestUpdate_KeepsAReleaseFromTheEnvironmentAwayFromTheScript(t *testing.T) {
	t.Setenv(envRelease, "9.9.9")
	u, out, _ := updater(serve(t, http.StatusOK, `printf '[%s]' "${`+envRelease+`:-}"`), installedAt(t, t.TempDir()))

	if err := u.Update(context.Background(), Request{}); err != nil {
		t.Fatal(err)
	}

	if out.String() != "[]" {
		t.Errorf("the script saw %s = %q, want it unset", envRelease, out.String())
	}
}

func TestUpdate_ReportsAFailingScript(t *testing.T) {
	u, _, _ := updater(serve(t, http.StatusOK, "exit 3"), installedAt(t, t.TempDir()))

	err := u.Update(context.Background(), Request{})

	if err == nil || !strings.Contains(err.Error(), "the install script failed") || !strings.Contains(err.Error(), "exit status 3") {
		t.Errorf("Update = %v, want the install script failure with its exit status", err)
	}
}

func TestUpdate_StopsTheScriptWithTermWhenTheCallIsCancelled(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "trapped")
	script := "trap 'touch " + marker + "; exit 143' TERM\nwhile :; do sleep 0.05; done"
	u, _, _ := updater(serve(t, http.StatusOK, script), installedAt(t, t.TempDir()))
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	err := u.Update(ctx, Request{})

	if err == nil {
		t.Fatal("Update succeeded after it was cancelled")
	}
	if _, statErr := os.Stat(marker); statErr != nil {
		t.Errorf("the script did not get SIGTERM, so its cleanup could not run: %v", statErr)
	}
}

func TestUpdate_RunsNothingWhenTheScriptCannotBeFetched(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	u, _, _ := updater(serve(t, http.StatusNotFound, "touch "+marker), installedAt(t, t.TempDir()))

	err := u.Update(context.Background(), Request{})

	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Errorf("Update = %v, want an error naming the status", err)
	}
	if _, statErr := os.Stat(marker); statErr == nil {
		t.Error("a script that was not served successfully must not run")
	}
}

func TestUpdate_RefusesABinaryThatIsNotInABinDirectory(t *testing.T) {
	u, _, _ := updater(serve(t, http.StatusOK, "exit 0"), executableAt(t, filepath.Join(t.TempDir(), "blanc-store-d1")))

	err := u.Update(context.Background(), Request{})

	if err == nil || !strings.Contains(err.Error(), "not in a bin directory") {
		t.Errorf("Update = %v, want a refusal that names the missing bin directory", err)
	}
}

func TestUpdate_RefusesABinaryThatAPackageManagerOwns(t *testing.T) {
	for name, path := range map[string]string{
		"Homebrew": filepath.Join(t.TempDir(), "Cellar", "blanc", "0.7.0", "bin", "blanc-store-d1"),
		"Nix":      filepath.Join(t.TempDir(), "nix", "store", "abc-blanc", "bin", "blanc-store-d1"),
	} {
		marker := filepath.Join(t.TempDir(), "ran")
		u, _, _ := updater(serve(t, http.StatusOK, "touch "+marker), executableAt(t, path))
		if name == "Nix" {
			u.executable = func() (string, error) { return "/nix/store/abc-blanc/bin/blanc", nil }
		}

		err := u.Update(context.Background(), Request{})

		if err == nil || !strings.Contains(err.Error(), name+" manages") {
			t.Errorf("%s: Update = %v, want a refusal that names the package manager", name, err)
		}
		if _, statErr := os.Stat(marker); statErr == nil {
			t.Errorf("%s: the script must not run for a binary that a package manager owns", name)
		}
	}
}

func TestUpdate_RefusesAScriptThatIsTooLarge(t *testing.T) {
	u, _, _ := updater(serve(t, http.StatusOK, strings.Repeat("#", maxScriptSize+1)), installedAt(t, t.TempDir()))

	if err := u.Update(context.Background(), Request{}); err == nil || !strings.Contains(err.Error(), "larger than 1 MiB") {
		t.Errorf("Update = %v, want a refusal of an oversized script", err)
	}
}

func TestUpdate_RequiresHTTPSExceptOnThisMachine(t *testing.T) {
	for _, address := range []string{"http://example.test/install.sh", "ftp://example.test/install.sh", "install.sh", "https://"} {
		u, _, _ := updater(address, installedAt(t, t.TempDir()))

		err := u.Update(context.Background(), Request{})

		if err == nil || !strings.Contains(err.Error(), EnvInstallURL) {
			t.Errorf("%q: Update = %v, want a refusal that names %s", address, err, EnvInstallURL)
		}
	}
}

func TestUpdate_HidesTheCredentialsOfTheAddressInErrors(t *testing.T) {
	u, _, _ := updater("http://user:secret@example.test/install.sh", installedAt(t, t.TempDir()))

	err := u.Update(context.Background(), Request{})

	if err == nil || strings.Contains(err.Error(), "secret") {
		t.Errorf("Update = %v, want an error without the password", err)
	}
}

func TestUpdate_RefusesARedirectFromHTTPSToHTTP(t *testing.T) {
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("exit 0")) }))
	defer plain.Close()
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plain.URL, http.StatusFound)
	}))
	defer secure.Close()
	u, _, _ := updater(secure.URL, installedAt(t, t.TempDir()))
	u.client = secure.Client()
	u.client.CheckRedirect = refuseDowngrade

	err := u.Update(context.Background(), Request{})

	if err == nil || !strings.Contains(err.Error(), "refused a redirect from https") {
		t.Errorf("Update = %v, want a refusal of the downgrade", err)
	}
}

func TestNew_ReadsTheScriptAddressFromTheEnvironment(t *testing.T) {
	if got := New(Options{Getenv: func(string) string { return "" }}, nil).url; got != DefaultInstallURL {
		t.Errorf("default url = %q", got)
	}
	getenv := func(k string) string {
		if k == EnvInstallURL {
			return "https://example.test/install.sh"
		}
		return ""
	}
	if got := New(Options{Getenv: getenv}, nil).url; got != "https://example.test/install.sh" {
		t.Errorf("url from the environment = %q", got)
	}
}
