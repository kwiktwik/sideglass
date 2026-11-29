# Security policy

Sideglass intercepts TLS, roots an emulator, installs a CA certificate on phones, runs Frida in
apps, and serves MCP and a lab server. Bugs in those parts can expose real traffic, so please
report them privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:
**[Report a vulnerability](https://github.com/kwiktwik/sideglass/security/advisories/new)**
(Security tab → Report a vulnerability). Please do not open a public issue or pull request for a
security problem.

Include what you found, how to reproduce it, the version or commit, your OS and which phone mode
you used. Leave out real captures, tokens and personal data; a minimal reproduction is enough.

We aim to acknowledge a report within 3 working days and to agree on a fix and disclosure date
with you. We are happy to credit you in the advisory and the changelog.

## Supported versions

Only the latest release and `main` receive security fixes while Sideglass is at 0.x.

## In scope

- The desktop app and the lab server (`pnpm lab`), including the MCP endpoint and its token,
  lab sign-in and cookies, uploads and downloads.
- The generated CA and its private key, and how it is installed on and removed from phones.
- The Sideglass Audit Android app, including Upload to lab.
- Downloads Sideglass makes at runtime (Android SDK, Magisk, Frida, scrcpy, jadx, apktool) and how
  they are pinned and checked.
- Secrets Sideglass stores: the Sideglass Cloud account token (`account.json`), network-exit settings, Audit lab credentials.

## Out of scope

- Using Sideglass as intended on an app you are allowed to test: seeing that app's traffic,
  unpinning it, or changing its local integrity verdicts is the purpose of the tool.
- Vulnerabilities in the apps you inspect with Sideglass. Report those to the app's developer.
- The emulator, Magisk, Frida or other upstream projects themselves. Report those upstream,
  and tell us if Sideglass should change how it uses them.
- Anything that needs an attacker who already controls your user account on the computer.

## What to know when you run it

- The CA private key lives in the Electron user-data folder. Anyone with it can intercept traffic
  from a phone that trusts it. Do not share that folder.
- MCP listens on `127.0.0.1` only, with a bearer token. Set `SIDEGLASS_MCP=0` to turn it off.
- Keep the lab server on `127.0.0.1` and publish it through an authenticated tunnel such as
  Cloudflare Access, as described in the README.
- Captures, HAR exports and saved sessions can contain passwords, cookies and tokens.
