# Architecture

|                          |                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `packages/core`          | The wallet, without a framework or Node.js APIs. Storage, keys, crypto and trust are interfaces        |
| `packages/test-parties`  | The test issuer and verifier. Doesn't use the libraries of the wallet, so that a mistake in them shows |
| `packages/conformance`   | Runs `core` against EUDIPLO's Wallet QA and the EUDI playground                                        |
| `packages/browser-tests` | Uses the built web app in Chrome, against `test-parties`, see [Testing](testing.md)                    |
| `apps/api`               | Hono server for Node.js or Cloudflare: passkey login, SQLite, `core` over HTTP                         |
| `apps/web`               | React PWA                                                                                              |
| `apps/mobile`            | Expo app for Android                                                                                   |
| `apps/docs`              | The website of `docs/`, see [Documentation](#documentation)                                            |
| `packages/client`        | What the PWA and the app share: texts, dates, claims, the look of a card                               |
| `packages/monitoring`    | Removes personal data from the errors that the server and the clients report to Sentry                 |
| `apps/extension`         | Chrome extension that connects websites to the wallet. Plain JavaScript, checked with TypeScript       |

## API for clients

A client sends a request to `POST /api/requests`, shows what comes back, and then calls `approve` or `decline`. A native
client uses the same API. For the Digital Credentials API, send the request to `POST /api/requests/dc-api` with the origin that
the operating system reports, and return the `response` that `approve` gives.

Errors have a `message` for the user. With the status 429 there is a `Retry-After`, see [Limits](docker.md#limits).

The Android app and the extension are [released by hand](android.md#release-it), apart from the server, and people update them
late. So a change to the API has to keep working with the latest release of both.

Several clients can use a wallet at once. So the storage changes a credential with `updateCredential`, which notices when
someone else changed it in between, and a refresh token is reserved with `acquireLease` while it is used. Don't read a
credential, change it and save it.

## Protocol log

A `Wallet` can have a `log`, see [Protocol log](protocol-log.md). Each action of it then runs with its own `fetch` and
`crypto`, which remember what passes through them (`protocol-log.ts` in `packages/core`). So requests that run at once don't
mix, and what was encrypted can be shown.

It is redacted before it reaches the storage. `protocol-fields.ts` has the fields that are shown, and everything else is hidden.
**Only add a field there when no party can put a secret or data of the user into it.** A test in `apps/api` searches all that is
stored for the secrets and claims of real flows.

When the user wants to keep everything, there is a second log with what was exchanged as it was (`full-log.ts`), in the column `full`
and encrypted by the `KeyVault`. **It never takes the place of the redacted one**: that is always written too, and is what the API
returns unless it is asked for `full=true`. `full-log.ts` decodes what is in it only when it is read, and has no rules on what to
hide. So don't use it for anything that is passed on without the user asking for all of it.

A failed action has the id of its log in the error, as `log` in the response of the API. `GET /api/protocol-logs/:id` returns it,
and `GET /api/protocol-logs` lists the failures that have no entry in the history.

## Signing

The wallet never signs with a key itself. It asks a `Signer`, which decides on its own whether it does:

- **Presentations**: the signer checks the confirmation of the user, creates what is signed from the request that they
  confirmed, and compares the claims with those that they were shown. It never signs bytes for a presentation that it is given.
- **Encrypted responses**: the signer creates and encrypts the whole response, with all credentials at once and for the key in the
  request that the user confirmed (`respond`, `encrypted-response.ts`). Never let `present` return a presentation for such a
  request: with the signature of an mdoc, the wallet could share more of it. Next to the response the signer returns what is in it
  for the protocol log, without the signatures of the user's keys.
- **Receiving and renewing credentials**: happens without a confirmation, so it only signs the types of JWT that this needs. A
  new type has to be added in `packages/core/src/signer.ts`. Never add `kb+jwt`, as that is a presentation.
- **Deliberate mistakes** ([Testing](testing.md#deliberate-mistakes)): a presentation can have one from the list in `mistakes.ts`.
  It is part of what the user confirms, so the wallet can't add, change or remove it. The signer makes it by itself, after it compared
  the claims, and only when its own `ALLOW_MISTAKES` is on. A new one must not be of use for anyone: use random values, a
  `.invalid` address or a throwaway key, and never take a value from the wallet. Mistakes for an issuer are not made by the signer.
  It signs what is right, and `wrong-issuance.ts` has a throwaway key for the rest.

`createSigner` has these rules, and a `KeyStore` below it has the keys. To use a KMS or an HSM, replace only the `KeyStore`.

By default the signer runs in the API and shares its database, as on Cloudflare. Then the rules protect against mistakes in
the wallet, but not against someone who controls the server. With `SIGNER_URL` it is a service of its own
(`signer-app.ts`), with its own database for the keys, passkeys and confirmations, see [Docker](docker.md). `move-to-signer.ts`
moves the keys of a server from before to it. `UserSigner` in `signers.ts` is what both have in common, so change them together.

## Revoking a wallet

`attestation-status.ts` gives each attestation an entry on a status list, and revokes them. Keep both of its rules: an entry is added
in one statement with the check that the wallet isn't revoked, and a revocation marks the user before the entries. So no
attestation is valid afterwards, whatever happens at the same time or is interrupted. The `Wallet` itself refuses to receive and renew
(`isRevoked`), also from issuers that want no attestation.

## Deleting a wallet

`wallet-deletion.ts` deletes all that a user has, after a confirmation with the passkey (`deletion` of the `UserSigner`). It can be
interrupted at any point and done again, so keep its order: the signer first, as nobody could ask it to delete the keys once the
user is gone from the wallet, and then the user with all rows at once.

- **A new table with data of a user needs `userId()`**, so that SQLite deletes its rows with the user and refuses new ones. What
  can't have that goes to `deleteUserData`, and whoever adds it has to remove it again when the user is gone by then
  (`isDeleted`). A test looks for the user in all tables.
- **The status of attestations stays** without the user (`attestation_status`), so a revoked wallet is only deleted once all of
  its entries say so.
- **Other clients** can be in the middle of something. Whatever fails for them because of it is answered with 401.
- **Without the user** it is `deleteUnusedWallet`. `abandoned-wallets.ts` decides which wallets were abandoned, and marks one in
  the same step (`abandonedAt`), so that nobody can use it any more while it is deleted. `uses.ts` notes the last use. A signer of
  its own refuses it when it knows of a use in the last 90 days (`UNUSED_DAYS` in `signer-app.ts`), whatever the wallet says.
  Each day that a wallet is used it notes that in `updatedAt` of its user.

## Without a client

The Node.js server also works while no client is open (`background.ts`, started by `main.ts`), and `user-wallets.ts` opens a wallet
for it in the same way as for a request.

- What it does for a credential has to be safe when a client or another server does it at the same time. So reserve it first, as
  `renewIfNeeded` and `checkDeferredCredential` of the `Wallet` do.
- It should end within 50 seconds when the server stops. A task sends nothing new after 30 seconds, except for trust lists that
  are due, which can take longer when they are slow.
- Without the signer it does nothing, so that an outage doesn't count as an attempt. Pass `checkSigner` for that.
- `needsRenewal` in `packages/core` says what is renewed, for the clients and the server.
- What the user has to know gets an entry in the history with `unseen`. Saving one also notes a push message, which is sent later.
  Never put anything about the user, a credential or an issuer into that message.

## Development

Node.js runs the TypeScript directly, so there is no build step for the server. Use only syntax that can be stripped, and
`.ts` in imports.

```bash
pnpm test
pnpm test:browser                       # the web app in Chrome
pnpm types:check
pnpm style:fix
pnpm --filter @wallet/api db:generate   # after a change to apps/api/src/schema.ts
```

The versions of the identity packages are pinned in `pnpm-workspace.yaml`. Most are below 1.0 and break in minor
releases, so update them together and run the tests.

## Documentation

`apps/docs` renders `docs/` with Docusaurus. After a merge to `main`, `.github/workflows/docs.yml` publishes it as an image of its
own, `ghcr.io/cre8/nefolio-docs`, and <https://docs.nefolio.eudi-wallet.dev> takes it within about an hour. That runs on the
server of the wallet, with `apps/docs/nefolio-docs.container`. It has its own lockfile, so that its many packages don't get into
the wallet and its images:

```bash
pnpm --dir apps/docs install
pnpm --dir apps/docs dev
pnpm --dir apps/docs build   # fails for a broken link or anchor, as in CI
```

- The pages are also read on GitHub, so use plain Markdown, and links to the file such as `docker.md#limits`.
- Add a new page to `apps/docs/sidebars.ts`. `docs/README.md` is the start page.
- `docs/images` has pictures of the wallet. After a change to its look, take them again with `pnpm build` and
  `pnpm --filter @wallet/browser-tests screenshots`.
- A new setting of the server goes to `docs/settings.md` too.
- The page `/get` of the wallet links to some pages, so keep their names.

## Updates of dependencies

Dependabot opens pull requests every Monday for the npm packages and the GitHub Actions, see `.github/dependabot.yml`. CI
checks them, but nothing is merged by itself. New versions wait five days, except for security updates.

- The identity libraries come in one pull request, and so does Better Auth, as their packages have to match.
- React, React Native and new versions of Expo are left out, because the Expo SDK decides which versions work together.
  Update them with `npx expo install --fix` in `apps/mobile`.
