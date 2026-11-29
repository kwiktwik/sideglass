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

## Your plan

Signed in, Settings → Sideglass Cloud also shows the workspace's plan, a bar for each limit (for
example Watches: 3 of 50), and **Manage plan**, which opens the cloud's plan and billing page in the
browser. Sideglass reads the plan when you sign in, when it opens, and when you open Settings (at
most every 30 s; **Refresh** reads it now).

The last plan read is saved in `account.json` with the time it was read. Offline, Settings shows that
plan and says when it was read. The limits are only drawn here: Sideglass Cloud enforces them on its
own endpoints, and nothing on this computer is ever limited by them.

If the cloud answers `401` (the token was revoked on the web, say), Sideglass forgets the token and
shows the account as signed out.

Builds made without `SIDEGLASS_CLOUD_URL` have no sign-in at all. Setting `SIDEGLASS_CLOUD_URL` when
running the app overrides the built-in URL (https, or `http://localhost` for development). The lab
server (`pnpm lab`) has no sign-in.

## Upgrade prompts

Sideglass mentions a paid Sideglass Cloud feature in three places, each in one sentence:

| Where | Prompt |
| --- | --- |
| Requests → a request → **Watch…** | Hosted watches: the cloud runs your watches, with no Worker of your own. |
| The device menu in the top bar | **Cloud phone (Sideglass Cloud)…**, an entry that opens the prompt; it is not a device and never changes the session. |
| Requests → **Save…** | Share link: a private link teammates open in the browser. |

- **See plans** opens the cloud's `/pricing` page when signed out, and the plan and billing page
  (`manage_url`) when signed in.
- **Don't show again** hides that prompt for good. It is saved in `settings.json`
  (`upsellsDismissed`), so it survives restarts and changing phones.
- A prompt never blocks or delays anything: Watch, the device menu and Save work exactly the same
  next to it.
- No prompts in builds without a cloud, on the lab server, or for a workspace on a paid plan. Signed
  in, they wait until the plan is read, so someone who pays never sees one; only plan `free` gets
  them.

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

### `GET /v1/entitlements`

`Authorization: Bearer <token>`. The plan, limits and usage of the token's workspace (PRD P2-04):

```json
{
  "workspace": { "id": "ws_…", "name": "Personal" },
  "plan": {
    "id": "pro",
    "name": "Pro",
    "status": "active",
    "renews_at": "2026-12-29T00:00:00Z",
    "ends_at": null,
    "grace_until": null
  },
  "limits": [
    { "key": "watches_max", "label": "Watches", "used": 3, "limit": 50 },
    { "key": "seats_max", "label": "Seats", "used": 1, "limit": null }
  ],
  "manage_url": "https://<cloud>/billing"
}
```

- `plan.id` is required; `name` falls back to it. `status` is one of `active`, `trialing`,
  `past_due` or `canceled`; the dates are ISO 8601 and optional. Settings shows `grace_until` for
  `past_due`, then `ends_at` (cancelled, access until then), then `renews_at`.
- `limits` are drawn in the order given. `limit: null` means no limit; `used` above `limit` (after a
  downgrade) is drawn in red. Rows with no `key` or numbers Sideglass cannot read are skipped.
- `manage_url` must be on the cloud's own origin; otherwise, or when missing, Sideglass opens
  `/billing` on the cloud.
- `401` ends the sign-in on this computer. Anything else that is not `200` keeps the last plan.
