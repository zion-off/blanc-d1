# blanc-d1

A [blanc](https://github.com/zion-off/blanc) store backend that keeps lists in Cloudflare D1, so the same data shows up on every machine. When one running view changes something, the others update without polling.

> In development. The Worker currently has token authentication and a health endpoint. The store API, the change feed and the `blanc-store-d1` program that blanc starts are not built yet.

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

## Layout

| Path | What is in it |
| --- | --- |
| `worker/` | The Cloudflare Worker, in TypeScript. |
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

## Deployment

The `deploy` workflow uses the shared workflow in `zion-off/workflows`. The repository has to be registered in `zion-off/infra` first, which creates its deploy role and Cloudflare token. The app secrets `TF_VAR_token` and, during a rotation, `TF_VAR_token_next` are stored in AWS SSM under `/deploy/blanc-d1/`. The Worker is served on its `workers.dev` address, and preview URLs are off. The address is `https://blanc-d1.<account subdomain>.workers.dev`.
