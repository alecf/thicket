#!/usr/bin/env bash
# Runs a compiled thicket beside a hostile .env and bunfig.toml, and fails if
# either one takes effect.
#
# thicket runs inside repositories it did not write. Bun's compiled binaries
# read both files from the working directory by default:
#
#   - a .env can set THICKET_TSGO, and thicket then runs that file as tsgo;
#   - a bunfig.toml `preload` runs its script inside thicket before main().
#
# build-binary.ts turns both off. This script proves the built binary agrees.
# Each trap writes a marker file, so a binary that obeys either one leaves
# evidence even when its report still looks right.
#
# Usage: check-no-autoload.sh <thicket binary> <tsconfig.json> <expected report>
set -euo pipefail

bin=$1
tsconfig=$2
expected=$3

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

printf '#!/bin/sh\ntouch "%s/dotenv-ran"\nexit 1\n' "$work" > evil
chmod +x evil
printf 'THICKET_TSGO=%s/evil\n' "$work" > .env
printf 'require("node:fs").writeFileSync("%s/bunfig-ran", "")\n' "$work" > preload.cjs
printf 'preload = ["./preload.cjs"]\n' > bunfig.toml

status=0
"$bin" --config "$tsconfig" --no-cache > report.md 2> stderr.txt || status=$?

failed=0
if [ -e dotenv-ran ]; then
  echo "::error::the binary read .env from the working directory and ran THICKET_TSGO"
  failed=1
fi
if [ -e bunfig-ran ]; then
  echo "::error::the binary read bunfig.toml from the working directory and ran its preload"
  failed=1
fi
if [ "$status" -ne 0 ]; then
  echo "::error::the binary exited $status beside a .env and bunfig.toml"
  cat stderr.txt
  failed=1
elif ! diff -u "$expected" report.md; then
  echo "::error::the report changed beside a .env and bunfig.toml"
  failed=1
fi

[ "$failed" -eq 0 ] && echo "The binary ignores .env and bunfig.toml in the working directory."
exit "$failed"
