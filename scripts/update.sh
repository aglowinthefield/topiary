#!/usr/bin/env bash
# Keeps a Topiary checkout run with `npm start` (for example under systemd) up to date with its update channel.
#   scripts/update.sh          fetch only. On the release channel (the default) it records origin's latest published
#                              GitHub release (scripts/latest-release.mjs); with TOPIARY_UPDATE_CHANNEL=main it
#                              fetches origin/main. The server shows what that brings in the UI and installs it when
#                              asked, or by itself while no run is active. The update timer runs this.
#   scripts/update.sh install <commit>
#                              fast-forward main to <commit>, npm install, build the UI into dist-next. The server
#                              runs this, then drains active runs and exits so the service manager restarts it on the
#                              new code. The new server moves dist-next over dist, so the old one serves the matching
#                              old UI. When every change is UI-only, the running server moves dist-next over dist at
#                              once and keeps running (see server/updates.ts).
#                              It also runs when only local merges (approved cards) moved main, so the fast-forward
#                              is skipped when main already contains <commit>.
set -euo pipefail
cd "$(dirname "$0")/.."

case ${1:-fetch} in
  fetch)
    if [ "${TOPIARY_UPDATE_CHANNEL:-release}" = main ]; then
      git fetch -q origin main
    else
      node scripts/latest-release.mjs
    fi
    ;;
  install)
    target=${2:?Usage: scripts/update.sh install <commit>}
    if ! git merge-base --is-ancestor "$target" HEAD; then
      git merge --ff-only "$target"
    fi
    npm install --no-audit --no-fund
    rm -rf dist-next dist-next.partial
    npx vite build --outDir dist-next.partial --emptyOutDir
    # The server reads this to tell which commit the UI it serves was built from (server/updates.ts).
    git rev-parse HEAD > dist-next.partial/.build-commit
    mv dist-next.partial dist-next
    ;;
  *) echo "Usage: scripts/update.sh [fetch|install <commit>]" >&2; exit 2 ;;
esac
