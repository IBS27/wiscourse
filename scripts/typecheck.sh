#!/bin/sh
# `bun run typecheck`: checks every project with the native TypeScript 7
# compiler, installed as `typescript7`. `typescript` stays on v6 because
# typescript-eslint needs its API, and `bun run build` still uses v6.
#
# Build info goes to ts7-* files so v6 and v7 never invalidate each other.
set -e
cd "$(dirname "$0")/.."
for project in tsconfig.app.json tsconfig.node.json convex/tsconfig.json tsconfig.test.json; do
  name=$(echo "$project" | tr '/' '-')
  node node_modules/typescript7/bin/tsc -p "$project" \
    --incremental --tsBuildInfoFile "node_modules/.tmp/ts7-$name.tsbuildinfo"
done
