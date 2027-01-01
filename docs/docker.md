# Run it with Docker

Two containers, each with its own database:

- **wallet**: the web app and the API. It has the credentials and the login.
- **signer**: the private keys of the credentials, and the passkeys that confirm. It has no port on the host and no access to
  the internet, and it only signs a presentation that a user confirmed with their passkey.

It is still **for testing only**: the keys are in software, and nobody audited it.

## Start it

CI publishes both images for `main`, so this only needs two files and not the repository:

```bash
mkdir -p nefolio/scripts && cd nefolio
curl -fsSO https://raw.githubusercontent.com/cre8/nefolio/main/compose.yaml
curl -fsS https://raw.githubusercontent.com/cre8/nefolio/main/scripts/docker-env.sh -o scripts/docker-env.sh
sh scripts/docker-env.sh
docker compose up -d
```

To build the images from your own code, run `docker compose up -d --build` in a clone of the repository instead.

Open <http://localhost:8480>, or choose **Use another server** on the start page of another wallet in the browser and enter the
address. The Android app only takes a server with HTTPS, see [On a server](#on-a-server).

The script writes new secrets to `.env`. **Keep a copy of that file in a safe place**: without
the two `KEY_ENCRYPTION_SECRET` all keys are lost, and they can't be replaced. That of the wallet also encrypts the tokens
for issuers and the [full protocol logs](protocol-log.md#everything-as-it-was).

To use another port, set `WALLET_PORT` in `.env` and change the port in `WEB_URL` too. The other settings are described in
`apps/api/.env.example`. To use one that is not in `compose.yaml`, add it there.

## On a server

Passkeys need HTTPS. Point a domain to the server, create the settings with it, and also start the proxy, which gets a
certificate from Let's Encrypt:

```bash
sh scripts/docker-env.sh https://wallet.example
docker compose --profile https up -d
```

If you have a proxy already, leave out `--profile https` and forward to `127.0.0.1:8480`. Passkeys are bound to the domain, so
it can't be changed later on.

Your proxy has to add the address of the client to `X-Forwarded-For`, as the wallet limits how many requests a client can send.
Caddy and Traefik do, and nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. If there is another proxy
in front of it, such as a CDN, set `TRUSTED_PROXIES` in `.env` to how many there are in all. The number has to be right: when
it is too high, clients can choose their address, and when it is too low, all of them share one. They also share one when
Docker hides who connects, as it can with IPv6 or when it runs without root.

The proxy next to the wallet also has to trust the one in front of it. Otherwise it replaces the header, and the wallet only sees
the address of the CDN. For Caddy that is `trusted_proxies`, which needs a Caddyfile in place of the command in `compose.yaml`,
and for Traefik `forwardedHeaders.trustedIPs`.

## Close the sign-up

By default everyone who can open the app can create a wallet. When it is only for you or a few people, create the wallets first,
and then set this in `.env` and run `docker compose up -d`:

```bash
ALLOW_SIGN_UP=false
```

The wallets that exist still work, and can add passkeys. Someone who deletes theirs can't create another one, and neither can
someone who lost all passkeys. Until you close it, others can create a wallet too, so do it soon on a public server.

## Health and restarts

- `/api/health` is for monitoring. It answers with 503 when the database or the signer can't be used, and the log says why. The
  result is kept for five seconds. It also writes to the database of the wallet, so it notices a full disk there.
- `/api/health/live` leaves out the signer and only reads, and the health check of the wallet container uses it. A restart of the wallet
  doesn't bring the signer back, but would interrupt what users do. Without the signer they can still see their credentials.
- Docker only shows that a container is unhealthy, and doesn't restart it. Podman can, with `--health-on-failure`. Both
  start one again that exits.
- When it is stopped, the wallet first finishes what it started, for up to 50 seconds, as a code of an issuer can only be used
  once. That includes what it does [without a client](protocols.md#without-a-client). Usually that takes no time. `stop_grace_period` in `compose.yaml` allows for it. Without Compose, set
  `docker stop --time 60` or `podman stop --time 60`.

## Limits

They are in memory, so a restart resets them. A client that reaches one gets the status 429 and `Retry-After`.

| For each              | At once | Then per minute | What                                                                                                                                                                              |
| --------------------- | ------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User                  | 1000    | 600             | All requests of a wallet                                                                                                                                                          |
| User                  | 60      | 60              | Receiving and approving requests, changing the settings, turning on notifications, checking the trust lists again, checking a status by hand, and revoking or deleting the wallet |
| User                  | 200     | 200             | The images of the credentials                                                                                                                                                     |
| User                  | 10      | 20              | Showing or exporting a protocol log [with everything](protocol-log.md#everything-as-it-was)                                                                                       |
| User                  | 300     | 120             | Renewing credentials, asking whether they were revoked, showing the trust lists, and with own trust lists or catalogs each catalog, image and issuer that is loaded               |
| Address (IPv6: a /64) | 300     | 120             | The status lists of the wallet provider, for issuers                                                                                                                              |
| Address (IPv6: a /64) | 60      | 1               | Starting to create a wallet                                                                                                                                                       |

Signing in has the limits of Better Auth. A request can have up to 1 MB. What the wallet loads from others is limited too: 2 MB
for metadata, catalogs and web pages, 5 MB for an image or 512 KB when the issuer gave a hash for it, 10 MB for a trust list, and at most that for anything else. For
what users choose themselves it is 512 KB and 100 certificates for a trust list, and 256 KB for a catalog. With own trust
lists, the server checks one party at a time for each user.

Users can change the trust lists, the client ID and the catalogs for their own wallet, and let it keep
[full protocol logs](protocol-log.md#everything-as-it-was). `ALLOW_OWN_SETTINGS=false` turns all of that off, see
[Settings of a wallet](protocols.md#settings-of-a-wallet).

They can also let the wallet do something wrong in a request, to [test an issuer or a verifier](testing.md#deliberate-mistakes).
`ALLOW_MISTAKES=false` turns that off. The wallet and the signer both need it, as `compose.yaml` does it: the signer decides for
itself what it signs.

## Notifications

Browsers can show a message when [a credential arrives later](protocols.md#what-the-user-is-told). For that the server needs a key
that shows their push services who sends (VAPID). Without it the settings don't offer it. Create one, and add it to `.env` as
`VAPID_PRIVATE_KEY`:

```bash
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | sed '1d;$d' | tr -d '\n'
```

Keep it, as with another one all users have to turn notifications on again. The server has to reach the push services of the
browsers, such as those of Google, Mozilla and Apple. They learn the address of your wallet and when a browser gets a message,
but can't read it. The address that a browser gives to the server is stored like a token for an issuer, so encrypted.

## Update and back up

In this order, as the new version changes the databases when it starts, and there is no way back then:

1. Stop both containers with `docker compose stop`, and back up the volumes `nefolio_wallet-data` and `nefolio_signer-data`. They
   belong together. Keep `.env` somewhere else than the backups.
2. Download `compose.yaml` [again](#start-it), as it can have new settings.
3. Check the settings in `.env`. New are `ALLOW_SIGN_UP=false`, to [accept no new wallets](#close-the-sign-up), `TRUSTED_PROXIES`, without which all users share the [limits](#limits) of the proxy, and
   `ALLOW_MISTAKES=false`, if you don't want the [deliberate mistakes](testing.md#deliberate-mistakes).
4. Get the new images, and start both together:

   ```bash
   docker compose pull
   docker compose up -d
   ```

Without Compose, such as with Podman, change the settings of both containers yourself before the update. The wallet also needs 60
seconds to stop: `StopTimeout=60` in a Quadlet, or `--stop-timeout 60` for `podman run`. The time given to `podman stop` doesn't
count when `AutoUpdate` restarts it.

A merge to `main` publishes new images once the tests passed. With this `compose.yaml` your server only takes them when you run
these commands. <https://nefolio.eudi-wallet.dev> runs them with Podman and `AutoUpdate=registry` instead, so there each merge
is live within about an hour, with only the nightly backup before it. What an update needs has to be done there before the merge.

The wallet and the signer have to be of the same version, as `docker compose pull` gets them. While only one of them is updated,
sharing can fail. A signer from before the deliberate mistakes makes none, and the wallet then says so.

After the update that brought renewals [without a client](protocols.md#without-a-client), all wallets count as just used. So the
server also renews the credentials of those that nobody opens, for up to 30 days.

For another version, set `NEFOLIO_VERSION` in `.env` to the commit, such as `1a2b3c4`, as the settings of the wallet show it.
Don't go back to a version from before a change to the database, as it is only ever migrated forward, or to one from before the
tokens were encrypted, as it can't read them.

With your own code, it is `git pull` and `COMMIT=$(git rev-parse HEAD) docker compose up -d --build`.

A program that copies a database while the server runs blocks it. The server waits for up to five seconds, and what it wanted to
save fails after that. `docker compose down -v` **deletes both volumes**, and with them all wallets.

## Deleting a wallet

Users delete their wallet in the settings, and confirm it with their passkey. That deletes everything that the server has of
them: credentials, keys, requests, the activity and its logs, settings, trust lists of their own, sessions and passkeys.

The signer checks the confirmation itself, and deletes its part first. When that works but the wallet then fails, the user can
still sign in and delete it once more. While the signer is down, nothing is deleted. When it stops in the middle, the
credentials can be gone already, and the user has to delete the wallet once more for the rest.

This stays:

- **Backups.** They are not changed, so a wallet is in them until you delete them. When you restore one, the wallet is back.
  Restore the wallet and the signer from the same time. A wallet that was [revoked](protocols.md#revoking-a-wallet) since the backup is
  no longer revoked, so its user has to do it again. Attestations from after the backup are unknown then: they can't be revoked, and
  another wallet can, though rarely, get the same entry on the status list.
- **The database files.** SQLite marks the space as free and uses it again later. Until then a copy of the file can still have
  what was deleted. To clean it, stop both containers and write the files anew. On Cloudflare, Time Travel of D1 has the old
  state for a while.

  ```bash
  docker compose stop
  docker compose run --rm --no-deps wallet node -e "new (require('node:sqlite').DatabaseSync)('/data/wallet.db').exec('VACUUM')"
  docker compose run --rm --no-deps signer node -e "new (require('node:sqlite').DatabaseSync)('/data/signer.db').exec('VACUUM')"
  docker compose up -d
  ```

- **The log of the server**, which can have the texts of errors, but not the values of a failed query. And the log of your
  proxy, which can have addresses.
- **Reports in [Sentry](monitoring.md)**, if you use it. They have no user in them, so they can't be found by one.
- **What issuers and verifiers know.** They are [not told](protocols.md#notifications), except for an issuer that is just
  renewing a credential.
- **The status of its attestations**, without the user, until they expire after a year. So nobody else gets the same entry, and those of
  a [revoked wallet](protocols.md#revoking-a-wallet) stay revoked. Deleting a wallet doesn't revoke it, also not when it was
  [abandoned](#abandoned-wallets): issuers go on seeing it as valid. On Cloudflare they are never removed.
- **The passkey** in the password manager of the user. The wallet reports that it is unknown, and some remove it then.

An operator has no command for a single wallet.

### Abandoned wallets

By default wallets are kept forever. These settings delete those that nobody uses any more, **for good and without asking**, once
an hour:

- `ABANDONED_WALLET_DAYS`: after how many days without a use, at least 90.
- `ABANDONED_EMPTY_WALLET_DAYS`: the same for wallets that never had a credential or any activity, at least 7. With a signer of its
  own, as in `compose.yaml`, at least 90 too.

A use is any request of a client that is signed in, also only looking at credentials. What the server does by itself is none. Wallets
from before the update that brought this count from that update. Nobody is warned, as the wallet has no address of its users.
The log says at the start which settings are on, and how many wallets were deleted.

A wallet that is used at the same moment is either kept, or can't be used from then on. When a deletion is interrupted, or the
signer is down, the next run goes on with it, unless you turned this off or set a longer time by then.

The signer doesn't rely on the wallet server for this. It refuses to delete a wallet that it was asked to do anything for in the
last 90 days. [Renewals](protocols.md#without-a-client) count for it, and they go on for 30 days without the user. So with 90 days it can
take 120 until such a wallet is deleted.

Expired sessions, sign-ins that were not finished, old requests and [protocol logs](protocol-log.md) are always deleted, also once an
hour. On Cloudflare that only happens when someone uses a wallet.

## What the separation protects

Someone who takes over the wallet container, or gets its database, has neither the keys nor a way to share a credential
without the user. They can still:

- read the claims of all credentials
- read the tokens for renewing them, but only in the container, as they are [encrypted](deploy.md#encrypt-the-keys) in the
  database
- receive, renew and delete credentials, which the signer doesn't ask the user about
- show a user one request and let them confirm another, as the passkey prompt doesn't say what it is for. That can also be the
  [deletion of their wallet](#deleting-a-wallet)
- delete a wallet in the signer that it has not seen for 90 days
- share more of an mdoc than was shown once the user confirmed, but only when the response is
  [not encrypted](#encrypted-responses)
- attest anything as the wallet provider, as that key is in the wallet container
- [revoke a wallet](protocols.md#revoking-a-wallet) without its user, or hide that it was revoked. The wallet container has the status
  lists and checks that confirmation itself, as it could sign any list anyway
- enroll their own passkey for a wallet that is created from then on

Both containers are on one host, so whoever controls that has everything. To protect against that too, run the signer on another
host. Then set `SIGNER_URL`, and only connect them over a private network or HTTPS, as `SIGNER_TOKEN` is sent with each call.

### Encrypted responses

The signature of an mdoc doesn't cover which of its data is shared. So whoever has the signature can add more from the mdoc, and
the wallet container has all of it.

When the verifier asks for an encrypted response (`direct_post.jwt`, `dc_api.jwt` and `org-iso-mdoc`), the signer therefore
creates the whole response. It checks that it has all credentials that the user selected, with exactly the claims in the request
that they confirmed, and encrypts it to the key in that request. The wallet container only gets the encrypted response, and for
the [protocol log](protocol-log.md) what is in it without the signatures of the user's keys.

This doesn't change that:

- With `direct_post` and `dc_api` the response is not encrypted. The wallet container then gets the signature, and could add to an
  mdoc. An SD-JWT VC is safe from that, as the signature with its key covers what is disclosed. One without a key never has
  such a signature.
- The wallet container has the credentials with all claims, and can pass them on. They then come without a proof of the key, but
  the signature of the issuer still shows that they are genuine.
- It can show a user another request than the one they confirm, as above. That can also be one with more claims, or with a key of
  someone else. A verifier doesn't accept an mdoc for a request with another key or without encryption, as the
  signature covers the key.

## Wallets from before

Wallets that were created without `SIGNER_URL` have their keys in the database of the wallet, and the server refuses to start
with `SIGNER_URL` then. A command moves the keys to the signer, with the users and passkeys that it needs to check their
confirmations. Credentials, tokens and the key of the wallet provider stay in the wallet. It works with the SQLite file of a
Node.js server, but not with D1 on Cloudflare.

1. **Stop the old server.** Nothing may use the database until the last step.
2. **Keep a copy of its database**, by default `apps/api/wallet.db`, and of its settings. This is your backup. If there is a
   `wallet.db-journal` or `wallet.db-wal` next to it, the server didn't stop properly: start it and stop it once more first.
3. Create the settings as [above](#start-it), but don't start it yet. Then change these in `.env`:
   - `WEB_URL` needs the same host name as before, as passkeys are bound to it.
   - `WALLET_KEY_ENCRYPTION_SECRET` has to be the old `KEY_ENCRYPTION_SECRET`. If there was none, keep the new one.
   - `AUTH_SECRET` can be the old one, so that nobody has to sign in again.
   - `SIGNER_KEY_ENCRYPTION_SECRET` stays new, as the wallet must not know it.
4. Copy the database to the volume of the wallet. This **replaces** a database that is there. Skip it when the old server already
   used this volume, and back the volume up instead.

   ```bash
   docker run --rm --user root --entrypoint sh -v nefolio_wallet-data:/data -v "$PWD:/old:ro" \
     ghcr.io/cre8/nefolio-wallet:latest -c 'cp /old/wallet.db /data/wallet.db && chown node:node /data/wallet.db'
   ```

   Compose later warns that it didn't create this volume, which is fine.

5. See what would be moved. This changes nothing:

   ```bash
   docker compose stop wallet signer
   docker compose run --rm move-to-signer
   ```

6. Move it, and start both:

   ```bash
   docker compose run --rm move-to-signer --move
   docker compose up -d
   ```

7. Share and renew a credential. Once that works, delete the old database and all other backups from before, or keep them as safe
   as the keys: **they still have all keys**, in the clear if there was no secret.

When it is interrupted or fails, run it again until it says `Done`. The wallet only deletes its keys after the signer has all of
them and each could be decrypted there. With a wrong secret, or when the signer has something else in place of a key, it changes
nothing.

- It refuses when it sees that the wallet or the signer is running, or that one of them is writing. It can't see a server that it
  doesn't reach, so check that yourself.
- It writes the database file of the wallet anew, as SQLite otherwise keeps what was deleted in it. The disk, its snapshots and your
  backups can still have the old data.
- A passkey that was added to the old server after its user was moved is left out, and the command says so. Only a passkey that
  the signer knows can add another one to it.
- The other way around, a passkey that was removed from the old server after its user was moved stays in the signer, and can
  still confirm there. So don't go back to the old server once the signer has the users.

**With Podman**, `podman compose` runs the same commands. Without Compose, stop both containers, use `podman` in step 4, and then
run this with the names of your volumes, and with `--move` at the end when it looks right. It can't see there whether the others
still run:

```bash
podman run --rm --env-file .env -v nefolio_wallet-data:/data -v nefolio_signer-data:/signer-data \
  -e SIGNER_DATABASE_URL=file:/signer-data/signer.db \
  ghcr.io/cre8/nefolio-wallet:latest node apps/api/src/move-to-signer-main.ts
```

**In the repository**, the command is `pnpm --filter @wallet/api move-to-signer`. Set `DATABASE_URL`, `SIGNER_DATABASE_URL`,
`SIGNER_KEY_ENCRYPTION_SECRET` and, if the keys are encrypted, `WALLET_KEY_ENCRYPTION_SECRET`. It doesn't read `.env`. It looks for
running servers at `WALLET_URL` and `SIGNER_URL`, by default on the ports 3000 and 3001.
