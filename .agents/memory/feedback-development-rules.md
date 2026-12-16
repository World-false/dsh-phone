---
name: feedback-development-rules
description: Reusable collaboration rules and development boundaries
metadata:
  type: feedback
  updated: 2026-11-14
---

- **Strict workspace isolation**: Never read, list, search, or modify sibling directories outside this repo root (`G:\DSH 插件开发\dsh-phone`), including the old backups `phone` and `_legacy-dsh-phone-workspace-2026-12-14`.
- **Ask instead of guessing**: When goal or scope is unclear, offer 2-3 options with a recommendation.
- **Minimal diffs**: Change only what was asked; avoid unsolicited refactoring or modifying files owned by another swarm worker.
- **Focused verification**: Test what changed; run `npm test` (using Node 24 quoted globs like `"tests/**/*.test.js"`) after edits.
- **Record wins and mistakes**: Keep both corrections ("don't do X") and confirmed choices ("keep doing Y").

**Why:** Keeps changes predictable, avoids cross-repo contamination, and prevents parallel agent file conflicts.
**How to apply:** Check before proposing edits, touching files, or handling ambiguous requests.
