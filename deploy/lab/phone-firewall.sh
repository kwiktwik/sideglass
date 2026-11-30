#!/usr/bin/env bash
# Egress block for cloud phones (P4-05): the same ranges worker/src/net.ts refuses. A customer's phone
# may reach the public internet (Play, the app's own API) but never the instance metadata service
# (169.254.169.254), the VPC, the lab host itself, or another phone.
#
# It is enforced on the HOST: a --privileged Redroid container can change rules inside its own network
# namespace, but not these. Run as root (or with passwordless sudo). Idempotent: recycle-phone.sh runs it
# before every container, and it only adds a rule that is missing.
set -euo pipefail

network="${PHONE_NETWORK:-sgphones}"
subnet="${PHONE_SUBNET:-172.29.0.0/24}"
bridge="br-${network}"

sudo=""
[[ "$(id -u)" == "0" ]] || sudo="sudo -n"

# Ranges worker/src/net.ts blocks (V4_BLOCKED). Keep the two lists in step.
blocked=(0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24
  192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4)

# A user-defined bridge with a fixed name and subnet, and no traffic between phones.
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --driver bridge --subnet "$subnet" \
    --opt "com.docker.network.bridge.name=$bridge" \
    --opt com.docker.network.bridge.enable_icc=false "$network" >/dev/null
fi

ensure() { # table chain rule...
  local table="$1" chain="$2"
  shift 2
  $sudo iptables -t "$table" -C "$chain" "$@" 2>/dev/null || $sudo iptables -t "$table" -I "$chain" 1 "$@"
}

# Traffic from the phones to anywhere private is dropped before Docker's own rules (DOCKER-USER runs first).
# The subnet itself is inside 172.16.0.0/12, so phone-to-phone traffic is covered too.
for cidr in "${blocked[@]}"; do
  ensure filter DOCKER-USER -s "$subnet" -d "$cidr" -j DROP
done
# Traffic to this host's own addresses does not pass through DOCKER-USER. Drop it on INPUT.
ensure filter INPUT -i "$bridge" -j DROP
