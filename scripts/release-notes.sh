#!/usr/bin/env bash
# Prints the release notes of the version in package.json: its CHANGELOG.md
# section and how to install the VSIX. Exit 1 when the section is missing or empty.
# Usage: scripts/release-notes.sh
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')

# A release page shows every line break, so wrapped list items are joined.
notes=$(awk -v heading="## [$version]" '
  index($0, "## [") == 1 { if (on) exit; on = ($0 == heading); next }
  !on { next }
  /^  +[^ ]/ && !/^ +[-*] / && item != "" { sub(/^ +/, ""); item = item " " $0; next }
  { if (item != "") print item; item = $0; if ($0 == "") print "" }
  END { if (item != "") print item }
' CHANGELOG.md | sed '/./,$!d')
if [ -z "$notes" ]; then
  echo "CHANGELOG.md has no notes under \"## [$version]\"" >&2
  exit 1
fi

cat <<EOF
$notes

**Install:** download \`gon-$version.vsix\` and run \`code --install-extension gon-$version.vsix\`.
EOF
