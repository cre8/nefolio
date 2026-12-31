#!/bin/sh
# Creates `.env` for compose.yaml with new secrets: scripts/docker-env.sh [https://wallet.example]
set -eu
cd "$(dirname "$0")/.."
if [ -e .env ]; then
  echo ".env exists. It is kept, as all keys are lost without its secrets" >&2
  exit 1
fi
umask 077
secret() { openssl rand -base64 32; }
cat > .env <<END
# The origin that the browser uses. Passkeys are bound to its host name
WEB_URL=${1:-http://localhost:8480}

AUTH_SECRET=$(secret)
SIGNER_TOKEN=$(secret)

# These encrypt the private keys, and that of the wallet also the tokens for issuers. Keep a copy: all keys are lost without them, and they can't be replaced
WALLET_KEY_ENCRYPTION_SECRET=$(secret)
SIGNER_KEY_ENCRYPTION_SECRET=$(secret)

# See apps/api/.env.example for these
# TRUST_LISTS=
# CATALOGS=
# REQUIRE_TRUSTED_VERIFIERS=true
# ALLOW_SIGN_UP=false
# ALLOW_OWN_SETTINGS=false
# ALLOW_MISTAKES=false
# SENTRY_DSN=
# ABANDONED_WALLET_DAYS=
# ABANDONED_EMPTY_WALLET_DAYS=
# VAPID_PRIVATE_KEY=
# TRUSTED_PROXIES=1
END
echo "Created .env. Keep a copy of it in a safe place"
