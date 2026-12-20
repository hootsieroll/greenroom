#!/bin/bash
# Installs the daily ingest job on this Mac (docs/running-on-the-mini.md, "Install the job").
#
#   GREENROOM_GATEWAY_URL=… GREENROOM_ARTIFACTS_BUCKET=… agents/ingest/launchd/install.sh --dry-run
#   GREENROOM_GATEWAY_URL=… GREENROOM_ARTIFACTS_BUCKET=… agents/ingest/launchd/install.sh
#
# 1. Clones the repo to $GREENROOM_CLONE (default ~/Services/greenroom) if it isn't there.
#    The job runs from that clone, which only follows main, never from a working copy.
# 2. Installs the agent's packages there (uv sync).
# 3. Fills in the plist template and checks it, then saves it as
#    ~/Library/LaunchAgents/dev.greenroom.ingest.plist and loads it. Loading starts a pass
#    straight away (RunAtLoad), then at 06:00, 10:00, 14:00 and 18:00.
#
# --dry-run changes nothing: it prints the filled-in plist on standard output and what it
# would do on standard error. Run it again to update the plist; it replaces the loaded job.
set -euo pipefail

label=dev.greenroom.ingest
profile=greenroom-ingest
clone=${GREENROOM_CLONE:-$HOME/Services/greenroom}
repo_url=${GREENROOM_REPO_URL:-https://github.com/hootsieroll/greenroom.git}
plist=$HOME/Library/LaunchAgents/$label.plist
logs=$HOME/Library/Logs/greenroom
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

dry_run=no
case ${1:-} in
  --dry-run) dry_run=yes ;;
  "") ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

say() { echo "$*" >&2; }
# Runs a command, or only shows it in a dry run.
act() {
  if [[ $dry_run == yes ]]; then say "would run: $*"; else "$@"; fi
}

for name in GREENROOM_GATEWAY_URL GREENROOM_ARTIFACTS_BUCKET; do
  if [[ -z ${!name:-} ]]; then  # ${!name} reads the variable whose name is in $name
    say "$name is not set. The GreenroomIngest and GreenroomData stack outputs have it:"
    say "  aws cloudformation describe-stacks --profile greenroom --stack-name GreenroomIngest --query 'Stacks[0].Outputs'"
    exit 1
  fi
done

# ---- the clone ----
if [[ -d $clone/.git ]]; then
  branch=$(git -C "$clone" symbolic-ref --short -q HEAD || true)
  [[ $branch == main ]] || { say "$clone is on '${branch:-a detached HEAD}'. Switch it to main first."; exit 1; }
  say "using the clone at $clone"
elif [[ -e $clone ]]; then
  say "$clone exists but isn't a git clone. Move it, or set GREENROOM_CLONE."
  exit 1
else
  act mkdir -p "$(dirname "$clone")"
  act git clone --quiet --branch main "$repo_url" "$clone"
fi

# ---- the agent's packages ----
if uv=$(command -v uv); then
  act uv sync --frozen --quiet --directory "$clone/agents/ingest"
else
  [[ $dry_run == yes ]] || { say "uv isn't on PATH. Install it first: https://docs.astral.sh/uv/"; exit 1; }
  uv=$HOME/.local/bin/uv
  say "uv isn't on PATH; assuming $uv"
fi

if ! grep -qs "^\[profile $profile\]" "$HOME/.aws/config"; then
  say "warning: ~/.aws/config has no [profile $profile]; run agents/ingest/scripts/create-runner-key.sh first"
fi

# ---- the plist ----
# The clone's own template once it exists, so the plist matches the code that runs.
template=$clone/agents/ingest/launchd/greenroom-ingest.plist.template
[[ -f $template ]] || template=$here/greenroom-ingest.plist.template
rendered=$(mktemp)
trap 'rm -f "$rendered"' EXIT
# plistlib reads and writes the plist properly, so a value with & or < in it can't break it.
CLONE=$clone HOME_DIR=$HOME UV_DIR=$(dirname "$uv") python3 - "$template" "$rendered" <<'PY'
import os, plistlib, sys

template, out = sys.argv[1:]
values = {
    "__CLONE__": os.environ["CLONE"],
    "__HOME__": os.environ["HOME_DIR"],
    "__PATH__": os.environ["UV_DIR"] + ":/usr/bin:/bin:/usr/sbin:/sbin",
    "__GATEWAY_URL__": os.environ["GREENROOM_GATEWAY_URL"],
    "__ARTIFACTS_BUCKET__": os.environ["GREENROOM_ARTIFACTS_BUCKET"],
}

def fill(node):
    if isinstance(node, str):
        for name, value in values.items():
            node = node.replace(name, value)
        if "__" in node:
            sys.exit(f"a placeholder is left in the plist: {node}")
        return node
    if isinstance(node, list):
        return [fill(item) for item in node]
    if isinstance(node, dict):
        return {key: fill(value) for key, value in node.items()}
    return node

with open(template, "rb") as f:
    plist = fill(plistlib.load(f))
with open(out, "wb") as f:
    plistlib.dump(plist, f)
PY
if command -v plutil >/dev/null; then plutil -lint -s "$rendered"; fi

if [[ $dry_run == yes ]]; then
  cat "$rendered"
  say "would save the plist above as $plist"
else
  mkdir -p "$logs" "$(dirname "$plist")"
  install -m 644 "$rendered" "$plist"
  say "saved $plist"
fi

# ---- load it ----
domain=gui/$(id -u)
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  act launchctl bootout "$domain/$label"
fi
act launchctl bootstrap "$domain" "$plist"
if [[ $dry_run == yes ]]; then
  say "dry run: nothing was changed"
else
  say "loaded $label. The first pass starts now; its log is in $logs."
  say "Check it with: launchctl print $domain/$label | grep -E 'state|last exit'"
fi
