# memory index
- [Development rules](.agents/memory/feedback-development-rules.md) — Minimal diffs, strict workspace isolation, focused checks
- [Project core rules](.agents/memory/project-core-rules.md) — Zero deps, plaintext, cutoffs, 13-category permissions, data safety
- [User profile](.agents/memory/user-profile.md) — Windows Node 24 environment, plain Chinese docs, workflow habits

---

## Memory Rules

- **Read on demand**: When a task touches an indexed topic, read `.agents/memory/<file>.md` before deciding.
- **Check live files**: Never trust remembered paths, flags, or symbols without checking the workspace first.
- **Follow `[[wikilinks]]`**: Related cards link via `[[slug-name]]`.
- **Skills**: `auto-memory` runs automatically on preferences/feedback; `session-memory-distill` runs only when the user asks.

---

## Gentle Nudge

After non-trivial debugging or key decisions, append this single line:
`💡 A significant debugging/milestone experience was recorded. Would you like to run [session-memory-distill] to save it?`

---

# Project Guidelines & Rules

1. **Workspace Boundary**: Work strictly inside `G:\DSH 插件开发\phone`. Never read, list, search, or modify `G:\DSH 插件开发\dsh-phone` or any sibling directory.
2. **Zero Dependencies & Plaintext**: No third-party runtime/dev npm packages (`dependencies: {}`, `devDependencies: {}`). Use Node >= 22 built-ins and native browser ESM. Source code must remain plain and un-obfuscated.
3. **Human-Readable Docs**: Write documentation and UI copy in plain, colloquial Chinese ("人话味重、通人性"), avoiding stiff buzzwords.
4. **Architecture & Permissions**: DSH Phone is the sole unified bridge; apps never touch DSH internals (`adapters/dsh-host-adapter.js` only). Enforce the 13-category 3-tier permission model (`config/permissions.catalog.json`), 3-level accordion UI, manifest-scoped hot toggles, and `promptAfterDeny`.
5. **Explicit Cutoffs**: Never add author tamper-proof signature checks, online update checks, or an app store/marketplace.
6. **File Ownership**: Respect the parallel module boundaries in `docs/架构与接口设计.md` (§2.1 & §2.2).
