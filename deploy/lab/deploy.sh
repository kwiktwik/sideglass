#!/usr/bin/env bash
# Builds the lab server from the current checkout and switches the live lab to it.
# Run on the lab box by .github/workflows/lab-deploy.yml (self-hosted runner, label sideglass-lab).
#
# Each run builds into a new folder, /opt/sideglass-releases/<time>-<sha>; /opt/sideglass is a
# symlink to the live one. A build that fails changes nothing and removes its folder. If the
# restart fails or the lab does not answer /healthz, the link goes back to the previous release,
# the new folder is removed and the job fails. Besides the live release and the hand-deployed copy, the newest 3 are kept.
set -euo pipefail

SHA=${GITHUB_SHA:-$(git rev-parse HEAD)}
ROOT=${SIDEGLASS_RELEASES:-/opt/sideglass-releases}
LIVE=${SIDEGLASS_LIVE:-/opt/sideglass}
HEALTH_URL=${SIDEGLASS_HEALTH_URL:-http://127.0.0.1:8790/healthz}
KEEP=3
# A new folder for every run, so a re-run of the live commit never builds inside the live tree.
REL=$ROOT/$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}
PNPM=(npx -y pnpm@11)
export ELECTRON_SKIP_BINARY_DOWNLOAD=1 CI=1

sudo mkdir -p "$ROOT" && sudo chown "$(id -u):$(id -g)" "$ROOT"
mkdir "$REL"
trap 'rm -rf "$REL"' EXIT # until the build has succeeded
git archive "$SHA" | tar -x -C "$REL"
# The whole workspace: pnpm links every workspace package even with --filter.
(cd "$REL" && "${PNPM[@]}" install --frozen-lockfile && "${PNPM[@]}" build)
trap - EXIT

# First run: the hand-deployed folder becomes a release, so there is something to roll back to.
if [ -d "$LIVE" ] && [ ! -L "$LIVE" ]; then
  sudo mv "$LIVE" "$ROOT/manual"
  sudo ln -sfn "$ROOT/manual" "$LIVE"
fi
PREV=
if [ -L "$LIVE" ]; then PREV=$(readlink -f "$LIVE" || true); fi

switch() { sudo ln -sfn "$1" "$LIVE.new" && sudo mv -T "$LIVE.new" "$LIVE" && sudo systemctl restart sideglass-lab; }
healthy() {
  for _ in $(seq 1 30); do
    systemctl is-active --quiet sideglass-lab && curl --max-time 2 -fsS -o /dev/null "$HEALTH_URL" && return 0
    sleep 2
  done
  return 1
}

# Inside `if`, a failed restart does not stop the script, so it still reaches the rollback.
if ! switch "$REL" || ! healthy; then
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then
    echo "The lab did not come up on $SHA; going back to $PREV" >&2
    switch "$PREV" || echo "Could not go back to $PREV" >&2
  else
    echo "The lab did not come up on $SHA, and there is no previous release to go back to" >&2
  fi
  # A release that never came up is not one to keep or roll back to.
  if [ "$(readlink -f "$LIVE" || true)" != "$REL" ]; then rm -rf "$REL"; fi
  exit 1
fi
echo "Lab is live on $SHA ($REL)"

# Drop old builds. Nothing to drop is not an error.
ls -1t "$ROOT" | { grep -v -x -e manual -e "$(basename "$REL")" || true; } | tail -n +$((KEEP + 1)) |
  while IFS= read -r old; do rm -rf "${ROOT:?}/$old"; done
