#!/usr/bin/env bash
# Vercel "Ignored Build Step": exit 0 skips the build, anything else builds.
# Skips preview builds whose only changes since the last deployed commit are
# files the build never reads (tests, docs, markdown). Every uncertain case
# (production, first build of a branch, missing history, git error) builds.
[ "$VERCEL_ENV" = "production" ] && exit 1
[ -z "$VERCEL_GIT_PREVIOUS_SHA" ] && exit 1
git cat-file -e "$VERCEL_GIT_PREVIOUS_SHA^{commit}" 2>/dev/null || exit 1
git diff --quiet "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- . \
  ':(exclude)tests' ':(exclude)docs' ':(exclude)*.md' \
  ':(exclude)vitest.config.ts' ':(exclude)tsconfig.test.json' || exit 1
echo "Only tests/docs changed since $VERCEL_GIT_PREVIOUS_SHA; skipping build."
exit 0
