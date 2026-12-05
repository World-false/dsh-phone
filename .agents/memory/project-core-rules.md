---
name: project-core-rules
description: DSH Phone architectural constraints, cutoffs, and 13-category permission model
metadata:
  type: project
  updated: 2026-11-14
---

- **Core Role (Always a DSH Plugin)**: DSH Phone's positioning is ALWAYS an official DSH Desktop plugin (never a standalone-only product). It is the sole unified bridge between apps and DSH/host; apps never touch DSH internals directly (only `adapters/` does).
- **Official DSH Plugin Spec (Verified on DSH 0.2.2-rc.3)**: Installed via `dsh plugin --profile desktop add <abs-dir>`. Requires `package.json` `dsh.bundle.patch` (`./cordis.patch.yml`), `exports["./client"]`, and `dsh.client: { platform: "web", inject: [...] }`. Backend Cordis entry natively supports `"type": "module"` ESM (`export function apply(ctx)`), mounts routes via `ctx.webServer.register(...)`, and persists user data under `join(ctx.profileContext.home, 'plugin-data', 'dsh-phone')`. Browser `client.js` MUST use `window.__ModuleLoader__.load({ id, factory })` lazy CJS format (with baseline `react` via `React.createElement`) and mount into `shell.overlay` / `conversation.input.dock` slots.
- **Zero Dependencies & Plaintext**: `dependencies` and `devDependencies` stay `{}`. Use Node >= 22 built-ins and native browser ESM; source must stay human-readable without minification or obfuscation.
- **Explicit Cutoffs**: Do NOT build author tamper-proof signature verification, online update checks, or an app store/marketplace.
- **13-Category 3-Tier Permissions**: Low (3, default allow), Medium (5, phone default rules + runtime prompt), High (5, default deny, red install warning, plain consequence & quota/PC safety warnings). Hot-toggle in settings strictly scoped to manifest-declared permissions; `promptAfterDeny` anti-nag toggle.
- **Data Preservation & Clean Uninstall**: Code and `data/` stay separated so phone/DSH/app-overwrite upgrades preserve data; uninstall wipes code, storage, cache, backend, permissions, and window memory cleanly.

**Why:** Keeps the plugin lightweight, hackable by AI/users, safe against privilege escalation, and resilient across upgrades.
**How to apply:** Read `docs/需求总览.md` and `docs/架构与接口设计.md` before adding features or changing contracts.
