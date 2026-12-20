#!/bin/bash
# What launchd starts (dev.greenroom.ingest, see docs/running-on-the-mini.md): bring the
# service clone up to date with origin/main, then run greenroom_ingest.daily. Any arguments
# (--profile greenroom-ingest from the plist, or --dry-run) are passed on to daily.py.
#
# Only ever fast-forwards. A clone that is on another branch, has local changes or has moved
# away from origin/main is left alone and run as it is, with a warning in the log.
set -uo pipefail

# Everything happens inside main(), called on the last line. bash reads a script bit by bit as
# it runs it, and the `git merge` below can rewrite this very file; a function is read whole
# before it starts, and `exec` at the end means bash never reads past it.
main() {
  local clone
  clone=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd) || exit 1
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') starting in $clone"
  update "$clone"
  cd "$clone/agents/ingest" || exit 1
  # Installs exactly what uv.lock says; quick when nothing changed.
  if ! uv sync --frozen --quiet; then
    echo "warning: uv sync failed; running with the packages already installed"
  fi
  exec .venv/bin/python -m greenroom_ingest.daily "$@"
}

update() {
  local clone=$1 branch
  branch=$(git -C "$clone" symbolic-ref --short -q HEAD)
  if [[ $branch != main ]]; then
    echo "warning: not updated: the clone is on '${branch:-a detached HEAD}', not main"
    return
  fi
  if [[ -n $(git -C "$clone" status --porcelain --untracked-files=no) ]]; then
    echo "warning: not updated: the clone has local changes"
    return
  fi
  if ! git -C "$clone" fetch --quiet origin main; then
    echo "warning: not updated: git fetch failed"
    return
  fi
  if ! git -C "$clone" merge --ff-only --quiet origin/main; then
    echo "warning: not updated: main can't be fast-forwarded to origin/main"
    return
  fi
  echo "at $(git -C "$clone" log -1 --format='%h %s')"
}

main "$@"
