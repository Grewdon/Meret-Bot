#!/usr/bin/env bash
# Runs the poller forever: one check, a pause, repeat.
# Used by the Docker image, and usable directly on a box with Node or Bun installed.
#
#   INTERVAL=120 ./bin/watch.sh              # check every two minutes
#   NODE_BIN=bun STATE=/var/lib/meret/state.json ./bin/watch.sh
set -uo pipefail

INTERVAL="${INTERVAL:-300}"
STATE="${STATE:-state.json}"
NODE_BIN="${NODE_BIN:-node}"

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

stopping=0
child=0
stop() {
  stopping=1
  # Abort the check in flight so a shutdown doesn't wait for the slowest feed.
  [ "$child" -ne 0 ] && kill "$child" 2>/dev/null
  return 0
}
trap stop TERM INT

say() { printf '[watch] %s\n' "$*"; }

case "$STATE" in
  */*) mkdir -p "$(dirname "$STATE")" 2>/dev/null || true ;;
esac

say "checking every ${INTERVAL}s; state in ${STATE}"

while [ "$stopping" -eq 0 ]; do
  "$NODE_BIN" src/index.js --state "$STATE" &
  child=$!
  wait "$child"
  status=$?
  child=0

  [ "$stopping" -eq 0 ] || break

  if [ "$status" -ne 0 ]; then
    say "check exited with status ${status}; the next round will retry"
  fi

  # Sleep in the background so a stop signal interrupts the pause immediately.
  sleep "$INTERVAL" &
  wait $!
done

say "stopped"
