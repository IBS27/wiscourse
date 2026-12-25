#!/bin/sh
# Agents write bash, but the Bash tool runs the user's login shell. In zsh an
# unmatched glob aborts the command and $VAR is never split into words, so make
# both behave as they do in bash.
[ -n "$CLAUDE_ENV_FILE" ] || exit 0
echo '[ -z "$ZSH_VERSION" ] || setopt no_nomatch sh_word_split' >> "$CLAUDE_ENV_FILE"
