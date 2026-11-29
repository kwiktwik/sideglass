# Sideglass Cloud sign-in

Signing in is optional. Every local feature works with no account and no network, and nothing in
the app waits for or asks for a sign-in. It only exists for cloud features.

Settings → Sideglass Cloud → **Sign in…** opens your browser at the cloud's approval page and shows a
short code. Check that the browser shows the same code, approve, and Sideglass is signed in.

- The token is saved in `account.json` in the app's data folder, encrypted with the OS keychain
  (Electron `safeStorage`), the same way the API Watcher token is. Without a keychain it is saved
  as plain text in a file only you can read (mode 0600), and Settings says so.
- The token never goes to the window; only the main process holds it.
- **Sign out** deletes the token on this computer first, then revokes it on the server. If the
  server cannot be reached, you are still signed out here; the token is kept (encrypted) only so
  Sideglass can revoke it the next time it opens, and is never used again.

Builds made without `SIDEGLASS_CLOUD_URL` have no sign-in at all. Setting `SIDEGLASS_CLOUD_URL` when
running the app overrides the built-in URL (https, or `http://localhost` for development). The lab
server (`pnpm lab`) has no sign-in.

## Wire contract

The OAuth 2.0 device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) and
token revocation ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)). Requests are `POST` with an
`application/x-www-form-urlencoded` body; responses are JSON. Sideglass never follows redirects on
these calls. `client_id` is always `sideglass-desktop` (a public client, no secret).

### `POST /v1/oauth/device/code`

Request: `client_id`, `device_name` (e.g. `Sideglass on MacBook`, to show on the approval page).

`200`:

```json
{
  "device_code": "…",
  "user_code": "WDJB-MJHT",
  "verification_uri": "https://<cloud>/device",
  "verification_uri_complete": "https://<cloud>/device?user_code=WDJB-MJHT",
  "expires_in": 600,
  "interval": 5
}
```

Both URIs must be on the cloud's own origin, or Sideglass refuses them. `interval` defaults to 5;
`expires_in` is capped at 30 minutes.

### `POST /v1/oauth/token`

Request: `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id`.

While waiting, `400` with `{"error": "authorization_pending"}`, or `{"error": "slow_down"}` (Sideglass
adds 5 s to its interval). Ends with `access_denied` or `expired_token`, or:

```json
{
  "access_token": "…",
  "token_type": "Bearer",
  "user": { "email": "a@example.com", "name": "A" },
  "workspace": { "id": "ws_…", "name": "Personal" }
}
```

`user.email` is required; `workspace` is the account's default workspace. The token is sent as
`Authorization: Bearer <token>` on cloud API calls.

### `POST /v1/oauth/revoke`

Request: `token`, `token_type_hint=access_token`, `client_id`. Answers `200` whether or not the
token was known (RFC 7009 §2.2). Sideglass retries later only on a network failure, `429` or `5xx`.
