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
the two `KEY_ENCRYPTION_SECRET` all keys are lost, and they can't be replaced.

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

## Update and back up

```bash
docker compose pull
docker compose up -d
```

A merge to `main` publishes new images once the tests passed. With this `compose.yaml` your server only takes them when you run
these commands. <https://nefolio.eudi-wallet.dev> runs them with Podman and `AutoUpdate=registry` instead, so there each merge
is live within about an hour, with only the nightly backup before it.

Now and then `compose.yaml` changes too, for example for a new setting, so download it again when something is missing. For
another version, set `NEFOLIO_VERSION` in `.env` to the commit, such as `1a2b3c4`, as the settings of the wallet show it.
Don't go back to a version from before a change to the database, as it is only ever migrated forward.

With your own code, it is `git pull` and `COMMIT=$(git rev-parse HEAD) docker compose up -d --build`.

Back up the volumes `nefolio_wallet-data` and `nefolio_signer-data` at the same time, while the containers are stopped, and
keep `.env` somewhere else than the backups. `docker compose down -v` **deletes both volumes**, and with them all wallets.

## What the separation protects

Someone who takes over the wallet container, or gets its database, has neither the keys nor a way to share a credential
without the user. They can still:

- read the claims of all credentials, and the tokens for renewing them
- receive, renew and delete credentials, which the signer doesn't ask the user about
- show a user one request and let them confirm another, as the passkey prompt doesn't say what it is for
- share more of an mdoc than was shown once the user confirmed, as its signature doesn't cover that
- attest anything as the wallet provider, as that key is in the wallet container
- enroll their own passkey for a wallet that is created from then on

Both containers are on one host, so whoever controls that has everything. To protect against that too, run the signer on another
host. Then set `SIGNER_URL`, and only connect them over a private network or HTTPS, as `SIGNER_TOKEN` is sent with each call.

## Wallets from before

Wallets that were created without `SIGNER_URL`, such as those on Cloudflare, can't be moved to it yet. The server refuses to
start with such a database.
