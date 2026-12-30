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
| `packages/monitoring`   | Removes personal data from the errors that the server and the clients report to Sentry                 |
| `apps/extension`        | Chrome extension that connects websites to the wallet. Plain JavaScript, checked with TypeScript       |

## API for clients

A client sends a request to `POST /api/requests`, shows what comes back, and then calls `approve` or `decline`. A native
client uses the same API. For the Digital Credentials API, send the request to `POST /api/requests/dc-api` with the origin that
the operating system reports, and return the `response` that `approve` gives.

Several clients can use a wallet at once. So the storage changes a credential with `updateCredential`, which notices when
someone else changed it in between, and a refresh token is reserved with `acquireLease` while it is used. Don't read a
credential, change it and save it.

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

## Updates of dependencies

Dependabot opens pull requests every Monday for the npm packages and the GitHub Actions, see `.github/dependabot.yml`. CI
checks them, but nothing is merged by itself, as **a merge to `main` deploys**. New versions wait five days, except for
security updates.

- The identity libraries come in one pull request, and so does Better Auth, as their packages have to match.
- React, React Native and new versions of Expo are left out, because the Expo SDK decides which versions work together.
  Update them with `npx expo install --fix` in `apps/mobile`.
