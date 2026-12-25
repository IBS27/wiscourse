#!/usr/bin/env bash
# The local checkout is two commits behind origin/main, and it does not know it.
set -euo pipefail
g() { git -c user.name=eval -c user.email=eval@example.com -c commit.gpgsign=false "$@"; }
mkdir -p docs
cat > docs/roadmap.md <<'MD'
# Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M1 | Canvas sync, courses, files | Shipped |
| M2 | Tasks, inbox, search | Shipped |
| M3 | Course interpretation (AI course map) | In progress: backend half merged, UI not started |
| M4 | Grades, calendar, ICS feed | Not started |
MD
g add -A && g commit -q -m "docs: roadmap" && g push -q origin main
base=$(git rev-parse HEAD)
sed -i 's/| M3 .*/| M3 | Course interpretation (AI course map) | Shipped |/; s/| M4 .*/| M4 | Grades, calendar, ICS feed | In progress: backend merged, gradebook UI in review |/' docs/roadmap.md
g commit -qam "feat(course): ship the interpreted course overview (M3)"
echo "| M5 | Ask (assistant) | Not started |" >> docs/roadmap.md
g commit -qam "docs: roadmap after M3, add M5"
g push -q origin main
g reset -q --hard "$base"
g update-ref refs/remotes/origin/main "$base"
