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

Every store method is a `POST` to `/v1/<method>`. The body is the method's parameters as JSON, as version 2 of the [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) defines them, and the response is the method's result, or `null` when it has none. The methods are `lists.create`, `lists.get`, `lists.find_by_name`, `lists.all`, `lists.summaries`, `lists.update`, `lists.delete`, `lists.sweep`, `items.get`, `items.by_lists`, `items.create`, `items.update`, `items.delete`, `statuses.create`, `statuses.get`, `statuses.all`, `statuses.delete`, `statuses.seed`, `retention.get` and `retention.set`. `statuses.seed` inserts the built-in statuses that are missing, answers every status as stored, and can be repeated safely. `lists.update` and each entry of `items.update` carry `expected_updated_at`, the `updated_at` the caller read, and change the record only if it still has that value; otherwise the answer is `conflict`, or `not_found` when the record is gone.

`items.by_lists` reads any number of lists in one query. `items.create`, `items.update` and `items.delete` take a batch and apply all of it or none of it. The Worker picks the rank of every item it places with a port of blanc's rank algorithm (`worker/src/domain/rank`). A write that places items once reads only the items around that place, and an `items.update` of several entries reads its lists whole. It works out the ranks, and writes in one D1 batch that stops if those lists changed in between; it then waits a short random time, reads them again and retries. Busy lists never make a write fail with `conflict`, which means only a stale `expected_updated_at`. An edit that places nothing is one D1 batch. Ids of deleted lists and items are never given out again. The protocol sets no size limit; a request too large for one D1 value (2,000,000 bytes) or for Cloudflare, or a read whose answer is larger than `blanc-store-d1` reads (64 MiB), is answered with `invalid` naming the limit.

A list also carries `auto_archive` and `auto_delete`, which are `true` unless a create or an update sends `false`, and two instants the Worker keeps itself and ignores in requests. `archived_at` is the `updated_at` of the update that archived the list, and `null` while the list is not archived. `activity_at` starts at `created_at` and rises, never falls, to the `updated_at` of every list update and of every item created or changed in the list (both lists of a move), and to the database's clock when an item in the list is deleted. A rise in `activity_at` alone sends no change.

`lists.sweep` takes `now`, `by` and two optional cut-offs, and in one D1 batch deletes every archived list with `auto_delete` whose `archived_at` is before `delete_archived_before`, with its items, and archives every unarchived list with `auto_archive` whose `activity_at` is before `archive_idle_before`, setting `archived_at` and `updated_at` to `now` and `updated_by` to `by`. A missing cut-off turns its rule off. It answers the lists it archived, each as it was (`before`) and as stored (`after`), and the lists it deleted, as they were, all read in that batch and ordered by id. Each archive and delete is an ordinary change. The Worker knows nothing about retention and runs no timer: blanc decides the cut-offs.

`retention.get` answers `archive_after_days` and `delete_after_days`, each `null` until set. `retention.set` replaces each of the two it is sent (a missing or `null` field keeps its value), refuses a negative or fractional number with `invalid`, and answers the stored values. The Worker stores these numbers for blanc and never acts on them, and setting them sends no change.

`GET /v1/health` reports whether the database answers a query.

A failure has the body `{ "error": { "kind": "...", "message": "..." } }`. When an entry of a batch failed, the error also has `index`, its position in the batch, and, except for `items.create`, `id`, the item it names. The Worker checks the whole request before it applies any entry, so a malformed entry is named even when an earlier one would fail.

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

`GET /v1/changes` with `Upgrade: websocket` and the bearer token opens a feed. The client sends its scope as a JSON text message, `{"all_lists": false, "list_ids": [1, 2]}`, whenever it changes (at most 100 list ids). Changes to lists and statuses always arrive, and changes to items arrive only for the lists in the scope, or for every list when `all_lists` is true. Until it sends its first scope, a new connection hears the changes to every list, and a connection that resumes with `?after=SEQ` hears nothing. The Worker confirms each scope it applies with `{"seq": 14, "watched": true}`: the scope decides every change after that `seq`. A scope the Worker cannot read closes the connection.

The Worker sends one text message per change, `{"seq": 12, "change": {...}}`, where `change` is the store protocol's change: `entity`, `op`, `list_id`, `ref`, the record as stored for a create or an update, and `previous_list_id` for an item moved to another list. A new connection first gets `{"seq": 11}`, the position it starts from, and hears the changes committed after it. A connection that watches some lists also gets `{"seq": N}` when the last changes it skipped were outside its scope, so after a drop it resumes from there.

Triggers record every change, with the record, in the `changes` table in the same transaction as the write. After the response is sent, the write tells one Durable Object the `seq` it reached, and the Durable Object relays the new changes to the connected clients. With nobody connected it reads nothing. Changes stay in the table for a day, at most the newest 2,000, so a client that reconnects with `?after=SEQ` (the last `seq` it heard) and sends its scope gets what it missed. When the table no longer reaches back that far, the client gets `{"seq": 30, "resync": true}` instead and reloads. `blanc-store-d1` reconnects at once after a connection that held, then with a growing delay, and sends blanc a `resync` only when the Worker asks for one or the connection never learned its position. A change can arrive twice when the Durable Object restarts while delivering.

Whenever the D1 database is recreated or restored with D1 Time Travel, or its `changes` table dropped, give the change feed Durable Object empty storage too: add a migration step that deletes its class and creates it under a new name, in `worker/wrangler.jsonc` and in the Worker's `migrations` in `infra/main.tf`, and give the binding a new name too, everywhere it appears, because Cloudflare rejects the upload when the binding keeps its name while its class is deleted. Otherwise connected clients hear nothing until the Durable Object's hourly check asks them to reload. If the new numbering passes the last `seq` they heard before that check, they are never asked to reload and never hear the changes numbered up to it. A client that reconnects with a `seq` below the new table's head misses those changes too.

## Using it with blanc

`blanc-store-d1` is a Go program that blanc starts. It translates blanc's [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md), version 2, on standard input and output into HTTPS calls to the Worker. It answers `initialize` without waiting for the Worker and seeds the built-in statuses blanc sends in the background. Reads of lists and items go ahead at once; writes, status reads and subscriptions to the change feed wait for the seed. Install the latest release, for Linux or macOS on amd64 or arm64, under `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/zion-off/blanc-d1/main/install.sh | sh
```

When the `gh` CLI is signed in to github.com, or has a token in `GH_TOKEN` or `GITHUB_TOKEN`, the script reads and downloads the release with it. Otherwise, or when `gh` fails, it downloads from `github.com` without authentication, which does not count against the hourly limit of the GitHub API. The script checks the download against the checksums published with the release. Run it again to update, or run `blanc-store-d1 update`, which runs the script for the prefix of the program you are running. `blanc-store-d1 update --release VERSION` installs a given version, and `--verbose` logs what the update does. It refuses a program that Homebrew or Nix manages, and it fetches the script from `BLANC_D1_INSTALL_URL` when that is set to an `https` address, or an `http` address on this machine. For the script itself, `--prefix DIR` installs somewhere else, `--release VERSION` installs a given version, and `sh install.sh --help` lists the rest. Make sure the directory is on your `PATH`. To build it from source instead, run `go install github.com/zion-off/blanc-d1/cmd/blanc-store-d1@latest`.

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
| `worker/` | The Cloudflare Worker, in TypeScript, and the D1 migrations in `worker/migrations`. |
| `cmd/blanc-store-d1`, `internal/` | The Go program that blanc starts. `jsonrpc` serves the protocol, `worker` calls the Worker, `feed` keeps the change feed connections and `backend` ties them together. |
| `tools/foldtable` | Generates the Worker's case-folding table from Go's Unicode tables. |
| `scripts/conformance.sh` | Runs blanc's conformance suite against the program and a local Worker. |
| `infra/` | The Terraform that deploys the Worker and its D1 database. |
| `install.sh`, `scripts/test-install.sh` | The script that installs a release of the program, and its test. |
| `Makefile` | Builds the program and packages it as a release archive, copies blanc's rank test vectors and writes the case-folding table. |
| `.github/workflows/` | `ci` checks every pull request. `deploy` applies the D1 migrations, builds the Worker and applies the Terraform on a push to `main`. `release` publishes a GitHub release of the program when `VERSION` changes on `main`. `install` checks the install script. |

Inside `worker/src`, `http/` holds the routes and middleware, `domain/` the records, the rank algorithm and the planning of batch writes, `services/` the application logic, `repositories/` the D1 access, `feed/` the change feed and `auth/` the credential check. Services depend on interfaces, and `container.ts` is the only place that wires them to D1.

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

Two files come from elsewhere. `worker/test/fixtures/rank-vectors.json` holds blanc's rank test vectors, which the tests replay against the port; `make vectors BLANC=path/to/blanc` copies them again and records the blanc commit in `rank-vectors.commit`. `worker/src/domain/foldTable.ts` is the case folding of blanc's `domain.FoldCase`, generated from Go's Unicode tables; `make fold-table` writes it again, and `go test ./...` fails while it is out of date.

The Go program has its own tests, and a script checks the whole chain with blanc's conformance suite. It starts a fresh local Worker for every case, so it needs the dependencies of `worker/` installed and the `blanc-store-check` tool from the blanc repository:

```sh
go test ./...
go install github.com/zion-off/blanc/cmd/blanc-store-check@v0.10.0
go build -o bin/blanc-store-d1 ./cmd/blanc-store-d1
./scripts/conformance.sh
```

## Releasing the program

The version of `blanc-store-d1` is the content of the `VERSION` file. To release one, change that file in a commit that reaches `main`. The `release` workflow stops when the tag `vX.Y.Z` already exists. Otherwise it runs the checks in `ci`, builds archives for Linux and macOS on `amd64` and `arm64`, and creates a GitHub release with the archives, a `checksums.txt` file and generated release notes. A version with a suffix, such as `0.2.0-rc.1`, is published as a pre-release. The release does not deploy the Worker, which `deploy` does on its own.

`make package VERSION=0.1.0 GOOS=darwin GOARCH=arm64` builds one archive in `dist/`, and `make test-install` runs the install script against archives it builds itself.
