#!/usr/bin/env bash
# Rebuild one cloud phone from a clean Redroid image (P4-05). The lab server runs this after every
# session: SIDEGLASS_CLOUD_RECYCLE="/opt/sideglass/deploy/lab/recycle-phone.sh {slot}".
#
# The container is removed with its anonymous volumes and a new one is started from $REDROID_IMAGE, so
# nothing the last customer installed, signed in to or saved survives. Phone n listens for adb on
# 127.0.0.1:$((BASE_PORT + n)): set SIDEGLASS_PHONE_<n>=usb:127.0.0.1:<that port> for each slot.
# The phones sit on their own bridge whose egress to private ranges is dropped on the host by
# phone-firewall.sh (instance metadata, the VPC, this host, other phones). Needs root or passwordless sudo
# for iptables. Exits non-zero when the new container is not booted, and the lab then keeps the slot out of service.
set -euo pipefail

slot="${1:?usage: recycle-phone.sh <slot>}"
[[ "$slot" =~ ^[0-9]+$ ]] || { echo "slot must be a number" >&2; exit 2; }
image="${REDROID_IMAGE:?set REDROID_IMAGE to the clean Redroid image (pinned by digest)}"
base_port="${BASE_PORT:-5555}"
port=$((base_port + slot))
name="redroid-$slot"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$here/phone-firewall.sh"
network="${PHONE_NETWORK:-sgphones}"

docker rm -f -v "$name" >/dev/null 2>&1 || true
# No volume is mounted: /data lives in the container layer and goes with it.
# Public resolvers only: the VPC resolver is in a blocked range.
docker run -d --name "$name" --privileged --pull never \
  --network "$network" --dns 1.1.1.1 --dns 8.8.8.8 --sysctl net.ipv6.conf.all.disable_ipv6=1 \
  -p "127.0.0.1:$port:5555" "$image" \
  androidboot.redroid_width=720 androidboot.redroid_height=1280 >/dev/null

# Wait for Android to finish booting (up to 2 minutes).
adb connect "127.0.0.1:$port" >/dev/null 2>&1 || true
for _ in $(seq 1 60); do
  if [[ "$(adb -s "127.0.0.1:$port" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
    exit 0
  fi
  sleep 2
  adb connect "127.0.0.1:$port" >/dev/null 2>&1 || true
done
echo "phone $slot did not boot" >&2
exit 1
