#!/bin/sh
# Vercel "ignoreCommand": exit 0 skips the deploy, exit 1 builds it.
#
# Skips commits that differ from an already deployed one only in files the
# build never reads. Anything unexpected (no base, failed fetch) builds.
#
# Vercel sets VERCEL_GIT_PREVIOUS_SHA to the branch's last successful deploy.
# It is empty on a branch's first deploy; main stands in for it there.
base="$VERCEL_GIT_PREVIOUS_SHA"
if [ -z "$base" ]; then
  [ "$VERCEL_ENV" = "preview" ] || exit 1
  # The repo is public, so this needs no credentials.
  timeout 20 git fetch --quiet --depth=1 \
    "https://github.com/$VERCEL_GIT_REPO_OWNER/$VERCEL_GIT_REPO_SLUG.git" main || exit 1
  base=FETCH_HEAD
fi

git diff --quiet "$base" HEAD -- . \
  ':(exclude)docs' \
  ':(exclude)tests' \
  ':(exclude)README.md' \
  ':(exclude)AGENTS.md' \
  ':(exclude)CLAUDE.md' \
  ':(exclude)eslint.config.js' \
  ':(exclude)vitest.config.ts' \
  ':(exclude)tsconfig.test.json' || exit 1

echo "Only docs, tests or lint/test config changed since $base; skipping deploy."
