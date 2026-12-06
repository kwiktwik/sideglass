#!/usr/bin/env bash
# Builds the lab server from the current checkout and switches the live lab to it.
# Run on the lab box by .github/workflows/lab-deploy.yml (self-hosted runner, label sideglass-lab).
#
# Each build goes to /opt/sideglass-releases/<sha>; /opt/sideglass is a symlink to the live one.
# A build that fails changes nothing. If the restarted lab does not answer, the link goes back
# to the previous release and the job fails. The newest 3 releases are kept.
set -euo pipefail

SHA=${GITHUB_SHA:-$(git rev-parse HEAD)}
ROOT=/opt/sideglass-releases
LIVE=/opt/sideglass
REL=$ROOT/$SHA
PNPM=(npx -y pnpm@11)
export ELECTRON_SKIP_BINARY_DOWNLOAD=1 CI=1

sudo mkdir -p "$ROOT" && sudo chown "$(id -u):$(id -g)" "$ROOT"
rm -rf "$REL" && mkdir -p "$REL"
git archive "$SHA" | tar -x -C "$REL"
cd "$REL"
"${PNPM[@]}" install --frozen-lockfile --filter sideglass
"${PNPM[@]}" build

# First run: the hand-deployed folder becomes a release, so there is something to roll back to.
if [ -d "$LIVE" ] && [ ! -L "$LIVE" ]; then
  sudo mv "$LIVE" "$ROOT/manual"
  sudo ln -sfn "$ROOT/manual" "$LIVE"
fi
PREV=$(readlink -f "$LIVE" || true)

switch() { sudo ln -sfn "$1" "$LIVE.new" && sudo mv -T "$LIVE.new" "$LIVE" && sudo systemctl restart sideglass-lab; }
healthy() {
  for _ in $(seq 1 30); do
    code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8790/ || true)
    [ "$code" != 000 ] && systemctl is-active --quiet sideglass-lab && return 0
    sleep 2
  done
  return 1
}

switch "$REL"
if ! healthy; then
  echo "The lab did not come up on $SHA; going back to $PREV" >&2
  [ -n "$PREV" ] && switch "$PREV"
  exit 1
fi
echo "Lab is live on $SHA"

# Keep the newest 3 builds besides the live one and the hand-deployed copy.
cd "$ROOT"
ls -1t | grep -v -x -e manual -e "$SHA" | tail -n +3 | xargs -r rm -rf
