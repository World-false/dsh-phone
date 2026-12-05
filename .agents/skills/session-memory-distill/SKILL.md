---
name: session-memory-distill
description: >-
  Use ONLY when the user explicitly asks to distill or summarize session
  memories. Never invoke automatically.
---

# Session Memory Distill

Run only on explicit user request. Write only inside `.agents/memory/` and the `# memory index` block at the top of `AGENTS.md`, and do not perform unrelated work.

## What to Keep

- **`user`**: durable facts about the user's role, environment, or preferences.
- **`feedback`**: reusable collaboration rules from both mistakes and confirmed successes, with **Why:** and **How to apply:**.
- **`project`**: non-obvious decisions, ownership, constraints, or root-cause traps, with absolute `YYYY-MM-DD` dates, **Why:**, and **How to apply:**.
- **`reference`**: external pointers and when to use them.

## What to Skip

- Surface-level code layout, file lists, or git history.
- Raw debug logs or retry traces (keep only the reusable trap or decision).
- **Volatile counts**: do not copy mutable totals (test counts, patch item counts, model counts, line counts) across cards; reference the check command instead if needed.

## Steps

1. **Extract from conversation**: Review the session for durable preferences, corrections, confirmed choices, and non-obvious project context. Create nothing if none occurred.
2. **Read existing cards & index**: Check `.agents/memory/` and `# memory index` in `AGENTS.md` to avoid duplicates and verify every `[[slug-name]]` target exists.
3. **Write cleanly & cross-check**:
   - Update or merge into `.agents/memory/<kebab-case>.md` (under 100 lines, valid `name` / `description` / `metadata.type` / `metadata.updated` frontmatter).
   - Update `# memory index` in `AGENTS.md` (`- [Title](.agents/memory/<file>.md) — <hook <= 150 chars>`, total under 200 lines / 25KB).
   - **Check sibling cards and index hooks**: whenever a card or shared rule changes, scan all other `.agents/memory/*.md` cards and `AGENTS.md` index lines in the same pass—fix stale hooks, resolve contradictions (newer `metadata.updated` wins), and remove superseded entries.
4. **Report**: Conclude with a concise bulleted summary of what was added, updated, merged, or removed.
