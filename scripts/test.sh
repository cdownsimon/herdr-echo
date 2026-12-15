#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
node_test() {
  node --experimental-default-type=module --experimental-vm-modules --test --test-concurrency=3 "$@"
}
if [[ ${1:-} == --scroll ]]; then
  # Keep each VM-heavy group in a fresh process.
  for prefix in '^[A-F]' '^[G-R]' '^[S-Z]' '^[^A-Z]'; do
    node_test --test-name-pattern="$prefix" tests/perf-manual-scroll.test.mjs
  done
else
  node_test $(find mods tests \( -name '*.test.mjs' -o -name '*.test.cjs' \) ! -name perf-manual-scroll.test.mjs ! -name native-dock.test.mjs | sort)
fi
