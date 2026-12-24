#!/usr/bin/env bash
# Runs `gon check --json <directory>` (the extension's own call, with fixtures/ as
# the workspace) on every fixture package listed in expected-fixtures.txt and
# compares the exit code, the per-code counts and the count of Go errors on stderr
# (GO), and that stdout is a Protocol v1 envelope.
# Usage: scripts/check-fixtures.sh [gon]
set -u
gon=${1:-gon}
root=$(cd "$(dirname "$0")/.." && pwd)
fail=0
n=0
err=$(mktemp)
trap 'rm -f "$err"' EXIT
while IFS='|' read -r dir want_exit want_codes; do
  case "$dir" in ''|\#*) continue ;; esac
  dir=$(echo "$dir" | xargs)
  want_exit=$(echo "$want_exit" | xargs); want_codes=$(echo "$want_codes" | xargs)

  out=$(cd "$root/fixtures" && $gon check --json "$root/$dir" 2>"$err")
  got_exit=$?
  got_codes=$(printf '%s\n' "$out" | grep -o '"code":"G[NW][0-9]*"' | sed 's/"code":"//; s/"//' \
    | sort | uniq -c | awk '{printf "%s%s=%s", (NR>1?" ":""), $2, $1}')
  # The form that src/goerrors.ts reads: a position in the package's directory.
  go_errors=$(grep -c "^gon: Go type error: $root/$dir/[^/:]*\.go:[0-9]*:[0-9]*: " "$err")
  [ "$go_errors" = 0 ] || got_codes="${got_codes:+$got_codes }GO=$go_errors"
  envelope=ok
  printf '%s' "$out" | grep -q '^{"schemaVersion":1,"diagnostics":\[' || envelope=BAD
  n=$((n+1))
  if [ "$got_exit" != "$want_exit" ] || [ "$got_codes" != "$want_codes" ] || [ "$envelope" != ok ]; then
    echo "FAIL $dir"
    echo "  want: exit $want_exit  [$want_codes]"
    echo "  got:  exit $got_exit  [$got_codes]  envelope=$envelope"
    fail=1
  else
    echo "ok   $dir: exit $got_exit [$got_codes]"
  fi
done < "$root/expected-fixtures.txt"

echo "$n fixtures checked"
exit $fail
