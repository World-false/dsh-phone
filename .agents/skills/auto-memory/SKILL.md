---
name: auto-memory
description: >-
  Automatically capture durable user preferences, workflow constraints,
  behavioral corrections, or confirmed approaches into .agents/memory/ and
  sync the # memory index in AGENTS.md.
---

# Auto Memory

Run automatically when the user states a lasting preference, environment constraint, collaboration rule ("don't do X"), or confirms an unusual approach worked ("keep doing Y").

## Steps

1. **Pick the target file** inside `.agents/memory/`:
   - `user` (role, OS, tools, habits) → `user-profile.md`
   - `feedback` (collaboration rules, pitfalls, validated choices) → `feedback-development-rules.md` or a focused `feedback-<topic>.md`. Include **Why:** and **How to apply:**.
2. **Edit in-place**:
   - Merge into existing bullets instead of appending duplicates; refresh `metadata.updated` (`YYYY-MM-DD`); keep each card under 100 lines.
   - Link only existing `[[slug-name]]` cards.
   - Do not store volatile numbers (test totals, line counts, item counts) or ephemeral task traces.
3. **Sync index and sibling cards**:
   - Update the matching single-line entry (`<= 150 chars`) under `# memory index` at the top of `AGENTS.md`.
   - If the update changes a shared rule or status, scan other `.agents/memory/*.md` cards and fix any contradicting lines in the same pass.
