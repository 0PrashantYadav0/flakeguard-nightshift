#!/bin/sh
# Runs a shift through the night: keeps a Mac awake, and starts the shift again if its process dies.
# A restarted shift resumes from its checkpoint and keeps its deadline.
# usage: scripts/nightshift.sh --target targets/fleet.json --hours 6.2
cd "$(dirname "$0")/.." || exit 1
if [ -z "$FLAKEGUARD_AWAKE" ] && command -v caffeinate >/dev/null; then
  FLAKEGUARD_AWAKE=1 exec caffeinate -is "$0" "$@"
fi
tries=0
until node src/cli.ts shift "$@"; do
  tries=$((tries + 1))
  [ "$tries" -ge 20 ] && echo "giving up after $tries restarts" >&2 && exit 1
  sleep 5
done
