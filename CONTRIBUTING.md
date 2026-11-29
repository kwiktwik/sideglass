# Contributing to Sideglass

Thanks for helping. Sideglass shows every API call an Android app makes, next to the live phone.
It is meant for apps you build or are allowed to test, and contributions should keep it that way.

## Getting set up

Follow **Run it** in the [README](README.md): Node 24.15+, pnpm 11, then

```bash
pnpm install
pnpm dev
```

Useful while working:

| Command | What it does |
|---|---|
| `pnpm dev` | The desktop app with hot reload |
| `pnpm test` | Unit tests (`node --test` through `tsx`) |
| `pnpm typecheck` | `tsc -p .` |
| `pnpm build` | Production build into `out/` |
| `pnpm smoke` | Headless end-to-end check: boots the virtual phone, trusts the CA, expects `example.com` captured. Needs an SDK and virtualisation, and roots the phone it uses |
| `pnpm lab` | The lab server, after `pnpm build` |
| `cd android && ./gradlew test` | Tests for Sideglass Audit, the Android app |

CI runs `pnpm test`, `tsc --noEmit` and `pnpm build` on every push and pull request. Please run
them before opening a pull request.

## Where things are

- `src/main/` Electron main process: setup, emulator, proxy, certificate, hooks, MCP.
- `src/renderer/src/` React UI.
- `src/server/` the lab server (same engine, no Electron).
- `scripts/` headless checks and the Frida hook host (runs under system Node). `readme-shots.mts`
  remakes the README images in `docs/images/`.
- `android/` Sideglass Audit, the on-phone capture app.
- `TODO.md` the handoff notes, open checks and the project rules.

## Pull requests

- One change per pull request, on a branch off `main`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org):
  `feat(scope): …`, `fix(scope): …`, `docs: …`, `test: …`, `chore: …`.
- Add or update tests for behaviour you change. Most modules have a `*.test.ts` next to them.
- Update the README when a user-visible feature or limit changes, and add a line under
  `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- Say in the description what you ran: unit tests only, or also a real phone or emulator, and which.
  Much of Sideglass only shows its bugs on a device, so this matters.

## Project rules

These come from section 5 of [TODO.md](TODO.md) and are not negotiable:

- Never copy code from third-party apps. Use only open-source code whose licence allows it,
  with attribution. AGPL code (for example the HTTP Toolkit Frida scripts) is not included.
- Don't bundle Google's emulator or system images, Magisk, Frida, scrcpy, jadx or apktool;
  download them on the user's machine at runtime, pinned and checked where possible.
- No third-party APK mirror sites and no unofficial Google Play download APIs. Apps come from
  F-Droid, the user's own Play account, their USB phone, or an APK file.
- Describe the tool as being for apps you build or are allowed to test.
- Never commit captures, HAR files, APKs, keys, keystores or `.env` files (see `.gitignore`).

## Dependencies

New npm packages should be at least two weeks old, pinned in `pnpm-lock.yaml`, and under a licence
compatible with Apache-2.0. If a package needs an install script, add it to `allowBuilds` and
`onlyBuiltDependencies` in `pnpm-workspace.yaml` and say why in the pull request.

## Reporting bugs and asking for features

Use the issue templates. For a bug, include your OS, the Sideglass version or commit, which phone
you chose (virtual, another emulator, USB, rooted device over adb) and the setup step that failed.
The setup log and `sideglass.log` in the Electron user-data folder help most. Remove tokens,
cookies and personal data from anything you paste.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Licence

By contributing you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE), the same as the rest of the project.
