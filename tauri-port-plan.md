# Tauri Port Plan

Port Gitvan's backend and shell from Electron + Express + TypeScript to Tauri 2 + Rust, while the
Vue renderer, the API contract and every user-facing flow stay the same.

- **Scope:** `src/backend/**`, `src/electron/**`, the runtime parts of `src/electronUtils/**`,
  packaging, and the test harness.
- **Not in scope:** renderer redesign, new features, switching from the `git` CLI to libgit2.
- **Strategy:** a disposable `rust-port` branch. Nothing has to survive the experiment — delete the
  Electron/Express/TypeScript file as soon as its Rust replacement exists. `main` stays intact, so
  rollback is `git checkout main`, not a compatibility layer.
- **Estimate:** 85–130 agent-hours typical, 45–75 aggressive. See §7.
- **Success:** all 29 Playwright specs pass in browser mode against the Rust backend, the packaged
  app passes the smoke checklist, and `src/backend` / `src/electron` are gone from the branch.

---

## 1. What actually moves

| Piece | Size | Notes |
| --- | --- | --- |
| `src/backend/services/app.ts` | 1,511 LOC | **86 handlers**; the contract |
| `src/backend/services/git/**` | 2,652 LOC | 34 git subcommands, porcelain v2, diff/patch parsing |
| `src/backend/services/database.ts` | 482 LOC | schema + hand-rolled migrations + sequence reorder |
| `src/backend/services/{auth,oauth}.ts` | 591 LOC | macOS keychain, Windows DPAPI, GitHub/GitLab device flow |
| `src/backend/services/{repoStatusCache,git/unpushedCommitCache,git/git-locks}.ts` | 207 LOC | cache/lock semantics the UI depends on |
| `src/backend/devServer.ts` | 68 LOC | Express mount + `/api/<method>` + `/health` |
| `src/electron/{main,preload,nativeMethods,integratedTerminal}.ts` | 456 LOC | 15 native commands + PTY |
| `src/electronUtils/{mainProloadHelpers,helpers,useDatabase,executeCommand,appDataDir,requestContext}.ts` | ~800 LOC | IPC↔HTTP bridge, DB client, spawn, abort scope |
| `src/shared/types.ts` | 454 LOC | the JSON contract |
| `tests/backend/**` | 8,114 LOC | **not ported wholesale** — see §7 |
| Playwright specs | 29 files | the real acceptance oracle |

The backend is roughly 45% git parsing. That is where parity bugs live and where the estimate is
most sensitive.

---

## 2. Goal

```
Tauri 2 app
├── Webview (Vue 3 + Vite)         — unchanged
├── Rust core
│   ├── service::dispatch(method, params) -> Result<Value, ApiError>
│   ├── git via `git` CLI + tokio process
│   ├── SQLite via rusqlite (same file, same schema)
│   ├── keychain / DPAPI / OAuth via reqwest
│   └── PTY via portable-pty
└── Bundles: .app/.dmg, .msi/.exe
```

The renderer keeps speaking the same API. It never gains filesystem, shell or HTTP plugin access.

Because the branch is disposable there is **no dual runtime**: no feature flag, no adapter that
keeps the TS backend alive, no preservation work. Each module is replaced and deleted, and the only
thing that must stay green is the suite.

---

## 3. Architecture decisions

Lock these before writing code; changing them later costs days.

| # | Decision | Rationale |
| --- | --- | --- |
| D0 | **Throwaway branch.** `rust-port` replaces and deletes modules; `main` is untouched. | git is the rollback; preservation would only add coexistence code. |
| D1 | **Freeze the wire contract.** `POST /api/<method>` with JSON params, `{ "error": "..." }` on failure, empty body for void, `AppMutationApi` keeps its "only what changed" shape and key-presence semantics. | The renderer's `applyMutation` merges on key presence; `null` vs absent breaks views silently. |
| D2 | **Two front doors, one service layer.** Tauri `invoke("api:<method>")` and `axum POST /api/:method` both call `service::dispatch`. | Packaged app uses invoke; browser dev and Playwright use HTTP. They never run at once. |
| D3 | **Keep `/health`.** | `playwright.config.ts` boots `bun run dev` and waits on it. |
| D4 | **Keep `window.electronAPI` as a shim.** Implement `invoke`, `onNativeCommand`, `sendDiagnostic` over `@tauri-apps/api`. `createAppClientPpc` and every composable stay untouched. | `App.vue` already calls `window.electronAPI?.onNativeCommand?.()`; `appClient.ts` only needs its type source updated. |
| D5 | **Method registry in Rust, generated TS.** A `xtask` emits `src/shared/apiMethods.ts` and the request/result types (via `ts-rs`); CI fails if the committed file is stale. | The current regex-on-`export const app` generator (`src/electronUtils/vite-plugin.ts`) cannot survive the port. |
| D6 | **Keep shelling out to `git`.** Do not use `git2`/libgit2. | Hooks, credential helpers, config, `--porcelain=v2`, timeouts and Windows behaviour must match exactly. |
| D7 | **Same database.** `rusqlite` with `bundled`; identical schema, migration order and `schema_version`; open the existing `gitvan.sqlite` in place. | Users upgrade over an existing DB; a new format is silent data loss. |
| D8 | **Same data dir.** `~/Library/Application Support/gitvan`, `%APPDATA%\gitvan`, `APP_DATA_DIR` override; secrets in `secrets/`. | Existing accounts/DB must be found. |
| D9 | **Secrets:** `keyring` on macOS, `windows` crate DPAPI on Windows, same `account-<id>.dpapi` files. | Matches `auth.ts` behaviour. |
| D10 | **PTY:** `portable-pty`, same session lifecycle, events emitted as `native-command` payloads (`integrated-terminal-data`, `-exit`). | `App.vue` already consumes `NativeCommand`. |
| D11 | **No `fs`/`shell`/`http` capabilities for the webview.** Only the registered commands and events. | Preserves today's native boundary; renderer must never touch disk. |
| D12 | **Validate WKWebView before Phase 1 starts.** | Tauri on macOS uses WebKit. Monaco/xterm/`@pierre/diffs`/CSS/titlebar must be proven first. |

### Abort semantics

`requestContext.ts` propagates the HTTP request's abort signal so a disconnected renderer kills the
spawned git process. Reproduce with `tokio::select!` on a cancellation token and kill the **whole
process tree** on timeout/disconnect.

---

## 4. Phase 0 — Rust backend behind the frozen contract

Electron is deleted on the branch, not preserved. During this phase the app runs in browser mode:
`bun run dev` starts Vite and the axum server, and Vite proxies `/api` and `/health`. The Vue
renderer and the 29 specs are the harness; no Electron code survives into Phase 1.

### 4.0 Walking skeleton first (timebox ~10h)

Prove the risky path before building breadth:

```
bootstrap → selectRepo → getChanges → getFileDiff → stageFile → commit
```

through axum and the Vite proxy, then run `changes-view-chrome`, `commit-end-to-end` and
`large-diff` against it. If those flows and a large diff render pass, the other ~80 handlers are
mechanical. If the contract does not line up, stop here — that is already the answer to "can this be
done easily", at ~1 day of cost.

| ID | Workstream | Typical | Aggressive |
| --- | --- | --- | --- |
| P0 | Cargo workspace, axum router, `/health`, `dispatch`, error envelope, dev proxy, build wiring | 6–9 | 3–5 |
| P1 | Contract: serde models from `src/shared/types.ts`, `Option`/key-presence rules, `ts-rs` output | 5–8 | 3–4 |
| P2 | Database: schema, migrations, sequences/reorder, cache tables | 5–8 | 3–4 |
| P3 | `git-common`: spawn, stdout/stderr, stdin, buffers, timeouts, tree-kill, auth env, Windows credential helper | 5–8 | 3–4 |
| P4 | Parsers: `git-helpers` (693), `git-changes` (769), `git-history` (304) | 9–14 | 5–8 |
| P5 | Git ops: repo, merge, stash, tags, locks, caches | 5–8 | 3–4 |
| P6 | 86 handlers + `buildMutationResult` + bootstrap | 8–13 | 5–7 |
| P7 | Auth + OAuth (keyring, DPAPI, device flow, user lookup) | 4–7 | 2–4 |
| P8 | Parity harness: contract snapshots, parser unit tests, e2e triage | 8–14 | 5–8 |

**Sequential sum: 55–85h** for one worker. With P0–P3 in parallel and P4–P6 split, the critical path
is ~30–45h and delivery lands at **40–65h**. Sequentially, expect the high end.

### P0 build wiring

- Delete `src/electron/**`, `src/electronUtils/mainProloadHelpers.ts` and the Express mount in
  `browserOnlyHelpers.ts` on the branch; keep the Vite proxy idea, not the Electron bridge.
- `scripts/dev.ts`: spawn `cargo run -p gitvan-server` beside Vite instead of the in-process Express
  mount, same port flags and same reap behaviour.
- Vite dev proxy: `/api` and `/health` → `http://127.0.0.1:5176` (avoids CORS in browser mode).
- Keep `GITVAN_API_PORT` / `GITVAN_VUE_PORT` and the defaults 5176/5177 so `playwright.config.ts`
  and the port reaper keep working.
- Keep the `test:e2e` flow: reap ports → Vite + axum → Playwright waits on `/health`.
- Loopback only. No auth token needed, same as today, but bind explicitly to `127.0.0.1`.
- `tauri.conf.json` is Phase 1; Phase 0 needs no Tauri project until the backend is green.

### P8 contract snapshot (do this first, it is the oracle)

1. Run the current TS backend against the `sandbox/*-lab` fixtures.
2. Record request/response JSON for every one of the 86 methods, including error cases and mutation
   shapes.
3. Commit the snapshots. Diff the Rust backend against them on every change.
4. Capture `undefined`-omitted vs `null` cases explicitly; this is the most common silent break.

Do **not** port `tests/backend/**` wholesale. Port only parser tests for `git-helpers`,
`git-changes` and `git-history` (~1,500 LOC of the 8,114); the browser specs cover behavior.

---

## 5. Phase 1 — Tauri shell

Only start after Phase 0 passes the parity gates.

| ID | Workstream | Typical | Aggressive |
| --- | --- | --- | --- |
| T1 | Renderer shim (`tauriShim.ts`), generated API types, capability file | 6–10 | 3–5 |
| T2 | Native commands: pickers, reveal, open-with, editor/terminal launch, app menu | 6–10 | 3–5 |
| T3 | PTY: `portable-pty`, resize, exit, event fan-out | 8–14 | 5–8 |
| T4 | Packaging: `.app`/`.dmg`, `.msi`/NSIS, icons, sidecar none, resources | 10–18 | 6–10 |
| T5 | Signing/notarization: hardened runtime, entitlements, keychain prompt behaviour | 6–12 | 4–7 |
| T6 | Test harness: browser-mode suite + packaged smoke, native boundary spec | 6–12 | 4–7 |

**Sum: 42–76h**, delivery **40–70h** typical.

### T1 renderer shim

`App.vue` consumes `window.electronAPI.onNativeCommand`; `appClient.ts` currently imports
`AppClientRequestApi` from `src/electron/main.ts`, which Phase 0 deletes. Only two renderer touch
points:

1. `src/mainview/tauriShim.ts` — install `window.electronAPI` before `createApp`:
   - `invoke(name, params)` → `invoke("api:" + name, { params })`
   - `onNativeCommand(listener)` → `listen("native-command", ...)` with an unsubscribe
   - `sendDiagnostic(payload)` → `invoke("renderer:diagnostic", ...)`
2. `src/mainview/appClient.ts` — import `AppClientRequestApi` from the generated contract module.

Guard the shim with `("__TAURI_INTERNALS__" in window)` so browser dev stays on `fetch`.

### T2 native commands

Port the 15 commands from `src/electron/nativeMethods.ts`:

- `pickEditorApplication`, `pickTerminalApplication`, `pickDirectory`
- `openExternalUrl`, `openFileInEditor`, `openPathWithDefaultProgram`
- `revealPathInFileManager`
- `openDirectoryInTerminal`
- PTY create/write/resize/close

Known parity trap: macOS `.app` packages are directories. Electron's `showOpenDialog` can select
them; Tauri's dialog plugin may not. Mitigate with `rfd`/`objc2` or an explicit path field; do not
silently change the UX.

Menu: port `createApplicationMenu` to `tauri::menu`, preserving `CmdOrCtrl+,` → `open-settings` and
the existing items. Keep accelerators identical.

### T4/T5 packaging

- macOS: `.app` + `.dmg`, hardened runtime, notarization with the existing Apple credentials.
- Windows: NSIS or MSI; Authenticode can be a follow-up commit (out of first cut).
- Keep the app id `com.mergesoft.gitvan`, product name `Gitvan`, icons from `assets/`.
- Delete `signMacApp.ts` / `installMacApp.ts` once Tauri signing is verified; keep the `ditto`
  lesson only if a copy step remains.

---

## 6. Windows parity

+15–25h typical, +10–15h aggressive. Do it as one workstream after the macOS cut:

- DPAPI secrets, `%APPDATA%\gitvan`, path separators.
- Credential helper: `CreateProcess` cannot run a `.cmd`/`.bat`, hence the shell helper in
  `git-common.ts`; keep the exact env variables (`GITVAN_ASKPASS_*`, `GIT_CONFIG_*`).
- Process-tree kill (Electron currently uses `processPorts.ts` helpers).
- ConPTY via `portable-pty`, shell resolution (`powershell.exe`, `cmd.exe`, Git Bash).
- WebView2 availability and minimum Windows version.
- `tauri-driver` supports Windows WebDriver — use it for the packaged smoke test.

---

## 7. Estimate summary

| Scope | Typical | Aggressive |
| --- | --- | --- |
| Phase 0 (Rust backend, Electron deleted on branch) | 40–65h | 22–32h |
| Phase 1 (Tauri shell + packaging) | 40–70h | 25–45h |
| Windows parity | +15–25h | +10–15h |
| **Total** | **85–130h** | **45–75h** |

Phase 0/1 figures assume the parallel waves in §10; a single sequential agent should plan for the
sum, not the critical path.

The disposable-branch strategy is worth ~5–10h versus the coexistence plan: no dual backend, no
feature flag, no preservation work, no compatibility shim. It also makes the estimate cheaper to
*test* — an abandoned branch costs only the spike.

Calendar, assuming a build/test loop from day one:

- 1 agent, sequential: **4–6 weeks**
- 3–4 workers + coordinator: **2.5–4 weeks**
- Aggressive, macOS-first, known edge-case debt accepted: **2–3 weeks**

The floor is not lower because 86 handlers × even 5 minutes is 7h, 1,462 LOC of parsing is ~5h at a
generous rate, and the remaining ~4k LOC is ~8h — that is ~20h of typing with zero compile errors
and zero parity debugging. Delivery is typing plus the compile/parity loop.

---

## 8. Parity gates

Do not advance a phase until the prior gate is green.

| Gate | Check |
| --- | --- |
| G0 | Contract snapshots for all 86 methods match byte-for-byte, including error and void bodies |
| G1 | Parser tests for `git-helpers`, `git-changes`, `git-history` pass |
| G2 | **All 29 Playwright specs pass in browser mode against the Rust backend** |
| G3 | `native-boundary.spec.ts` + `native-pickers.spec.ts` pass with the shim |
| G4 | Packaged app smoke: launch, repo add, diff 10k lines, commit, push to local remote, terminal, settings |
| G5 | DB upgrade: copy a real pre-port `gitvan.sqlite`, open, no data loss, no re-migration |
| G6 | Perf sanity: 1MB image preview, 10k-commit history, 2k-line diff scroll |

Layout/perf on WKWebView is the gate that can invalidate Phase 1 entirely. Run the `large-diff` and
`file-tree-windowing` specs manually in the packaged app **before** committing to Tauri.

### Kill criteria

Run the spike against a clock. The branch is disposable, so abandoning is cheap and should have a
stated trigger rather than a feeling.

| Checkpoint | If this is not true | Action |
| --- | --- | --- |
| Slice 0 (~10h) | bootstrap/changes/diff/stage/commit do not round-trip through axum | stop — the port is not "easy" |
| ~25h | P0–P3 compile and at least one spec is green | reassess scope before writing parsers |
| ~50h | at least half of the 29 specs pass | abandon; the remaining edges are not mechanical |
| Before Phase 1 | `large-diff` / `file-tree-windowing` are not visibly worse in WKWebView | keep Electron |
| Phase 1 (+~40h) | packaged app commits, pushes and opens a terminal | abandon |

---

## 9. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| WKWebView renders Monaco/xterm/diffs differently or slower | High | Timebox a WebKit spike before Phase 1; measure `large-diff` |
| JSON `null` vs absent changes mutation merging | High | G0 snapshots; `skip_serializing_if` discipline |
| `.app` picker parity on macOS | Medium | `rfd`/`objc2`; keep path text field as fallback |
| Abort/timeout does not kill the git process tree | Medium | Explicit `tokio` cancellation + tree-kill test |
| Git parsing edge cases (renames, CRLF, unicode, binary, submodules) | High | Port parser tests; fixtures per case |
| Tauri has no macOS WebDriver (`tauri-driver`) | Medium | Browser-mode suite is primary; packaged smoke is manual |
| Menu accelerators / modal focus differ | Medium | Port menu test + manual shortcut checklist |
| Signing/notarization regressions | Medium | Verify on a clean machine, not the dev Mac |
| Contract drift after deletion of TS | High | Generated file checked in; CI staleness check |

---

## 10. Execution order

**Slice 0:** walking skeleton (bootstrap → changes → diff → stage → commit), ~10h.
**Wave 1 (parallel):** P0 transport · P1 contract · P2 database · P3 git-common
**Wave 2 (parallel):** P4 parsers · P5 git ops · P7 auth/oauth
**Wave 3:** P6 handlers (needs P1 + P2 + P5)
**Wave 4:** P8 parity triage, continuously from Wave 1
**Then:** G0–G3 → Phase 1 (T1–T3 in parallel, then T4–T5) → G4–G6 → Windows.

The coordinator owns `service::dispatch`, the method registry, and the contract; workers must not
edit the contract independently.

---

## 11. Branch strategy and rollback

- Branch `rust-port` from `main`. `main` keeps the working Electron app and is never modified
  during the experiment.
- Replace-and-delete per module: when `git-changes` has a Rust equivalent with green parser tests,
  delete `git-changes.ts` on the branch. No flag, no dual implementation, no adapter.
- Keep the renderer, the 29 Playwright specs and the `sandbox/*-lab` fixtures: they are the oracle,
  not porting targets.
- The TS backend can be deleted entirely once G2 is green; Phase 1 only adds the shell.
- Remove deps in the final commit: `express`, `better-sqlite3`, `node-pty`, `electron`,
  `electron-builder`, `@types/better-sqlite3`, `@types/express`, `wait-on`.
- Rollback: `git checkout main` or delete the branch. The database was never converted, so nothing to
  repair. Do not merge until G4–G6 are green.

---

## 12. Docs and cleanup

When the port lands, update in the same commit:

- `HANDOFF.md` — runtime shape, request path, commands, known problems, repo map.
- `AGENTS.md` — Electron references, packaging rules, test harness.
- `README.md` — architecture and build instructions.
- `package.json` — `dev`, `build`, `test:e2e`, remove Electron scripts.
- `playwright.config.ts` — only if the dev command changes.
- `todos.md` — close the entries that this invalidates.

Add this file to the `HANDOFF.md` repository map so the next session finds it. If the spike is
abandoned, none of this applies — delete the branch and leave the docs on `main` alone.

---

## 13. Open questions

1. Windows in the first release, or macOS-only cut?
2. Is the app-menu port required at parity, or can the Vue-only settings entry replace it?
3. Minimum macOS / Windows versions (WebView2, ConPTY).
4. Do we keep browser dev mode permanently? It is the test oracle, so yes unless it is replaced.
5. Auto-update: not present today; confirm it stays out of scope.

---

## Appendix A — crates

```
tauri 2, tauri-plugin-dialog, tauri-plugin-opener
axum, tokio, tower, hyper
serde, serde_json, ts-rs
rusqlite (bundled), r2d2_sqlite (or a Mutex<Connection>)
reqwest (rustls), url
keyring, windows (DPAPI)
portable-pty
thiserror, tracing, tracing-subscriber
```

## Appendix B — directory layout

```
src-tauri/
  Cargo.toml
  tauri.conf.json
  capabilities/default.json
  src/
    main.rs
    dispatch.rs        # service::dispatch + method registry
    http.rs            # axum /api/:method + /health
    commands.rs        # Tauri commands: api:<method>, native:*, pty:*
    contract/          # serde + ts-rs models
    services/
      git/{common,repo,changes,history,merge,stash,tags,helpers,locks,cache}.rs
      database.rs
      auth.rs
      oauth.rs
    pty.rs
    native.rs
    appdata.rs
  xtask/               # emits src/shared/apiMethods.ts + TS types
```

## Appendix C — estimate provenance

The ranges above come from the audited surface in §1: 5,643 LOC backend + 8,114 LOC backend tests +
456 LOC native + ~800 LOC plumbing, 86 handlers, 34 git subcommands, 29 Playwright specs. The test
line is deliberately excluded from hand-porting; the browser suite is the oracle. If the suite is
rewritten instead, add 30–50h.

A disposable branch removes the coexistence plan's ~5–10h (flag, dual backend, preservation) and,
more importantly, caps the downside: the spike can be abandoned at any checkpoint in §8 for the cost
of the work done so far, with `main` untouched.
