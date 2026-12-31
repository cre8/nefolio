# Settings of a server

All settings are environment variables. For development they are in `apps/api/.env`, with [Docker](docker.md) in `.env` next to
`compose.yaml`, and on [Cloudflare](deploy.md) in the environment of the deployment, except for the secrets.

Users can change some of them for their own wallet, see [Settings of a wallet](protocols.md#settings-of-a-wallet).

## Always

| Setting                 | Default                 | What it does                                                                                                                                                        |
| ----------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SECRET`           | None, required          | Signs the sessions, with at least 32 random characters. A new one signs everyone out                                                                                |
| `WEB_URL`               | `http://localhost:5173` | The origin that the browser uses. Passkeys are bound to its host name, so it can't change later. Not used on Cloudflare                                             |
| `KEY_ENCRYPTION_SECRET` | None                    | [Encrypts](deploy.md#encrypt-the-keys) the keys, tokens and full protocol logs in the database. **Keep a copy: without it all keys are lost.** It can't be replaced |

## For tests

| Setting                     | Default                                   | What it does                                                                                                        |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `TRUST_LISTS`               | The test lists of the European Commission | Who is [trusted](protocols.md#trust): addresses with spaces between them, or `none`                                 |
| `REQUIRE_TRUSTED_VERIFIERS` | `false`                                   | Refuses verifiers that are not trusted, instead of leaving it to the user                                           |
| `CLIENT_ID`                 | `nefolio`                                 | What the wallet is called at issuers. Credentials from before it was kept with them can't be renewed after a change |
| `CATALOGS`                  | Some of the EUDI playground               | The [catalogs](protocols.md#catalogs) to pick from: addresses with spaces between them, or `none`                   |
| `ALLOW_LOCAL_PARTIES`       | `false`                                   | Allows `http` and internal addresses. **Never turn it on for a public server**                                      |

## What users can do

| Setting               | Default           | What it does                                                                                                       |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `ALLOW_SIGN_UP`       | `true`            | Whether people can [create a wallet](docker.md#close-the-sign-up). Those that exist work either way                |
| `ALLOW_OWN_SETTINGS`  | `true`            | Whether users can change the first four settings above, and [keep full logs](protocol-log.md#everything-as-it-was) |
| `ALLOW_MISTAKES`      | `true`            | Whether users can make [deliberate mistakes](testing.md#deliberate-mistakes). The signer needs the same            |
| `ANDROID_CERT_SHA256` | The published app | The certificate of the [Android app](android.md#use-it-with-your-own-server) that can use the wallet, or `none`    |
| `VAPID_PRIVATE_KEY`   | None              | Lets users turn on [notifications](docker.md#notifications) in the browser. Not on Cloudflare                      |

## Running it

| Setting                       | Default          | What it does                                                                                                                      |
| ----------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                        | `3000`           | Where the server listens                                                                                                          |
| `DATABASE_URL`                | `file:wallet.db` | The SQLite database                                                                                                               |
| `TRUSTED_PROXIES`             | `0`              | How many [proxies](docker.md#on-a-server) are in front of it that add who connected to `X-Forwarded-For`. `compose.yaml` sets `1` |
| `SIGNER_URL`                  | None             | A [signer](docker.md) of its own, which has the keys                                                                              |
| `SIGNER_TOKEN`                | None             | The secret that both share, with at least 32 characters. Required with `SIGNER_URL`                                               |
| `ABANDONED_WALLET_DAYS`       | Never            | [Deletes wallets](docker.md#abandoned-wallets) that nobody used for so many days, for good. At least 90                           |
| `ABANDONED_EMPTY_WALLET_DAYS` | Never            | The same for wallets that were never used for anything. At least 7, or 90 with a signer of its own                                |
| `SENTRY_DSN`                  | None             | Where errors are [reported to](monitoring.md)                                                                                     |
| `COMMIT`                      | None             | The version that the settings of the wallet show. The published images have it                                                    |

On Cloudflare only `SENTRY_DSN` and `COMMIT` of these are used.

## Only with Docker

`compose.yaml` runs the wallet and the signer, and each has its own `KEY_ENCRYPTION_SECRET`. So `.env` has these instead, and
`scripts/docker-env.sh` creates them:

| Setting                        | Default        | What it does                                                                       |
| ------------------------------ | -------------- | ---------------------------------------------------------------------------------- |
| `WALLET_KEY_ENCRYPTION_SECRET` | None, required | For the tokens for issuers, full protocol logs, and the key of the wallet provider |
| `SIGNER_KEY_ENCRYPTION_SECRET` | None, required | For the keys of the credentials                                                    |
| `WALLET_PORT`                  | `8480`         | The port on your computer. Change the one in `WEB_URL` too                         |
| `NEFOLIO_VERSION`              | `latest`       | The tag of the images, which is a short commit                                     |

`ALLOW_LOCAL_PARTIES` is not in `compose.yaml`. To use another setting that isn't, add it there.
