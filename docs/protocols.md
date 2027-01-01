# Protocols and trust

## Starting at the wallet

Without an offer, enter the address of an issuer where you can paste a link. That is its credential issuer identifier, such
as `https://issuer.example/tenant`. The wallet shows who the issuer is and which credentials it has. Pick one, and the
wallet continues as with an offer without grants, see [Signing in at an issuer](#signing-in-at-an-issuer).

- Credentials that the wallet would refuse are listed with the reason, such as an unknown format. Those that are not
  tied to a key of the wallet are marked, see [Credentials without a key](#credentials-without-a-key).
- The issuer has to support the authorization code grant. Otherwise it has to give you an offer.
- When it has several authorization servers, the wallet uses the first one that supports signing in. A credential that the
  issuer only gives with another one needs an offer, or a [catalog](#catalogs) that names the server.
- The address has to start with `https`, unless `ALLOW_LOCAL_PARTIES` is on.

To try it, enter `http://localhost:3100/issuer`.

### Catalogs

With + the user picks a credential from a catalog instead. The setting `CATALOGS` has the URLs of catalogs with spaces
between them, or `none`. Without it, the wallet has some credentials of the EUDI playground. A catalog is a JSON file:

```json
{
  "name": "My issuers",
  "credentials": [
    { "issuer": "https://issuer.example/tenant", "configurationId": "pid" },
    {
      "issuer": "https://issuer.example/tenant",
      "configurationId": "mdl",
      "authorizationServer": "https://issuer.example/tenant/login"
    }
  ]
}
```

- It only says where a credential is. The name and the look come from the metadata of the issuer, which the server keeps for
  ten minutes, as it does with the catalog.
- `authorizationServer` is where the user signs in, for an issuer with several. It is the `issuer` of the authorization server,
  as in `authorization_servers` of the issuer's metadata. Without it, the wallet uses the first one that supports signing in.
- Set `authorizationServer` when the issuer accepts only some of its servers for a credential, unless the first one is among
  them. The metadata doesn't say which servers those are, so the wallet can't find the right one. In EUDIPLO that is
  `authorizationServers` of a credential configuration. It has the IDs of the servers, and the catalog needs their address.
- When the user can't sign in at that server, or the issuer no longer has it, the credential is listed as not available.
- Leave out a credential that is only issued with a pre-authorized code, as it needs an offer. The wallet only notices that
  when nobody can sign in at the issuer at all.
- Being in a catalog doesn't make an issuer trusted. It is checked against the trust lists like any other.
- Users can have up to 3 catalogs of their own, see [Settings of a wallet](#settings-of-a-wallet). Each can have up to 256 KB,
  50 credentials and 10 issuers. When one can't be used, the wallet says why.
- Many issuers have to know the redirect URI of the wallet before a user can sign in without an offer, see below. EUDIPLO has
  `walletInitiatedRedirectUris` for it.

## Signing in at an issuer

For an offer with the authorization code grant, or without any grant, the wallet opens the page of the issuer after the
user approves the offer. The issuer returns the user to `/callback`, and the wallet receives the credential. The user has
an hour for it, and can sign in to the wallet again when the issuer returns them to another browser.

What was started with a client ID continues with it, also after it was changed: signing in, waiting for a credential, and
renewing it, as the refresh token only works for that client. For what is from before the wallet kept it, that is the client ID
of the server. So when you change `CLIENT_ID`, those credentials can't be renewed.

It uses PKCE, pushed authorization requests, `dpop_jkt`, the wallet attestation and the `iss` check when the issuer
supports them. It asks for credentials by `scope`, or with `authorization_details` when one has no scope.

Many issuers only accept clients they know. Register these there:

- **Client ID**: `nefolio`, or what the server has as `CLIENT_ID`. Each user can choose another one in the
  [settings](#settings-of-a-wallet)
- **Redirect URI**: the origin of the wallet with `/callback`, such as `https://wallet.example/callback`

## Notifications

When the issuer has a notification endpoint and returned a `notification_id`, the wallet tells it what became of the
credential:

- `credential_accepted` once it is saved.
- `credential_failure` with the reason when a check or saving it failed.
- `credential_deleted` when the user ended the issuance: they deleted the credential while it was being renewed, or
  cancelled one that takes longer just when the issuer returned it.

The user keeps the credential when the notification fails.

Nothing is sent when the user declines an offer, as nothing was issued then. Deleting an accepted credential later sends
nothing either, as OpenID4VCI has no event for that: `credential_deleted` is only for an issuance that did not succeed.

The same goes for deleting the whole wallet, and for [revoking it](#revoking-a-wallet). When a credential is being renewed at that moment, the deletion waits up to three
seconds, so that its issuer is still told. An offer that is just being received can end without a notification.

## Renewing credentials

When the issuer returns a refresh token, the wallet can get new copies of the credential without an offer or signing in.
The new copies replace the old ones, and can have other data in them.

- **By itself**, when the credential expired or has no unused copy left. A client tries that once while its overview is open, and
  the server [without one](#without-a-client). When it fails, the credential stays as it is.
- **By hand**, with **Renew** in the details of the credential, which also shows why it failed.

Only one client at a time renews a credential, as an issuer can take a refresh token that is used twice for a stolen one.

The token is bound to the key that the credential was received with (DPoP and wallet attestation), so the wallet keeps that
key like the others. The token itself is in the database, [encrypted](deploy.md#encrypt-the-keys) when the server has a
secret for that. An issuer can learn from a renewal that the copies were used, but not where. Credentials from before the
wallet kept refresh tokens have to be received again once.

## Status of credentials

An issuer can revoke or suspend a credential on a status list (Token Status List, only as a JWT). While the wallet is open it
asks the server for the status every minute, and the server keeps each list for all of its users:

- For 5 minutes, or for less when its `ttl` or `exp` says so. To see a change at once, use **Check the status now** in the
  technical details of the credential.
- When a list can't be loaded, the server tries again after a minute. Until then it uses the previous one, as long as its
  `ttl` and `exp` allow that. Otherwise the status is unknown, and the wallet shows no warning.
- A list has 5 seconds to answer. One that is larger than 512 KB is used, but loaded each time.
- The signature of a list is verified, but not whose it is.

The server keeps up to 100 lists, and removes those that were not loaded for a day when it loads others.

## Credentials that take longer

An issuer can need time to prepare a credential, for example when somebody has to approve it. The overview then shows that
it is still being prepared, and the wallet asks for it again as often as the issuer allows while that is open. Otherwise the server
asks, see [Without a client](#without-a-client).

- The access token usually expires long before the credential is ready, so the issuer should also return a refresh token.
  Without one the wallet has to give up when the access expired.
- When the issuer refuses the credential, or what it sends is not valid, the activity shows why.
- When the issuer can't be reached, the wallet tries again a minute later.
- Some issuers, such as EUDIPLO, only accept one key for a credential that they defer. The wallet first asks for a batch,
  and when the issuer answers `invalid_proof` once more with one key.
- A renewal can be deferred as well. The credential stays usable until the new one is there.

To try it, use `curl "http://localhost:3100/offer?deferred=30"` for a credential that is ready after 30 seconds.

## Without a client

The Node.js server asks for deferred credentials and renews credentials by itself (`background.ts`). **On Cloudflare it doesn't**,
so there it only happens while the overview of a client is open.

- **Deferred credentials**: not more often than the issuer allows, and 15 seconds later than an open client would. The longer it
  takes, the longer the pauses: a tenth of the time that passed, up to an hour. After an error they grow from a minute to a day.
- **Renewals**: the same credentials that a client would renew. The server looks for them once an hour, and spreads them over
  the hour after that. When it fails, it tries again after 5 minutes, 20 minutes, 80 minutes and so on, up to a day. It gives up when
  the issuer ended the access or refuses the credential, or after 8 attempts. A client that is opened then, or **Renew**, still
  tries it. When the issuer needs more time for a renewal and then refuses it, or the user cancels it, the server doesn't ask
  for it again.
- **Not for everyone at once**: 5 wallets at a time, 2 for the same issuer, and one credential of each wallet. Who is next is random.
  An issuer that doesn't answer is left alone for a minute up to an hour, for all wallets.
- **Not for wallets that nobody uses**: it ends 30 days after a client last used the wallet, and goes on when one does again.
  All wallets from before this was added count as used when the server was updated.
- **Not for revoked wallets**, see [Revoking a wallet](#revoking-a-wallet).
- **Not without the signer**: when it is one of its own and is down, the server waits for it. That doesn't count as an attempt.

Clients and servers reserve what they do, so it is never done twice. When the server stops, it starts nothing new and finishes
what it began, as a refresh token can be valid only once.

### What the user is told

The activity marks as **New** that a deferred credential arrived or failed, and that the server gave up on a renewal. The number is
also at its tab, until the user opens it. A renewal that worked is only listed, and only the
last one of each credential when the server did it.

The web app can also show a notification, when the [operator set it up](docker.md#notifications) and the user turns it on in the
settings, for each browser. It only says that something arrived or that there is a problem, not which credential or issuer.
Turning it off, signing the device out and deleting the wallet end it. On an iPhone or iPad, the web app has to be on the Home
Screen for it. The Android app has none, as that needs an account with Firebase.

## Credentials without a key

An issuer can leave out `cryptographic_binding_methods_supported` and `proof_types_supported`, for example for a ticket. The
credential is then not bound to a key of the wallet, so **anyone who gets a copy could use it**, also a verifier it was shared
with. The wallet accepts such an SD-JWT VC, and warns before it is added, in its details and before it is shared.

- It is requested once and without a proof, also when the issuer supports batches. The one copy is used every time, so
  verifiers can recognize it. It is only renewed by itself when it expired.
- What the issuer returns has to fit its metadata. A credential without a key (`cnf`) is refused when one was announced, and
  one with a key is refused when none was, as the wallet doesn't have that key.
- A credential that is bound to a key is never renewed with one that is not. Get it again from the issuer instead.
- An mdoc without a key is refused, as ISO 18013-5 requires one.
- A verifier only gets it when its query has `require_cryptographic_holder_binding: false`. Otherwise the wallet says that
  no credential matches. For such a query, credentials with a key are still sent with the proof (key binding JWT).
- It can't confirm a transaction. A transaction that refers to a query without required binding is refused, as OpenID4VP
  demands.

The picker of Android doesn't know the difference, so it can also show such a credential to a verifier that requires a key.
The wallet then doesn't offer it.

To try it, use `curl "http://localhost:3100/offer?unbound"` and `curl "http://localhost:3100/request?unbound"`.

## Several credentials for one query

A verifier can accept more than one credential for a query (`multiple` in DCQL), such as all your diplomas. The wallet then
lets you choose which ones to share. One is chosen at first, so that you don't share more than needed by accident. You see
the data of all that you chose, and the confirmation with your passkey is only valid for these. When one of them can't be
presented, nothing is sent.

The verifier can tell that they are from the same wallet, as they come in one response. Each is a presentation of its own,
with another copy and key.

To try it, add two credentials and use `curl "http://localhost:3100/request?multiple"`.

## Websites that ask for an mdoc

With the protocol `org-iso-mdoc` of the Digital Credentials API, a website asks for mdocs without OpenID4VP (ISO/IEC
TS 18013-7:2025 Annex C). The wallet shows the request like any other, and encrypts the response to the key of the website.
The text of ISO is not public, so this follows [`@owf/mdoc`](https://github.com/openwallet-foundation-labs/identity-common-ts),
[Multipaz](https://github.com/openwallet-foundation/multipaz) and the
[Digital Credentials API](https://www.w3.org/TR/digital-credentials/) of W3C:

- **Who asks**: a website can sign the request for each document, or since version 1.1 for all of them at once
  (`readerAuthAll`). Its certificate is checked like that of any other verifier, see [Trust](#trust). A request with a wrong
  signature is refused, and so is one where only some documents are signed, or not all by the same reader. Without a
  signature, it is an unsigned request.
- **Bound to the website**: the presentation and the encryption depend on the origin that the browser or Android reports.
- **Data the credential doesn't have**: with version `1.0` the wallet shares what is there, and you see exactly that. Since
  version `1.1` all of it, or an alternative that the website names, has to be there.
- **Several documents**: all of them have to be there, unless the request says which ones belong together (`useCases`). Then
  you choose between the alternatives. What the website calls optional is left out.

A request for transaction data, a zero-knowledge proof or a second layer of encryption is refused. Registration certificates
are not read from it.

## Websites that offer a credential

A website can pass a credential offer to the wallet with the Digital Credentials API, instead of showing a link or QR code:

```js
await navigator.credentials.create({ digital: { requests: [{ protocol: 'openid4vci-v1', data: credentialOffer }] } })
```

From there on it is an offer like any other, also when you have to sign in at the issuer. The wallet shows which website it is
from, as that can be another one than the issuer.

- **What the website hears back**: `{ protocol: 'openid4vci-v1', data: {} }`, once the credential is in the wallet or the
  issuer needs more time for it. When you decline or close the wallet, the call fails with `NotAllowedError`. OpenID4VCI 1.0
  doesn't define a response, so other wallets can answer earlier or with something else.
- **Metadata in the offer** (`credential_issuer_metadata`, `authorization_server_metadata`) is ignored. The wallet gets it from
  the issuer itself.
- **The offer has to be in the request**. A `credential_offer_uri` is refused.
- It works with the [browser extension](browser-extension.md) and the [Android app](android.md#receive-from-a-website).

To try it, open <http://localhost:3100> with the extension, or in Chrome on a phone with the app.

## Asking for the request

A link of a verifier usually only says where the request is (`request_uri`). With `request_uri_method=post`, the wallet asks for
it with a POST (OpenID4VP 1.0 Section 5.10) and sends:

- `wallet_metadata`: the formats, client identifier prefixes, algorithms and response modes that work. It is the same for all
  users.
- `wallet_nonce`: a new random value. The verifier has to sign it together with the request, so that nobody can use an old
  request again. A request without it, or with another one, is refused. So is a request with a `wallet_nonce` that the
  wallet didn't send.

With a GET the verifier hears nothing about the wallet. To try it, use `curl "http://localhost:3100/request?post"`.

## Confirming a transaction

A verifier can ask the user to confirm something together with a presentation, such as a payment (`transaction_data`). The
wallet shows all of it, and the key of the credential signs a hash of it once the user confirmed with their passkey. It
supports the four types that the EU's [TS12](https://github.com/eu-digital-identity-wallet/eudi-doc-standards-and-technical-specifications/blob/main/docs/technical-specifications/ts12-electronic-payments-SCA-implementation-with-wallet.md)
requires of every wallet:

| Type                                    | What the user confirms       |
| --------------------------------------- | ---------------------------- |
| `urn:eudi:sca:payment:1`                | A payment, once or recurring |
| `urn:eudi:sca:login_risk_transaction:1` | A login or another action    |
| `urn:eudi:sca:account_access:1`         | Access to an account         |
| `urn:eudi:sca:emandate:1`               | A mandate                    |

- **Everything else is refused**, also an unknown parameter in a known type, as OpenID4VP requires.
- Only an SD-JWT VC can confirm a transaction. It is not defined yet how an mdoc does that.
- When a transaction refers to several credentials, one of them confirms it. For the same reason, only one can be shared for a
  query that a transaction refers to, also when the verifier accepts several.
- The activity keeps what was confirmed, with the amount and the payee.

**Three things differ from TS12**, to make testing easier:

- Any SD-JWT VC can confirm a transaction, such as a PID. TS12 only allows credentials whose [type metadata](#type-metadata)
  has the type in `transaction_data_types`. For any other, the wallet shows a warning before you confirm, and leaves the
  decision to you.
- The labels of the issuer never replace those of the wallet, as they could say something else than what is confirmed. The
  wallet shows what the issuer calls a value below it, and `transaction_title` and `security_hint` as a note from the issuer.
  The amount, the payee and the buttons always have the words of the wallet, so `affirmative_action_label` and
  `denial_action_label` are not used. Nothing is left out, whatever `visualisation` says.
- `amr` always claims possession and inherence, both as `other`. A passkey doesn't tell whether the user was verified with a
  fingerprint, a face or a PIN.

To try it, use `curl "http://localhost:3100/request?signed&payment"`. With `curl "http://localhost:3100/offer?card"` you get a
payment card, whose type metadata allows payments: compare `/request?signed&payment&card` with `/request?signed&login&card`.

## Type metadata

When the `vct` of an SD-JWT VC is an `https` URL, the wallet loads the type metadata from there
([draft 28](https://www.ietf.org/archive/id/draft-ietf-oauth-sd-jwt-vc-28.html#section-5), which has no `.well-known` address
for it any more). It is used for:

- The name, look and description of the credential, when the metadata of the issuer has none. Only the `simple` rendering, not
  SVG templates.
- The names of claims that the metadata of the issuer doesn't name.
- Which transactions the credential can confirm, see [Confirming a transaction](#confirming-a-transaction).

**When it is loaded**: when a credential is received or renewed, after you accepted it. The wallet keeps what it needs from it
with the credential, and that is the only cache. It never loads it for a request, as the issuer would learn when you use the
credential. An offer therefore doesn't show it yet.

**What can go wrong**:

- A document that is not what `vct#integrity`, `extends#integrity` or the hash of another document that it refers to says: the
  credential is refused. So is a type that extends itself. An image with a wrong hash is left out.
- It can't be loaded within 20 seconds, is larger than 1 MB, is for another `vct`, or extends more than four others: the credential is accepted
  without any of it. That is also the case when a type that it extends can't be loaded, such as one with a URN.

The wallet doesn't check the claims against the metadata (`mandatory` and `sd`), and doesn't load the schemas of transactions,
as it has its own.

## Encryption

When an issuer supports encrypted credential responses, the wallet asks for them, also when the issuer doesn't require it.
The request is then encrypted too, so that nobody in between can replace the key. That key is new for each request and is
never stored. A response that is not encrypted although the wallet asked for it is refused.

## Trust

The setting `TRUST_LISTS` has the URLs of Lists of Trusted Entities (ETSI TS 119 602), signed as a compact JWS, with
spaces between them. Without it, the wallet uses the acceptance (test) lists of the European Commission. `none` trusts
nobody. The settings of the wallet show what was loaded.

For parties without a trust list, name the URL of a root certificate (PEM) and what it is for: `access=<url>`,
`registration=<url>`, `pid=<url>` or `attestation=<url>`.

The signature of a list is always verified, but by default not whose it is, so whoever serves the URL decides who is
trusted. To only accept a list from who you expect, add the SHA-256 fingerprint of their certificate:

```bash
TRUST_LISTS="https://lists.example/pid.jwt#sha256=9f86d081…"
```

- The fingerprint is in hex, with or without colons, or in base64url. `openssl x509 -noout -fingerprint -sha256` prints it,
  and the settings of the wallet show that of the actual signer when it is another one.
- It can also be that of an authority in the certificate chain (`x5c`) of the list. Then anyone with a certificate from that
  authority can sign the list, so only use an authority that is there for this purpose.
- Before the signer changes, name both with a comma in between: `#sha256=<old>,<new>`.
- For the URL of a root certificate, it is the fingerprint of that certificate.
- When a verifier asks for credentials of the issuers on a list (`etsi_tl`), the list can be signed by anyone, unless you
  configured the same URL with a fingerprint. The wallet loads up to 5 of them for a request within 10 seconds. Those
  that you didn't configure can have up to 512 KB and 100 certificates. The others don't match.

The lists of the European Commission are used without a fingerprint: they are signed with certificates that change, which
are not the same for all lists, and which come without their authority.

- **Issuers and verifiers** are trusted when they identify themselves with an access certificate from an authority on a
  list of WRPAC providers. For a verifier that is the certificate of a signed request, for an issuer that of its signed
  metadata.
- **Credentials** are trusted when their signer is on the list of PID providers for a PID, and on one of the lists of
  Pub-EAA, EAA or mDL providers for anything else.
- **Registration certificates** (ETSI TS 119 475) in `verifier_info` or `issuer_info` show the registered purpose, and a
  warning when the party asks for or offers more than it registered. The wallet calls the party what it is called there. They have to be from a registrar on a list of WRPRC
  providers, belong to the access certificate, and not be revoked.

**Revoked certificates**: a party is not trusted when its certificate, or that of an authority between it and the trust
list, is on the certificate revocation list (CRL) that the certificate names. The CRL has to be signed by who issued the
certificate, and be up to date. It is loaded once the certificate leads to a trust list, and again after 5 minutes. For a
CRL that is named with `http`, the wallet tries `https` first, and a wallet that only connects to public addresses uses
nothing else. When the CRL can't be loaded or used, the party stays trusted, and the wallet says that it could not check
it, except for a registrar. For all of these certificates together, the wallet looks at up to 6 CRLs. What is only
on a later one counts as not checked.

None of this blocks a request: the wallet shows the result, and the user decides. With `REQUIRE_TRUSTED_VERIFIERS=true`
the wallet refuses verifiers that are not trusted. Each user can change both settings for their own wallet, see
[Settings of a wallet](#settings-of-a-wallet). The lists are fetched every 6 hours,
or after a minute when a certificate is not on them, and used until their `NextUpdate`.

What is not checked:

- Whether access certificates follow their ETSI profile. An authority with certificates that rely on name constraints is
  not trusted.
- Certificates that only offer OCSP and no CRL, CRLs that are larger than 512 KB or signed by someone else than the issuer of
  the certificate, and whether the signer of a trust list was revoked. For the first, the wallet shows no hint. With
  [your own trust lists](#settings-of-a-wallet), CRLs that are larger than 32 KB are not checked either, except for the lists
  of the setup **Public test services**.
- Whether the signer of a credential was revoked after the wallet received it: a credential keeps the trust from when it
  was issued or renewed.

## Settings of a wallet

`TRUST_LISTS`, `REQUIRE_TRUSTED_VERIFIERS`, `CLIENT_ID` and `CATALOGS` are the defaults of the server. Under **Settings → Setup
for your tests**, each user can change them for their own wallet, and let the [protocol log](protocol-log.md#everything-as-it-was) keep everything: use other trust lists and catalogs in addition to those of
the server or in place of them, refuse verifiers that are not trusted or not, and choose a client ID. What is not changed
follows the server. A request and its [protocol log](protocol-log.md) say what was changed.

Your own trust lists support the same as `TRUST_LISTS`: a role such as `access=`, fingerprints with `#sha256=`, and `none`. Up to
10 are possible, with up to 512 KB and 100 certificates each. For a certificate that leads to one of them, a CRL can have up to
32 KB, as it is read again for each check and you decide what is in it. For the lists of the setup
[Public test services](testing.md#by-hand) it is 512 KB, as for those of the server. The addresses are checked when you save
them, and the server stores them in the clear. Whether a list can be loaded shows right after that in the settings, as it can
also change later.

- **Others are not affected.** What the server loads for the lists of a user, including revocation lists, is only used for that
  user, also when others have the same list. When a party is trusted because of your list, the wallet says so.
- **You can turn off `REQUIRE_TRUSTED_VERIFIERS` for yourself**, as with your own trust lists you could trust any verifier
  anyway. An operator who wants to enforce it has to set `ALLOW_OWN_SETTINGS=false`. Then nobody can change settings, and what
  they changed before is ignored until it is allowed again. Credentials still keep the client ID they were received with.
- **A change needs no confirmation with the passkey.** Someone with a stolen session could make their verifier look trusted.
  But they can already see the claims in the wallet, and sharing a credential still needs your passkey. You would see that the
  verifier is on _your own_ trust list, and that your own settings are used.
- **With the full protocol log a session can read more**: also tokens and whole credentials, of what is exchanged after it is turned
  on. They can't be used without the keys of the wallet when they are bound to them, but one without such a binding can.

The [wallet attestation](#attestations) contains the client ID, so with your own the server attests a wallet with that name.

## Doing something wrong on purpose

The user can pick a mistake for one request, see [Deliberate mistakes](testing.md#deliberate-mistakes). A client gets those that are
possible in `mistakes`, of an offer or of each credential that could be shared, and sends one back as `mistake`, for a presentation
with `confirmation` as well as with `approve`. The result, the error and the entry in the history then have
`mistake: { type, outcome }`, with `accepted`, `refused` or `unknown`.

- **It never goes further than a right answer.** The verifier gets the claims that were shown and no others, and nothing that is valid
  for anyone else. What is wrong is random, or signed by a key that is thrown away.
- **A presentation with a mistake uses a copy** like any other, as the verifier has seen it.
- **When an issuer accepts it, the credential is right.** Only the proof was wrong, and not the key in it.

## Attestations

The server is also the wallet provider: it attests its own wallets, with the claims of the EUDI technical specification
[TS3](https://github.com/eu-digital-identity-wallet/eudi-doc-standards-and-technical-specifications).

- **Wallet attestation**: sent when the authorization server supports `attest_jwt_client_auth` or
  `attest_jwt_client_auth_dpop`. With the second one, the DPoP proof also proves that the wallet has the attested key. When
  the server supports both, the wallet uses the first one. Each issuance uses a new key, which is also the DPoP key.
- **Key attestation**: sent when the credential requires it, in a `jwt` proof or as an `attestation` proof. It covers the
  whole batch.

An issuer that checks them has to trust the certificate of your server first. Download it in the settings of the wallet,
or from `/api/wallet-provider/certificate.pem`. It is created on first use and kept in the database.

The attestations say what the issuer wants to hear: the first `key_storage` and `user_authentication` level it accepts,
although the keys are software keys that the server can use by itself.
The wallet doesn't check that an access token is bound to its DPoP key.

### Status of attestations

Each attestation has an entry of its own on a status list (Token Status List), at random, so that issuers can't tell which are of
the same wallet. It is in `client_status` of a wallet attestation, and in `key_storage_status` of a key attestation. The server
keeps it for a year, which is the `exp` next to it.

- **Addresses**: `/api/wallet-provider/status-lists/1` and so on. A list has 131,072 entries, and a new one starts once the last
  is about half full. Its size doesn't depend on how many are revoked. An address that no attestation refers to gives 404.
- **How soon a change shows**: an issuer can keep a list for 5 minutes (`ttl`). The server signs it again at once after it revoked a
  wallet. Another server with the same database, or another isolate of Cloudflare, can take a minute more.
- **Attestations from before this was added** refer to `/api/wallet-provider/status-list`, and can't be revoked: nobody knows which
  wallet they are of. That list says that they are valid. It has one revoked entry, which no wallet gets: only an attestation that
  is sent as a [deliberate mistake](testing.md#deliberate-mistakes) refers to it.

### Revoking a wallet

A user can revoke their wallet, and confirms it with their passkey. That revokes all of its attestations, **for good**,
unless the operator restores [a backup](docker.md#deleting-a-wallet) from before. Issuers can then revoke the credentials
that they issued with them. By TS3, the provider of a PID has to look at least once a day and revoke the PID when one of its
attestations is revoked. Others may do it.

- **Nobody tells the issuers.** They have to look at the list. An issuer that got no attestation can't learn it, nor one that only
  got attestations from before each had an entry.
- **The wallet can't receive or renew anything any more**, whether or not the issuer wants an attestation, and doesn't ask for
  credentials that an issuer is still preparing. The API answers with `wallet_revoked` and the status 403.
- **Everything else still works**: looking at the credentials and their status, sharing them, for example to see what a verifier does
  with one that was revoked, and deleting the wallet.
- **All entries change at the same moment.** Whoever compares the list from before and after can guess that they are of one wallet, when
  no other was revoked in between.
- **Deleting a wallet doesn't revoke it**, see [Deleting a wallet](docker.md#deleting-a-wallet). To let issuers know, revoke it first.

To try it, see [Revoking a wallet](testing.md#revoking-a-wallet).
