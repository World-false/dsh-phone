# memory index
<!-- memory-index:start -->
- [Development rules](.agents/memory/feedback-development-rules.md) — Minimal diffs, strict workspace isolation, focused checks
- [Project core rules](.agents/memory/project-core-rules.md) — Zero deps, plaintext, cutoffs, 13-category permissions, data safety
- [User profile](.agents/memory/user-profile.md) — Windows Node 24 environment, plain Chinese docs, workflow habits
<!-- memory-index:end -->

<!-- memory-rules:start -->
## Project Memory

- **Read first.** Before planning, diagnosing, reviewing or editing, and on major topic changes, scan the index above. Read relevant cards and directly useful `[[wikilinks]]` even if nothing needs saving. Reuse current context and verify changeable facts before relying on them.
- **Capture proactively.** Invoke `auto-memory` for durable corrections or preferences (including those implied by questions, choices or repeated behavior), important decisions, verified non-obvious lessons or evidence invalidating a memory. No request to remember is needed.
- **Check milestones.** After a major resolution or phase, consider what would be costly to lose. Invoke `auto-memory` only for a credible new or changed lesson.
- **Review on request.** Run `session-memory-distill` only when explicitly requested. Suggest it at most once if an unusually complex session leaves multiple topics needing reconciliation.
- **Respect permissions.** Defer unauthorized writes in conversation only. Recheck when authorization covers them. At the end of a read-only topic, mention an important unsaved insight at most once if it risks being lost. Avoid duplicate reminders.
<!-- memory-rules:end -->

---

# Project Guidelines & Rules

1. **Workspace Boundary**: Work strictly inside this repo root (`G:\DSH 插件开发\dsh-phone`). Never read, list, search, or modify old backups (`G:\DSH 插件开发\phone`, `G:\DSH 插件开发\_legacy-dsh-phone-workspace-2026-12-14`) or any other sibling directory.
2. **Zero Dependencies & Plaintext**: No third-party runtime/dev npm packages (`dependencies: {}`, `devDependencies: {}`). Use Node >= 22 built-ins and native browser ESM. Source code must remain plain and un-obfuscated.
3. **Human-Readable Docs**: Write documentation and UI copy in plain, colloquial Chinese ("人话味重、通人性"), avoiding stiff buzzwords.
4. **Architecture & Permissions**: DSH Phone is the sole unified bridge; apps never touch DSH internals (`adapters/dsh-host-adapter.js` only). Enforce the 13-category 3-tier permission model (`config/permissions.catalog.json`), 3-level accordion UI, manifest-scoped hot toggles, and `promptAfterDeny`.
5. **Explicit Cutoffs**: Never add author tamper-proof signature checks, online update checks, or an app store/marketplace.
6. **File Ownership**: Respect the parallel module boundaries in `docs/架构与接口设计.md` (§2.1 & §2.2).
