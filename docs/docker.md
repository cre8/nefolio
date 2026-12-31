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

Open <http://localhost:8480>. The script writes new secrets to `.env`. **Keep a copy of that file in a safe place**: without
the two `KEY_ENCRYPTION_SECRET` all keys are lost, and they can't be replaced. That of the wallet also encrypts the tokens
for issuers.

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

## Health and restarts

- `/api/health` is for monitoring. It answers with 503 when the database or the signer can't be used, and the log says why. The
  result is kept for five seconds.
- `/api/health/live` leaves out the signer, and the health check of the wallet container uses it. A restart of the wallet
  doesn't bring the signer back, but would interrupt what users do. Without the signer they can still see their credentials.
- Docker only shows that a container is unhealthy, and doesn't restart it. Podman can, with `--health-on-failure`. Both
  start one again that exits.
- When it is stopped, the wallet first finishes what it started, for up to 50 seconds, as a code of an issuer can only be used
  once. Usually that takes no time. `stop_grace_period` in `compose.yaml` allows for it. Without Compose, set
  `docker stop --time 60` or `podman stop --time 60`.

## Limits

They are in memory, so a restart resets them. A client that reaches one gets the status 429 and `Retry-After`.

| For each              | At once | Then per minute | What                                                           |
| --------------------- | ------- | --------------- | -------------------------------------------------------------- |
| User                  | 1000    | 600             | All requests of a wallet                                       |
| User                  | 60      | 60              | Receiving and approving requests, and checking the trust lists |
| User                  | 300     | 120             | Renewing credentials, and asking whether they were revoked     |
| Address (IPv6: a /64) | 60      | 1               | Starting to create a wallet                                    |

Signing in has the limits of Better Auth. A request can have up to 1 MB. What the wallet loads from others is limited too: 2 MB
for metadata, catalogs and web pages, 5 MB for an image, 10 MB for a trust list, and at most that for anything else.

## Update and back up

```bash
docker compose pull
docker compose up -d
```

A merge to `main` publishes new images once the tests passed. With this `compose.yaml` your server only takes them when you run
these commands. <https://nefolio.eudi-wallet.dev> runs them with Podman and `AutoUpdate=registry` instead, so there each merge
is live within about an hour, with only the nightly backup before it.

The wallet and the signer have to be of the same version, as `docker compose pull` gets them. While only one of them is updated,
sharing can fail.

Now and then `compose.yaml` changes too, for example for a new setting, so download it again when something is missing. Without
`TRUSTED_PROXIES` all users share the [limits](#limits) of the proxy, for example for new wallets. A server that doesn't use
`compose.yaml`, such as with Podman, needs this setting before the update. For another version, set `NEFOLIO_VERSION` in `.env` to the commit, such as `1a2b3c4`, as the settings of the wallet show it.
Don't go back to a version from before a change to the database, as it is only ever migrated forward, or to one from before the
tokens were encrypted, as it can't read them.

With your own code, it is `git pull` and `COMMIT=$(git rev-parse HEAD) docker compose up -d --build`.

Back up the volumes `nefolio_wallet-data` and `nefolio_signer-data` at the same time, while the containers are stopped, and
keep `.env` somewhere else than the backups. `docker compose down -v` **deletes both volumes**, and with them all wallets.

## What the separation protects

Someone who takes over the wallet container, or gets its database, has neither the keys nor a way to share a credential
without the user. They can still:

- read the claims of all credentials
- read the tokens for renewing them, but only in the container, as they are [encrypted](deploy.md#encrypt-the-keys) in the
  database
- receive, renew and delete credentials, which the signer doesn't ask the user about
- show a user one request and let them confirm another, as the passkey prompt doesn't say what it is for
- share more of an mdoc than was shown once the user confirmed, but only when the response is
  [not encrypted](#encrypted-responses)
- attest anything as the wallet provider, as that key is in the wallet container
- enroll their own passkey for a wallet that is created from then on

Both containers are on one host, so whoever controls that has everything. To protect against that too, run the signer on another
host. Then set `SIGNER_URL`, and only connect them over a private network or HTTPS, as `SIGNER_TOKEN` is sent with each call.

### Encrypted responses

The signature of an mdoc doesn't cover which of its data is shared. So whoever has the signature can add more from the mdoc, and
the wallet container has all of it.

When the verifier asks for an encrypted response (`direct_post.jwt`, `dc_api.jwt` and `org-iso-mdoc`), the signer therefore
creates the whole response. It checks that it has all credentials that the user selected, with exactly the claims in the request
that they confirmed, and encrypts it to the key in that request. The wallet container only gets the encrypted response, and for
the [protocol log](protocol-log.md) what is in it without the signatures.

This doesn't change that:

- With `direct_post` and `dc_api` the response is not encrypted. The wallet container then gets the signature, and could add to an
  mdoc. An SD-JWT VC is safe from that, as its signature covers what is disclosed.
- The wallet container has the credentials with all claims, and can pass them on. They then come without a proof of the key, but
  the signature of the issuer still shows that they are genuine.
- It can show a user another request than the one they confirm, as above. That can also be one with more claims, or with a key of
  someone else. A verifier doesn't accept an mdoc for a request with another key or without encryption, as the
  signature covers the key.

## Wallets from before

Wallets that were created without `SIGNER_URL`, such as those on Cloudflare, can't be moved to it yet. The server refuses to
start with such a database.
