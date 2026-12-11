#!/usr/bin/env bash
# check-upload.sh DIR... — run before uploading a Playwright report as a workflow artifact.
#
# This repository is public, so its artifacts can be downloaded by any signed-in
# GitHub user. The E2E tests run signed in. A Playwright trace, a video or a
# saved browser state (storageState) of a signed-in test can hold the test
# account's session cookies and tokens, so none of them may be uploaded.
#
# playwright.config.ts already turns traces and videos off. This script is the
# second lock: if such a file is found in a directory about to be uploaded
# (someone turned tracing back on, or passed --trace on in a workflow), it is
# deleted, named in the log, and the step FAILS, so it is never silent.
# The plain failure report (index.html, failure screenshots, page snapshots)
# is left alone and is still uploaded.
set -u

found=0
flag() {
  echo "::error::Session data would have been uploaded as a public artifact and was removed: $1 ($2)"
  rm -rf -- "$1"
  found=1
}

for dir in "$@"; do
  [ -d "$dir" ] || { echo "$dir: not present, nothing to check"; continue; }

  # Trace archives, trace parts and videos, wherever they are in the tree.
  while IFS= read -r -d '' f; do flag "$f" "trace or video file"; done < <(
    find "$dir" -type f \( -name '*.zip' -o -name '*.trace' -o -name '*.network' -o -name '*.stacks' \
      -o -name '*.webm' -o -name '*.mp4' -o -name '*.har' \) -print0)

  # The trace viewer the HTML report bundles when it has traces, and auth-state folders.
  while IFS= read -r -d '' d; do flag "$d" "trace viewer or auth-state folder"; done < <(
    find "$dir" -type d \( -name 'trace' -o -name '.auth' -o -name '.clerk' \) -prune -print0)

  # Saved browser state: a JSON file with both a "cookies" and an "origins" list.
  while IFS= read -r -d '' f; do
    if grep -q '"cookies"' "$f" && grep -q '"origins"' "$f"; then flag "$f" "saved browser state"; fi
  done < <(find "$dir" -type f -name '*.json' -print0)

  echo "$dir: checked"
done

if [ "$found" -ne 0 ]; then
  echo "::error::Traces, videos and saved browser state must not be uploaded from this public repository. See playwright.config.ts."
  exit 1
fi
echo "No trace, video or saved browser state in: $*"
