# Architecture

|                         |                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `packages/core`         | The wallet, without a framework or Node.js APIs. Storage, keys, crypto and trust are interfaces        |
| `packages/test-parties` | The test issuer and verifier. Doesn't use the libraries of the wallet, so that a mistake in them shows |
| `packages/conformance`  | Runs `core` against EUDIPLO's Wallet QA and the EUDI playground                                        |
| `apps/api`              | Hono server for Node.js or Cloudflare: passkey login, SQLite, `core` over HTTP                         |
| `apps/web`              | React PWA                                                                                              |
| `apps/mobile`           | Expo app for Android                                                                                   |
| `packages/client`       | What the PWA and the app share: texts, dates, claims, the look of a card                               |
| `apps/extension`        | Chrome extension that connects websites to the wallet. Plain JavaScript, checked with TypeScript       |

## API for clients

A client sends a request to `POST /api/requests`, shows what comes back, and then calls `approve` or `decline`. A native
client uses the same API. For the Digital Credentials API, send the request to `POST /api/requests/dc-api` with the origin that
the operating system reports, and return the `response` that `approve` gives.

## Development

Node.js runs the TypeScript directly, so there is no build step for the server. Use only syntax that can be stripped, and
`.ts` in imports.

```bash
pnpm test
pnpm types:check
pnpm style:fix
pnpm --filter @wallet/api db:generate   # after a change to apps/api/src/schema.ts
```

The versions of the identity packages are pinned in `pnpm-workspace.yaml`. Most are below 1.0 and break in minor
releases, so update them together and run the tests.
