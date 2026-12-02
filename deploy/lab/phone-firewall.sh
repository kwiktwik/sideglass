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

ensure() { # table chain rule...  (the rule goes on top when it is missing)
  local table="$1" chain="$2"
  shift 2
  $sudo iptables -t "$table" -C "$chain" "$@" 2>/dev/null || $sudo iptables -t "$table" -I "$chain" 1 "$@"
}
ensure6() { # chain rule...
  local chain="$1"
  shift
  $sudo ip6tables -C "$chain" "$@" 2>/dev/null || $sudo ip6tables -I "$chain" 1 "$@"
}

# Traffic from the phones to anywhere private is dropped before Docker's own rules (DOCKER-USER runs first).
# The subnet itself is inside 172.16.0.0/12, so phone-to-phone traffic is covered too.
for cidr in "${blocked[@]}"; do
  ensure filter DOCKER-USER -s "$subnet" -d "$cidr" -j DROP
done

# Traffic to this host's own addresses does not pass through DOCKER-USER. New connections from a phone die on
# INPUT, but the replies to the host's own connections (adb connect to the published port goes through the
# userland proxy, and its answers arrive on this bridge) must get through. The DROP goes in first so that the
# ACCEPT, inserted on top after it, is evaluated before it.
ensure filter INPUT -i "$bridge" -j DROP
ensure filter INPUT -i "$bridge" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

# IPv6: the phones get none. The network has no IPv6 subnet, so nothing routes out, and the link-local address
# on the bridge (and fc00::/7 such as fd00:ec2::254, fe80::/10) is shut as well: no forwarding from the bridge
# at all, and new connections from it to the host are dropped, which is a superset of V6_BLOCKED in net.ts.
if $sudo ip6tables -S >/dev/null 2>&1; then
  ensure6 INPUT -i "$bridge" -j DROP
  ensure6 INPUT -i "$bridge" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  if $sudo ip6tables -S DOCKER-USER >/dev/null 2>&1; then forward6=DOCKER-USER; else forward6=FORWARD; fi
  ensure6 "$forward6" -i "$bridge" -j DROP
fi
