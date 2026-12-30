# Ember

Monorepo skeleton: Vite + React (client) and Node + Express (server), TypeScript
throughout, PostgreSQL via Prisma.

## Layout

```
client/   Vite + React + TS frontend
server/   Express + TS backend (run via tsx in dev)
```

## Prerequisites

- Node.js 24+
- npm 9+ (workspaces)
- Docker with Compose

## Getting started

```bash
npm install
docker compose up -d --wait postgres
cp server/.env.example server/.env   # sets DATABASE_URL + PORT
npm exec -w server -- prisma migrate deploy
npm run dev
```

`npm run dev` starts both services together:

- Client (Vite): http://localhost:5173
- Server (Express): http://localhost:3001

The Vite dev server proxies `/api/*` to Express, so the browser uses a single
origin.

Open http://localhost:5173 to browse publicly. Register and activate an account
when you want to post, reply, like, repost, follow, or use Messages.
The Messages link on the home page shows how many messages are unread, counted
when the page opens.
Signed-in users can open Settings from the main navigation to change their
password or request an email change without ending the current session, or
manage API keys for external agents. "Forgot password?" on the login form emails
a link to choose a new password. Changing or resetting a password signs out
every other session; API keys keep working until revoked. Email changes keep
the current address active until the confirmation link is opened. API-key secrets are shown only
in the immediate creation result; copy the secret before dismissing it because
it cannot be recovered later. The Settings list shows only masked metadata,
and revocation requires explicit confirmation.

### Environment

Local server settings are in `server/.env` (copy `server/.env.example`).
Production uses the repository-root `.env.production` loaded by
`docker-compose.production.yml` (copy `.env.production.example`). In addition
to the database, session, and message-encryption settings, configure:

- `RESEND_API_KEY` — optional locally; when absent, emailed links are logged
  by the server instead of sent. Production requires a valid key; a missing key
  or provider failure returns HTTP 503 with a mail availability error.
- `MAIL_FROM` — sender address, defaulting to `noreply@mail.shukelabs.com`.
  Production must use a valid address verified with the mail provider.
- `APP_URL` — client origin used in activation, email-change, and password-reset
  links, defaulting to `http://localhost:5173` locally and
  `https://ember.shukelabs.com` in production.
- `POST_COOLDOWN_SECONDS` — live per-request cooldown after activation; defaults
  to `0`, and invalid values safely fall back to `0`.

## Production

Build the client and server, then run only the compiled Express server:

```bash
npm run build
NODE_ENV=production npm run start -w server
```

The production server serves `client/dist` and handles client-side routes on the
same origin as the `/api/*` routes. Because production sessions use secure
cookies, serve the application over HTTPS.

### Sydney2 deployment

The production deployment runs the app and PostgreSQL in Docker Compose on
`arm/sydney2` (`152.69.173.242`). The app binds to `127.0.0.1:3001`; nginx
terminates TLS with a Certbot certificate and proxies the hostname to that
private port, while Cloudflare proxies the canonical public HTTPS connection in
Full SSL mode. The canonical URL is `https://ember.shukelabs.com`; the former
`bbs.shukelabs.com` hostname remains a compatibility redirect.

One-time host setup:

1. Install Docker Engine and the Compose plugin on sydney2, then create
   `/var/www/ember`.
2. Copy `.env.production.example` to `/var/www/ember/.env.production` and set
   unique URL-safe values (for example, `openssl rand -hex 32`) for
   `POSTGRES_PASSWORD`, `SESSION_SECRET`, `MESSAGE_ENCRYPTION_KEY`, and
   `RESEND_API_KEY`, using
   the same password in
   `DATABASE_URL`. Keep
   `DATABASE_URL` pointed at the Compose service name `postgres`; this file is
   host-only, should be mode `600`, and is preserved by deployments.
3. After the proxied DNS A record for `ember.shukelabs.com` resolves (the
   Cloudflare DNS change is the `shukebeta/devops` slice), bootstrap the Ember
   nginx certificate. The existing `bbs.shukelabs.com` record and certificate
   remain for compatibility redirects. Sydney2 keeps host configs in
   `/etc/nginx/conf.d`. Install a temporary port-80 server block for Ember,
   then request the certificate:

   ```bash
   sudo tee /etc/nginx/conf.d/ember.shukelabs.com.conf >/dev/null <<'NGINX'
   server {
       listen 80;
       listen [::]:80;
       server_name ember.shukelabs.com;
       location / { return 404; }
   }
   NGINX
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot certonly --nginx -d ember.shukelabs.com
   sudo cp /var/www/ember/deploy/nginx/ember.shukelabs.com.conf \
     /etc/nginx/conf.d/ember.shukelabs.com.conf
   sudo cp /var/www/ember/deploy/nginx/bbs.shukelabs.com.conf \
     /etc/nginx/conf.d/bbs.shukelabs.com.conf
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. Keep proxied A records for both `ember` and the existing `bbs` hostname in
   the `shukelabs.com` Cloudflare zone, with the canonical record targeting
   `152.69.173.242`. Keep the zone SSL mode at Full; nginx terminates TLS with
   the matching Certbot certificates, and the canonical template preserves
   Cloudflare's `X-Forwarded-Proto: https` header so the session cookie remains
   secure.
5. Add these GitHub Actions repository secrets: `SSH_HOST`, `SSH_USER`, and
   `SSH_PRIVATE_KEY`. The deploy workflow uses them to ship the checked-out
   commit, build on the native ARM host, migrate, restart, and health-check.

Pushes to `main` and manual runs of `.github/workflows/deploy.yml` deploy the
checked-out repository commit. To roll back, manually run the same workflow
with a known-good commit or rerun that commit's workflow; the PostgreSQL named
volume is not removed by a deploy. Each deployment idempotently sets only
`APP_URL` in `/var/www/ember/.env.production` to the canonical origin and
preserves the other production secrets.

Verify the public edge after the first deployment:

```bash
set -euo pipefail
curl --fail --silent https://ember.shukelabs.com/api/health
expected='308 https://ember.shukelabs.com/path?q=1'
for url in \
  'http://bbs.shukelabs.com/path?q=1' \
  'https://bbs.shukelabs.com/path?q=1'
do
  observed="$(curl --silent --show-error --output /dev/null --max-redirs 0 \
    --write-out '%{http_code} %{redirect_url}' "$url")"
  test "$observed" = "$expected"
done
# Open https://ember.shukelabs.com and browse publicly. Register and activate the
# email link before composing a post, then confirm it is visible on the
# timeline. Restart the app on sydney2 and confirm the same post is still
# visible after the check.
```

## Endpoints

A request over a login, registration, email-change, or password-reset limit
below returns `429` with `retryAfterSeconds`, except where noted. The limits are
held in memory, so a restart clears them. The client address is Express
`req.ip`; behind Cloudflare it is an edge address that several people may share.

A request body may be up to 100 KB; a larger one returns `413`. A body that is
not valid JSON, a broken URL escape, or text with a NUL character or half of a
surrogate pair (such as an emoji cut in two) returns `400`. Both carry a
readable `error`.

Capitals do not matter in a handle or email. Login, password reset, and every
`:handle` route below look for an exact match first. Without one they ignore
case, and accept the result only when a single account matches. Registration and
email changes return `409` for a handle or email that another account already
has in any capitals. Emails and the login identifier are trimmed. Responses
show a handle or email with the capitals it was registered with.

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/register` → create and auto-login an account, then send an activation email; limited to 10 requests per client address per hour, counting rejected ones; `handle` is trimmed and must be 1-30 characters, each a letter or number in any script, `_`, or `-`; `email` must contain `@`; optional `displayName` and `bio` are trimmed and limited to 50 and 160 characters; successful responses include `emailDelivery: "sent"` or `"logged"`; when the mail cannot be sent, returns `503 { "error": "activation email unavailable" }`, but the account is created and the session is signed in, so the user can call `resend-activation` at once or after a later login
- `POST /api/auth/login` → authenticate by email or handle; an email match takes precedence; limited to 10 failures per identifier, in any capitals, and client address in 15 minutes, after which even the correct password is refused until the wait ends; a successful login clears the failures
- `POST /api/auth/change-password` → change the authenticated user's password with `{ "currentPassword": "...", "newPassword": "..." }`; returns `204 No Content`; the requesting client stays signed in through the new session cookie in the response, its previous cookie and every other session of the user end, and API keys keep working
- `POST /api/auth/change-email` → request a verified email change with `{ "currentPassword": "...", "newEmail": "..." }`; `newEmail` must contain `@` and differ from the current email in more than capitals; returns `202 { "status": "pending" }` and sends a 24-hour confirmation link while the current email remains active; limited to one sent mail per account every 60 seconds
- `POST /api/auth/confirm-email-change` → consume a 24-hour confirmation token with `{ "token": "..." }`; atomically updates the email, marks it verified, and returns the safe self-facing user
- `POST /api/auth/request-password-reset` → email a single-use reset link, valid for one hour, with `{ "email": "..." }`; returns `202 { "status": "pending" }` whether or not an account uses the email; a new link replaces the earlier one; limited to 10 requests per client address per hour, counting rejected ones, and to one sent mail per account every 60 seconds, within which a request still returns `202` but sends nothing and leaves the earlier link working; returns `503` when the mail cannot be sent
- `POST /api/auth/reset-password` → consume a reset token with `{ "token": "...", "newPassword": "..." }`; sets the password, starts a session, and returns the safe self-facing user; an unknown, used, replaced, or expired token or a blank password returns `400`; every earlier session of the user ends, while API keys keep working and `emailVerifiedAt` does not change; a confirmed email change cancels an unused reset link
- `POST /api/auth/activate` → activate an account with `{ "token": "..." }`
- `POST /api/auth/resend-activation` → resend the authenticated user's activation email; successful delivery responses include `emailDelivery: "sent"` or `"logged"` (`"not-needed"` when already verified)
- `GET /api/me` → the authenticated user's account, including `emailVerifiedAt`; accepts the session cookie or `Authorization: Bearer <key>`
- `PATCH /api/me` → change the authenticated user's profile with `{ "displayName": "...", "bio": "..." }`; needs the session cookie, not an API key; an omitted field stays unchanged; values are trimmed; `displayName` is limited to 50 characters and `bio` to 160, counting an emoji as one, and a longer value returns `400`; a blank `displayName` becomes the handle, and a blank or `null` `bio` becomes `null`; returns the same user as `GET /api/me`
- `POST /api/apikeys` → create an API key for the authenticated user; send `{ "name": "HappyNotes sync", "expiresAt": "2026-12-31" }` and copy the plaintext `key` from the one-time response. A time in `expiresAt` should carry `Z` or an offset, such as `2026-12-31T10:00:00+13:00`; a plain date means midnight UTC. API keys have no scopes and act as their owner's account, but a key can edit or delete only its owner's posts that were created through the API with any of the owner's keys, not posts written in a session.
- `GET /api/apikeys` / `DELETE /api/apikeys/:id` → list safe metadata (`id`, `name`, expiry, last-used, and creation times) or revoke one; list responses never contain the plaintext key or its hash
- `GET /api/timeline` → cursor-paginated posts, newest first; a signed-in user gets their own posts and those of people they follow, or everyone's with `?scope=everyone`; visitors get everyone's posts either way; any other `scope` returns `400`
- `GET /api/users/:handle` → public profile, follower/following counts, and viewer follow state
- `GET /api/users/:handle/posts` → cursor-paginated posts authored by that user
- `POST /api/users/:handle/follow` / `DELETE /api/users/:handle/follow` → follow or unfollow a user
- `GET /api/topics/:tag/posts` → cursor-paginated posts containing a topic tag, newest first; a `#` inside a web address does not count as a topic
- `GET /api/search?q=` → posts and users matching a search query; the query is matched literally, ignoring case, and a leading `@` is ignored when matching people
- `GET /api/posts/:id` → a post and its direct replies; a repost id returns the original post and its replies
- `DELETE /api/posts/:id` → permanently delete your own post or reply, with its likes, every repost of it, and those reposts' likes; returns `204 No Content`. Replies by others stay as standalone posts (`replyToId: null`). Another user's post returns 403; an unknown id or a repost id returns 404. Email activation is not required. Accepts the session cookie or `Authorization: Bearer <key>`; a key can delete only its owner's posts created through the API (those with a `source`), and a post written in a session returns 403. An invalid, expired, or revoked key returns 401, even with a valid session cookie.
- `PATCH /api/posts/:id` → change the text of a post created through the API with `{ "text": "..." }`; needs `Authorization: Bearer <key>`, not the session cookie; any key of the post's owner works. Only the text changes; returns `200` with the post in the shape `POST /api/posts` returns. Text is checked as on create. Requires email activation, but ignores the posting cooldown. Another user's post or a post written in a session returns 403; an unknown id or a repost id returns 404; a missing, invalid, expired, or revoked key returns 401, even with a valid session cookie.
- Every returned post, including the original embedded in a repost, has `replyTo`: the parent's `id` and public `author` (`id`, `handle`, `displayName`), or `null` when the post is not a reply
- `POST /api/posts` → create a session-authenticated post (requires email activation and observes the posting cooldown), or send `{ "text": "note content", "source": "happynotes", "externalId": "12345" }` with `Authorization: Bearer <key>` for an external integration; the source/externalId pair is unique per account, and repeating it returns 409 without creating a post
- `POST /api/posts/:id/reply` → create a reply (requires email activation and observes the posting cooldown); a repost id replies to the original post
- `POST /api/posts/:id/like` / `DELETE /api/posts/:id/like` → like or unlike a post; a repost id acts on the original post
- `POST /api/posts/:id/repost` / `DELETE /api/posts/:id/repost` → repost or unrepost a post; creating a repost requires email activation and observes the posting cooldown; a repost id acts on the original post
- `GET /api/messages` → conversation summaries with participant, last-message metadata, and unread count
- `GET /api/messages/:handle` → the authenticated user's decrypted thread with another user
- `POST /api/messages/:handle` → send an encrypted message to another user by handle (`{ "text": "..." }`)

## Checks

```bash
npm run typecheck   # tsc --noEmit across both workspaces
npm run lint        # eslint (flat config, typescript-eslint)
npm test            # vitest against isolated PostgreSQL schemas
```

CI (`.github/workflows/ci.yml`) runs these on every pull request and on push to
`main`, using a PostgreSQL service after generating the Prisma client, applying
migrations, and running the seed twice.

## Database

The local PostgreSQL service is defined in `docker-compose.yml`. Start it with
`docker compose up -d --wait postgres`, then apply migrations with
`npm exec -w server -- prisma migrate deploy`. The idempotent development seed
is available with `npm run seed -w server`.

The test harness creates and migrates a disposable PostgreSQL schema for each
test file, so `npm test` does not modify the shared development data.
