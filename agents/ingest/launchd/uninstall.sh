#!/bin/bash
# Stops and removes the daily ingest job. Leaves the clone, the logs and the AWS key alone.
#
#   agents/ingest/launchd/uninstall.sh [--dry-run]
set -euo pipefail

label=dev.greenroom.ingest
plist=$HOME/Library/LaunchAgents/$label.plist
domain=gui/$(id -u)

dry_run=no
case ${1:-} in
  --dry-run) dry_run=yes ;;
  "") ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac
act() {
  if [[ $dry_run == yes ]]; then echo "would run: $*"; else "$@"; fi
}

if launchctl print "$domain/$label" >/dev/null 2>&1; then
  act launchctl bootout "$domain/$label"
else
  echo "$label isn't loaded"
fi
if [[ -f $plist ]]; then act rm "$plist"; else echo "there is no $plist"; fi
echo "Left in place: the clone (~/Services/greenroom), the logs (~/Library/Logs/greenroom)" \
  "and the Keychain item greenroom-ingest-aws. To stop the key too, disable it in IAM."
