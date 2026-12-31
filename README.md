<div align="center">

# DriveLoom

**Every mile, accounted for.**

A self-hosted, open-source fuel tracker for the cars you drive and the people you share them with.

[**Live demo & website**](https://aulteran.github.io/DriveLoom/) · [Self-host in 2 minutes](#self-host-in-2-minutes) · [Report an issue](https://github.com/Aulteran/DriveLoom/issues)

<img src="apps/marketing/src/og-image.png" alt="DriveLoom" width="720">

</div>

## Why DriveLoom

- **Economy you can trust.** Full-to-full intervals, with partial top-ups folded into the next full tank. A missed fill-up leaves that interval out instead of skewing your average.
- **Any units in, your units out.** Enter km or miles, litres or gallons; view L/100 km, km/L or mpg. What you typed is kept exactly.
- **Share vehicles.** One owner, authorized managers who edit and import, drivers who log fill-ups and service, viewers who only read. Compare averages with friends without exposing fill-ups, dates or notes.
- **Costs without guesswork.** One currency per vehicle; no exchange rate is ever assumed.
- **Service history.** An optional module for service visits, receipts and maintenance reminders, with email if you set up SMTP.
- **Your data stays yours.** CSV/JSON export and import, full backups with photos and receipts, no telemetry, AGPL-3.0.
- **Modern sign-in.** Passwords with authenticator apps, passkeys, and single sign-on through an OpenID Connect provider (tested with Pocket ID). An account can go passwordless: passkey only, provider only, or either. Registration is invite-only by default.
- **Profile pictures.** Upload one, use your sign-in provider's, or opt in to Gravatar (off by default). The server fetches them, so browsers never contact those services.
- **API keys.** Scripts get only the permissions and vehicles you give them. [API reference](API.md).
- **Installable web app.** A phone layout you can add to your home screen over HTTPS. It needs a connection.

## Self-host in 2 minutes

You need Docker. You don't need to clone this repo. Save this as `compose.yml`:

```yaml
services:
  db:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_USER: driveloom
      POSTGRES_PASSWORD: driveloom
      POSTGRES_DB: driveloom
    volumes:
      - db:/var/lib/postgresql/data
    healthcheck:
      test: pg_isready -U driveloom
      interval: 5s
      retries: 30

  app:
    image: ghcr.io/aulteran/driveloom:latest
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://driveloom:driveloom@db:5432/driveloom
      DRIVELOOM_PUBLIC_ORIGIN: http://localhost:8080
      DRIVELOOM_SECRET_KEY: replace-me
    ports:
      - 127.0.0.1:8080:8080

volumes:
  db:
```

1. Replace `replace-me` with 32+ random characters (`openssl rand -base64 48`). The app refuses to start until you do.
2. Run `docker compose up -d`, then open <http://localhost:8080> and create your account. The first account becomes the administrator.

The database is never published; its password only has to match in the two places it appears.

**Going public?** Put an HTTPS reverse proxy in front ([Caddy and nginx examples](deploy/proxy/)), set `DRIVELOOM_PUBLIC_ORIGIN` to the exact URL people type (passkeys need HTTPS), and add `DRIVELOOM_SETUP_TOKEN` (16+ characters) so only you can create the first account. To reach it from your LAN instead, drop `127.0.0.1:` from the port.

<details>
<summary><b>Optional settings</b></summary>

Add any of these under `app: environment:`.

| Variable | Purpose |
| --- | --- |
| `DRIVELOOM_SETUP_TOKEN` | Required to create the first (admin) account. 16+ characters. |
| `DRIVELOOM_REGISTRATION` | `closed` (default, invite only), `open`, or `oidc`: new accounts are created through the identity provider (or an invitation). `oidc` with no provider behaves as `closed`. |
| `DRIVELOOM_TRUSTED_PROXIES` | Proxy IPs/CIDRs whose `X-Forwarded-For` and `X-Forwarded-Proto` are trusted, e.g. `172.16.0.0/12`. API keys (`Authorization: Bearer`) are accepted only over HTTPS: through a trusted proxy that sends `X-Forwarded-Proto: https`, or from the local machine. |
| `DRIVELOOM_PASSWORD_LOGIN` | `0` allows only OIDC and passkeys (needs OIDC configured). |
| `DRIVELOOM_REQUIRE_EMAIL_VERIFICATION` | `1` requires verified email (needs SMTP). |
| `DRIVELOOM_EMAIL_SIGN_IN_CODES` | `1` emails a one-time code after the password (needs SMTP). |
| `DRIVELOOM_SMTP_URL`, `DRIVELOOM_SMTP_FROM` | Outgoing email. |
| `DRIVELOOM_DISABLE_SCHEDULER` | `1` stops the 15-minute background run that queues and sends maintenance reminder emails (Service module). |
| `DRIVELOOM_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET` | OpenID Connect sign-in; callback `<origin>/v1/auth/oidc/callback`. |
| `DRIVELOOM_AVATAR_HOSTS` | Extra host names (comma-separated) the identity provider's profile pictures may be fetched from, e.g. a CDN. Its own address is always allowed. |
| `DRIVELOOM_OIDC_BUTTON_TEXT` | Label of the identity-provider sign-in button, up to 60 characters. Wins over the label saved in Administration. |

SMTP and OpenID Connect can also be configured from the administrator pages in the app, with no environment variables at all.

**Passwordless accounts:** each account can allow only passkeys, only the identity provider, or either. Someone locked out can be reset by another administrator, or on the server: `docker compose exec app node scripts/auth-admin.ts reset-mode <email>`. A reset sets no password. If `DRIVELOOM_PASSWORD_LOGIN=0` and the provider is unavailable, turn password sign-in back on first. Restoring a backup also restores the sign-in modes and password hashes it holds.

**Backups:** `docker compose exec app node scripts/backup.ts create /tmp/dl.dl-backup`, then `docker compose cp app:/tmp/dl.dl-backup .`. Backup files never contain API keys, and restoring one clears every key on the target. A raw database snapshot (`pg_dump`, volume copy) does hold key hashes: invalidate or delete the `api_keys` rows before you share or expose it.

**Update:** `docker compose pull && docker compose up -d`

</details>

## API keys

Scripts and integrations can use a personal API key instead of your password, with only the access you give them.

1. In the app, open **Account and security**, scroll to **API keys** and choose **Create API key**. Pick a name, an expiry, the vehicles and a level for each permission. Nothing is selected for you.
2. Copy the key when it is shown. It appears **once**; DriveLoom keeps only a hash.
3. Use it as a bearer token, from a variable, over HTTPS:

```sh
export DRIVELOOM_API_KEY='dlk_...'   # from your secret store, not typed into history
curl --fail-with-body -H "Authorization: Bearer ${DRIVELOOM_API_KEY}" https://your-host/v1/vehicles
```

Every instance serves its own interactive reference at `/docs` and the version-matched contract at `/openapi.yaml` (and `/openapi.json`); both are in **Developer access** on the same screen.

Keep keys safe: never paste one into a chat, note, ticket or source file; keep it in a password manager, secret store or CI secret; give temporary jobs a short expiry and revoke them when finished; rotate a key you think leaked (the old one stops at once). Keys cannot sign in to the app, manage accounts or other keys, or delete a vehicle. An administrator can switch API keys off for the whole server under **Administration, API keys**; that blocks all keys without deleting them. Restoring a backup clears every key by design.

Self-hosting notes: keys are accepted only over HTTPS (through a proxy listed in `DRIVELOOM_TRUSTED_PROXIES` that sends `X-Forwarded-Proto: https`, or from the local machine), and your proxy must pass the `Authorization` header through; see [deploy/proxy](deploy/proxy/).

**Upgrading:** the app treats any `Authorization` header that reaches it as an API-key attempt and never falls back to the login cookie. If a proxy or SSO gateway adds one (Basic auth, an oauth2-proxy or Cloudflare Access Bearer), strip it before forwarding, or the whole web app answers `401 invalid_api_key`. The trusted proxy must also overwrite (not append to) `X-Forwarded-For` and `X-Forwarded-Proto`, and its address must be in `DRIVELOOM_TRUSTED_PROXIES`.

## Status

Early: usable and tested in CI, with no numbered releases yet. AI agents have done security reviews of the code; no outside firm has audited it. An early native Android client is in [DriveLoom-Android](https://github.com/Aulteran/DriveLoom-Android) and is not being worked on now.

## Repository

`apps/api` server (Node 22, TypeScript, PostgreSQL 16) · `apps/web` web client · `apps/marketing` project site · `deploy/` proxy examples. Contributions go to `dev`; merging `dev` into `main` publishes the image to `ghcr.io/aulteran/driveloom`.

## License

[AGPL-3.0-only](LICENSE). Bundled third-party assets keep their own terms; see [apps/marketing/ASSET-PROVENANCE.md](apps/marketing/ASSET-PROVENANCE.md).

## API documentation

The full API reference (authentication, API keys and permissions, every endpoint, imports, errors and rate limits) is in [API.md](API.md). Each running instance also serves interactive docs at `/docs` and the version-matched contract at `/openapi.yaml`.
