#!/usr/bin/env bash
# Checks and builds the program, then refreshes the committed IDL.
set -euo pipefail
cd "$(dirname "$0")/.."
qora check main.qora
# Qora generates a crate without a lockfile, so a clean build would pick up newly
# published dependencies and change the binary. Pin the versions that were deployed.
mkdir -p build/generated
cp program.Cargo.lock build/generated/Cargo.lock
qora build main.qora --release
cmp program.Cargo.lock build/generated/Cargo.lock || { echo "cargo changed the pinned lockfile" >&2; exit 1; }
cp build/program.idl.json idl/yufti.json
sha256sum build/program.so
