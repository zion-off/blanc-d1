# blanc-d1

A [blanc](https://github.com/zion-off/blanc) store backend that keeps lists in Cloudflare D1, so the same data shows up on every machine. When one running view changes something, the others update without polling.

## How it works

```
blanc (CLI or TUI) → blanc-store-d1 → HTTPS → Worker → D1
                           └──── WebSocket (TUI only) ←── Durable Object
```

- `blanc-store-d1` is an external store: blanc starts it and talks to it over the [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) on standard input and output.
- The Worker is the only thing that reaches D1. Every read and write goes through it, so each change is recorded in the same transaction and can be announced to the other machines.
- A Durable Object holds the WebSocket of each running TUI and forwards only the changes for the lists it shows.

## Authentication

Every request carries `Authorization: Bearer <token>`. The Worker compares it in constant time against `TOKEN`, and also against `TOKEN_NEXT` while a token is being rotated. A missing or wrong token gets a `401` with no further detail, and the rejection is logged without the token. Each address may fail ten times a minute; after that its failed attempts get `429` until the minute is over. Requests with the right token are never counted or refused. Both secrets must be at least 32 characters.

## API

Every store method is a `POST` to `/v1/<method>`. The body is the method's parameters as JSON, as the [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) defines them, and the response is the method's result, or `null` when it has none. The methods are `lists.create`, `lists.get`, `lists.find_by_name`, `lists.all`, `lists.summaries`, `lists.update`, `lists.delete`, `items.create`, `items.get`, `items.by_list`, `items.update`, `items.delete`, `statuses.create`, `statuses.get`, `statuses.all`, `statuses.delete` and `statuses.seed`. `statuses.seed` inserts the built-in statuses that are missing and can be repeated safely. `lists.update` and `items.update` also carry `expected_updated_at`, the `updated_at` the caller read, and change the record only if it still has that value; otherwise the answer is `conflict`, or `not_found` when the record is gone.

`GET /v1/health` reports whether the database answers a query.

A failure has the body `{ "error": { "kind": "...", "message": "..." } }`.

| Kind | Status |
| --- | --- |
| `unauthorized` | 401 |
| `not_found`, `unknown_method` | 404 |
| `already_exists`, `in_use`, `conflict` | 409 |
| `invalid` | 422 |
| `rate_limited` | 429 |
| `internal` | 500 |

Lists and items also carry three fields that the host sends and the Worker stores as given.

| Field | Type | Rule |
| --- | --- | --- |
| `created_by` | string | 1 to 100 characters, one line, no control characters, no leading or trailing whitespace. Set on create. Required on item update, which replaces it. A list update never changes it. |
| `updated_by` | string | The same rule as `created_by`. Required on create and on update, and replaced by every update. |
| `meta` | object of strings | At most 32 keys. A key is 1 to 64 characters of `a-z`, `0-9`, `.`, `_` or `-` and starts with a letter or a digit. A value is at most 1024 characters on one line without control characters, and may be empty. Always present, `{}` when empty. Replaced as a whole by every update. |

Characters are counted as Unicode code points, and a line break includes U+2028 and U+2029. A value that breaks a rule is answered with `invalid`. Reads, including `lists.summaries`, return the three fields. Statuses do not have them.

The schema lives in `worker/migrations`. The `deploy` workflow applies new migrations to D1 through the shared `migrate-d1` workflow before it deploys the Worker, so a request never waits for a schema check. The first migration starts the database afresh: it drops the tables of blanc-store-d1 0.3.0 and earlier, with their rows. It keeps 0.3.0's record of the migrations it applied, so a 0.3.0 Worker that still serves during that deploy changes nothing; a later release removes that record. The `migrate` job needs the database to exist, so on a new Cloudflare account create it once with `terraform -chdir=infra apply -target=cloudflare_d1_database.blanc_d1` before the first deploy.

A migration is named `0002_description.sql`: four digits, an underscore, then letters, digits, `_`, `.` or `-`, and `.sql`. Every statement ends with `;` and stays under 100 KB, and `pnpm test` checks these rules. Each file is applied in one atomic query with its record in `d1_migrations`, so a file that fails is not recorded and the Worker is not deployed. A migration runs while the previous Worker still serves, so it must work with that Worker too: add a column or table in one release and remove the old one in a later release. The run log shows a Time Travel bookmark taken before the first pending file, which you can restore the database to.

## Change feed

`GET /v1/changes` with `Upgrade: websocket` and the bearer token opens a feed. The client sends its scope as a JSON text message, `{"all_lists": false, "list_ids": [1, 2]}`, whenever it changes (at most 100 list ids). The Worker sends one text message per change, `{"entity": "item", "op": "updated", "list_id": 1, "ref": "7"}`, where `entity` is `list`, `item` or `status` and `op` is `created`, `updated` or `deleted`. A new connection has an empty scope. Changes to lists and statuses always arrive, and changes to items arrive only for the lists in the scope, or for every list when `all_lists` is true. A scope the Worker cannot read closes the connection.

Triggers record every change in the `changes` table in the same transaction as the write. After the response is sent, the write tells one Durable Object, which reads the recorded changes, passes them on to the connected clients and deletes them. The feed does not replay: a client hears what is committed after it connects, and reloads after it reconnects. A change can arrive twice when the Durable Object restarts while delivering. `blanc-store-d1` reconnects with a growing delay and sends blanc a `resync` after each reconnect.

## Using it with blanc

`blanc-store-d1` is a Go program that blanc starts. It translates blanc's [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) on standard input and output into HTTPS calls to the Worker. Install the latest release, for Linux or macOS on amd64 or arm64, under `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/zion-off/blanc-d1/main/install.sh | sh
```

The script checks the download against the checksums published with the release. Run it again to update, or run `blanc-store-d1 update`, which runs the script for the prefix of the program you are running. `blanc-store-d1 update --release VERSION` installs a given version, and `--verbose` logs what the update does. It refuses a program that Homebrew or Nix manages, and it fetches the script from `BLANC_D1_INSTALL_URL` when that is set to an `https` address, or an `http` address on this machine. For the script itself, `--prefix DIR` installs somewhere else, `--release VERSION` installs a given version, and `sh install.sh --help` lists the rest. Make sure the directory is on your `PATH`. To build it from source instead, run `go install github.com/zion-off/blanc-d1/cmd/blanc-store-d1@latest`.

Then select the backend in blanc's configuration, with the address of the Worker and the token it was deployed with:

```toml
backend = "d1"

[store.d1]
url = "https://blanc-d1.example.workers.dev"
token = "..."
```

The options can also come from `BLANC_STORE_URL` and `BLANC_STORE_TOKEN`. The address must use `https`, because the token is sent with every request. The program logs to standard error, which blanc writes to its own log, and never logs the token or the data in a request.

## Layout

| Path | What is in it |
| --- | --- |
| `worker/` | The Cloudflare Worker, in TypeScript. |
| `cmd/blanc-store-d1`, `internal/` | The Go program that blanc starts. `jsonrpc` serves the protocol, `worker` calls the Worker, `feed` keeps the change feed connections and `backend` ties them together. |
| `scripts/conformance.sh` | Runs blanc's conformance suite against the program and a local Worker. |
| `infra/` | The Terraform that deploys the Worker and its D1 database. |
| `install.sh`, `scripts/test-install.sh` | The script that installs a release of the program, and its test. |
| `Makefile` | Builds the program and packages it as a release archive. |
| `.github/workflows/` | `ci` checks every pull request. `deploy` applies the D1 migrations, builds the Worker and applies the Terraform on a push to `main`. `release` publishes a GitHub release of the program when `VERSION` changes on `main`. `install` checks the install script. |

Inside `worker/src`, `http/` holds the routes and middleware, `services/` the application logic, `repositories/` the D1 access, `feed/` the change feed and `auth/` the credential check. Services depend on interfaces, and `container.ts` is the only place that wires them to D1.

## Development

You need Node 22.18 or newer and pnpm.

```sh
cd worker
pnpm install
pnpm test
pnpm typecheck
pnpm format:check
pnpm build          # writes dist/index.js, the file Terraform uploads
```

To run the Worker locally against a local D1, copy `.dev.vars.example` to `.dev.vars`, set `TOKEN` to a random string of at least 32 characters, create the tables with `pnpm exec wrangler d1 migrations apply DB --local`, and run `pnpm dev`. Then:

```sh
curl -H "Authorization: Bearer $TOKEN" http://localhost:8787/v1/health
```

The Go program has its own tests, and a script checks the whole chain with blanc's conformance suite. It starts a fresh local Worker for every case, so it needs the dependencies of `worker/` installed and the `blanc-store-check` tool from the blanc repository:

```sh
go test ./...
go install github.com/zion-off/blanc/cmd/blanc-store-check@latest
go build -o bin/blanc-store-d1 ./cmd/blanc-store-d1
./scripts/conformance.sh
```

## Releasing the program

The version of `blanc-store-d1` is the content of the `VERSION` file. To release one, change that file in a commit that reaches `main`. The `release` workflow stops when the tag `vX.Y.Z` already exists. Otherwise it runs the checks in `ci`, builds archives for Linux and macOS on `amd64` and `arm64`, and creates a GitHub release with the archives, a `checksums.txt` file and generated release notes. A version with a suffix, such as `0.2.0-rc.1`, is published as a pre-release. The release does not deploy the Worker, which `deploy` does on its own.

`make package VERSION=0.1.0 GOOS=darwin GOARCH=arm64` builds one archive in `dist/`, and `make test-install` runs the install script against archives it builds itself.
