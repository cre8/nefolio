# Monitoring

- [How much it is used](#how-much-it-is-used): a command on the server
- [Errors](#errors): in Sentry, once you turn it on

## How much it is used

This prints how many wallets and credentials there are:

```bash
docker compose exec wallet node apps/api/src/stats-main.ts
```

Without Docker, it is `pnpm --filter @wallet/api stats`. It only reads the database, so the server can go on running, and it sends
nothing to anyone. It has totals only, without users, issuers or verifiers. It doesn't work with D1 on Cloudflare.

- **Empty** wallets never had a credential or any activity.
- **Used** is any request of a client that is signed in. The server notes it about once a day, so there is no number for a
  single day. A new wallet counts as used.
- **Waiting for the issuer** are credentials that the issuer is still preparing.
- **Renewals given up** are those that failed too often or that the issuer refused, see
  [Without a client](protocols.md#without-a-client). The user was told.

Wallets that were deleted are not counted, so the numbers can go down.

## Errors

The server, the web app and the Android app can report errors to [Sentry](https://sentry.io). It is off until `SENTRY_DSN` is
set, so your own deployment never reports to anyone else. The browser extension doesn't report anything.

### Turn it on

1. Create a project in Sentry. Choose the **EU** as the data region when you create the organization, as it can't be changed
   later. One project is enough: the tag `part` is `api`, `web` or `android`.
2. In the project, turn on **Settings → Security & Privacy → Prevent Storing of IP Addresses**. A server always sees the address
   that a report comes from.
3. On GitHub, under **Settings → Secrets and variables → Actions**, add these **variables**:

   | Variable         |                                                     |
   | ---------------- | --------------------------------------------------- |
   | `SENTRY_DSN`     | From the project, under **Client Keys**. Not secret |
   | `SENTRY_ORG`     | The short name of the organization                  |
   | `SENTRY_PROJECT` | The short name of the project                       |

4. Add the **secret** `SENTRY_AUTH_TOKEN`, an organization token. With it, the workflow of the app uploads the source maps, so that
   Sentry shows the lines of the code. Without it errors are still reported, but are hard to read.

The next build of the app uses them. For the server, set `SENTRY_DSN` when you start it, or in `.env` for
[Docker](docker.md). It passes it on to the web app, so the published images have none and never report to anyone else. The
images are built without source maps. On Cloudflare the server doesn't serve the web app, so there `SENTRY_DSN` is also needed
for the build.

### What is reported

- **Server**: errors that a client sees as `server_error`, and what fails unexpectedly in what it does without a client, such as
  the clean-up. Not when an issuer or verifier does something wrong, as that is
  what this wallet is there to show.
- **Web app and Android app**: crashes and mistakes in the code. Not when there is no connection, or when the user cancels.
- **Android app**: also crashes of the native part, before JavaScript starts and on the screen of the Digital Credentials API.

When the user chose [another server](android.md#use-it-with-your-own-server) than the one that the app was built for, the app
stops reporting as soon as JavaScript starts. Only a crash of the native part before that is still reported.

Each report has the error, where in the code it happened, the version, the kind of device, and the addresses of the last
requests without what is behind the `?`. The clients also count how often they are opened, to tell how many of them crash.

One of ten requests and page loads is also sent as a trace: how long it and its queries and requests took. Change
`tracesSampleRate` in `packages/monitoring` for more or fewer.

There are no recordings, screenshots or logs. The user, cookies, headers, bodies and local variables are left out, and
tokens, links and values of a failed query are cut from the text of the error. This is in `packages/monitoring`, and in
`apps/mobile/sentry-plugin.ts` for native crashes. It can't recognize every name in the text of an error, so never put a claim
into the message of one.
