# blanc-d1

A [blanc](https://github.com/zion-off/blanc) store backend that keeps lists in Cloudflare D1, so the same data shows up on every machine. When one running view changes something, the others update without polling.

> In development. The Worker authenticates requests, serves the store methods for lists, items and statuses, and has a health endpoint. The `blanc-store-d1` program that blanc starts is built and passes blanc's conformance suite for lists, items, statuses and search. The change feed is not built yet, so a running view does not update when another machine changes the data.

## How it will work

```
blanc (CLI or TUI) → blanc-store-d1 → HTTPS → Worker → D1
                           └──── WebSocket (TUI only) ←── Durable Object
```

- `blanc-store-d1` is an external store: blanc starts it and talks to it over the [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) on standard input and output.
- The Worker is the only thing that reaches D1. Every read and write goes through it, so each change is recorded in the same transaction and can be announced to the other machines.
- A Durable Object holds the WebSocket of each running TUI and forwards only the changes for the lists it shows.

## Authentication

Every request carries `Authorization: Bearer <token>`. The Worker compares it in constant time against `TOKEN`, and also against `TOKEN_NEXT` while a token is being rotated. A missing or wrong token gets a `401` with no further detail, and the rejection is logged without the token. Both secrets must be at least 32 characters.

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
| `internal` | 500 |

The tables are created on the first request, and an isolate that has applied the schema does not check it again.

## Using it with blanc

`blanc-store-d1` is a Go program that blanc starts. It translates blanc's [store protocol](https://github.com/zion-off/blanc/blob/main/docs/store-protocol.md) on standard input and output into HTTPS calls to the Worker. Build it and put it on `PATH`:

```sh
go install github.com/zion-off/blanc-d1/cmd/blanc-store-d1@latest
```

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
| `cmd/blanc-store-d1`, `internal/` | The Go program that blanc starts. |
| `scripts/conformance.sh` | Runs blanc's conformance suite against the program and a local Worker. |
| `infra/` | The Terraform that deploys the Worker and its D1 database. |
| `.github/workflows/` | `ci` checks every pull request. `deploy` builds the Worker and applies the Terraform on a push to `main`. |

Inside `worker/src`, `http/` holds the routes and middleware, `services/` the application logic, `repositories/` the D1 access and `auth/` the credential check. Services depend on interfaces, and `container.ts` is the only place that wires them to D1.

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

To run the Worker locally against a local D1, copy `.dev.vars.example` to `.dev.vars`, set `TOKEN` to a random string of at least 32 characters, and run `pnpm dev`. Then:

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
