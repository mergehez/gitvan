# Rust Backend Port Plan

Port Gitvan's backend from TypeScript to Rust. Keep Electron as the shell.

The Tauri shell is **optional and deferred to the end** (§13): it is a separate bet on bundle size and
memory, not a prerequisite for the Rust backend.

- **Primary scope:** `src/backend/**` and the backend mount in the Electron main process.
- **Kept as-is:** the Vue renderer, `src/electron/**`, `src/shared/types.ts`, the 29 Playwright
  specs, packaging and signing.
- **Not in scope:** renderer redesign, new features, switching from the `git` CLI to libgit2.
- **Strategy:** a disposable `rust-port` branch. `main` stays intact, so rollback is
  `git checkout main`.
- **Estimate:** Rust backend 45–73 agent-hours typical, 25–40 aggressive (§6). Tauri, if ever,
  adds 40–70h.
- **Success:** all 29 Playwright specs pass against the Rust backend, the packaged Electron app
  passes the smoke checklist, and `src/backend` is gone from the branch.

---

## 1. What actually moves

| Piece | Size | Fate |
| --- | --- | --- |
| `src/backend/services/app.ts` | 1,511 LOC | **86 handlers**; the contract |
| `src/backend/services/git/**` | 2,652 LOC | 34 git subcommands, porcelain v2, diff/patch parsing |
| `src/backend/services/database.ts` | 482 LOC | schema + hand-rolled migrations + sequence reorder |
| `src/backend/services/{auth,oauth}.ts` | 591 LOC | macOS keychain, Windows DPAPI, GitHub/GitLab device flow |
| `src/backend/services/{repoStatusCache,git/unpushedCommitCache,git/git-locks}.ts` | 207 LOC | cache/lock semantics the UI depends on |
| `src/backend/devServer.ts` | 68 LOC | Express mount + `/api/<method>` + `/health` |
| `src/electron/**` | 456 LOC | **kept** — shell, IPC bridge, 15 native commands, PTY |
| `src/electronUtils/**` | ~2,000 LOC | **mostly kept** — only the backend mount changes |
| `src/shared/types.ts` | 454 LOC | the JSON contract |
| `tests/backend/**` | 8,114 LOC | **not ported wholesale** — see §7 |
| Playwright specs | 29 files | the real acceptance oracle |

The backend is roughly 45% git parsing. That is where parity bugs live and where the estimate is
most sensitive.

---

## 2. Runtime shape

```
Electron main (TypeScript, thin)
├── spawns gitvan-server (Rust) on 127.0.0.1:<port>
├── waits for /health, then creates the window
├── proxies api:<method> to POST /api/<method>   ← unchanged transport
└── keeps node-pty, pickers, reveal, open-with, menu

Rust child (axum)
├── service::dispatch(method, params) -> Result<Value, ApiError>
├── git via `git` CLI + tokio process
├── SQLite via rusqlite (same file, same schema)
└── keychain / DPAPI / OAuth
```

The renderer keeps speaking the same API through `window.electronAPI`; nothing in the Vue app
changes. The one seam is `mainProloadHelpers.ts`'s `loadBackend` (today `require('./backend.cjs')`),
which becomes "spawn and health-gate the child".

---

## 3. Architecture decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D0 | **Throwaway branch.** Replace and delete TS modules; `main` is untouched. | git is the rollback; no coexistence code. |
| D1 | **Freeze the wire contract.** `POST /api/<method>` with JSON params, `{ "error": "..." }` on failure, empty body for void, `AppMutationApi` keeps its "only what changed" shape and key-presence semantics. | `applyMutation` merges on key presence; `null` vs absent breaks views silently. |
| D2 | **HTTP only in the primary plan.** Electron main proxies to the Rust child; browser dev and Playwright hit the same endpoint through the Vite proxy. Tauri `invoke` is deferred. | No new transport, no shim, no renderer changes. |
| D3 | **Keep `/health`.** | Sidecar readiness gate *and* `playwright.config.ts`'s `webServer` probe. |
| D4 | **Keep `window.electronAPI` exactly as it is.** | This is the main reason Electron is the cheaper shell: zero renderer work. |
| D5 | **Method registry in Rust, generated TS.** An `xtask` emits `src/shared/apiMethods.ts` and the request/result types (via `ts-rs`); CI fails if the committed file is stale. | The regex-on-`export const app` generator (`src/electronUtils/vite-plugin.ts`) cannot survive the port. |
| D6 | **Keep shelling out to `git`.** Do not use `git2`/libgit2. | Hooks, credential helpers, config, `--porcelain=v2`, timeouts and Windows behaviour must match. |
| D7 | **Same database.** `rusqlite` with `bundled`; identical schema, migration order and `schema_version`; open the existing `gitvan.sqlite` in place. | Users upgrade over an existing DB; a new format is silent data loss. |
| D8 | **Same data dir.** `~/Library/Application Support/gitvan`, `%APPDATA%\gitvan`, `APP_DATA_DIR` override; secrets in `secrets/`. | Existing accounts/DB must be found. |
| D9 | **Secrets:** `keyring` on macOS, `windows` crate DPAPI on Windows, same `account-<id>.dpapi` files. | Matches `auth.ts` behaviour. |
| D10 | **PTY stays in Electron (`node-pty`).** | It already works; moving it to Rust buys nothing until/unless Tauri. |
| D11 | **No new renderer privileges.** | The renderer still never touches disk. |
| D12 | **Sidecar lifecycle is explicit.** Spawn after `app.whenReady`, health-gate the window, kill the whole tree on quit/crash, ship via `extraResources`, sign the binary. | The non-obvious parts are signing and orphan cleanup. |
| D13 | **Tauri is optional and gated** (§13). | It is a shell bet, not a backend requirement. |

### Abort semantics

`requestContext.ts` propagates the HTTP request's abort signal so a disconnected renderer kills the
spawned git process. Reproduce with `tokio::select!` on a cancellation token and kill the **whole
process tree** on timeout/disconnect.

---

## 4. Phase 0 — Rust backend (primary)

Electron stays. The branch deletes `src/backend/**` and the in-process Express mount; the renderer,
Electron main, native methods and all 29 specs are untouched.

### 4.0 Walking skeleton first (timebox ~10h)

Prove the risky path before building breadth:

```
bootstrap → selectRepo → getChanges → getFileDiff → stageFile → commit
```

through axum and the Vite proxy, then run `changes-view-chrome`, `commit-end-to-end` and
`large-diff` against it. If those flows and a large diff pass, the other ~80 handlers are
mechanical. If the contract does not line up, stop here — that is already the answer to "can this be
done easily", at ~1 day of cost.

| ID | Workstream | Typical | Aggressive |
| --- | --- | --- | --- |
| P0 | Cargo workspace, axum router, `/health`, `dispatch`, error envelope, Vite proxy | 6–9 | 3–5 |
| P1 | Contract: serde models from `src/shared/types.ts`, `Option`/key-presence rules, `ts-rs` output | 5–8 | 3–4 |
| P2 | Database: schema, migrations, sequences/reorder, cache tables | 5–8 | 3–4 |
| P3 | `git-common`: spawn, stdout/stderr, stdin, buffers, timeouts, tree-kill, auth env, Windows credential helper | 5–8 | 3–4 |
| P4 | Parsers: `git-helpers` (693), `git-changes` (769), `git-history` (304) | 9–14 | 5–8 |
| P5 | Git ops: repo, merge, stash, tags, locks, caches | 5–8 | 3–4 |
| P6 | 86 handlers + `buildMutationResult` + bootstrap | 8–13 | 5–7 |
| P7 | Auth + OAuth (keyring, DPAPI, device flow, user lookup) | 4–7 | 2–4 |
| P8 | Sidecar lifecycle in Electron main: spawn, health gate, quit/crash kill, `extraResources`, codesign | 5–8 | 3–5 |
| P9 | Parity harness: contract snapshots, parser unit tests, e2e triage | 8–14 | 5–8 |

**Sequential sum: 60–95h.** With P0–P3 in parallel and P4–P6 split, the critical path is ~35–50h and
delivery lands at **45–73h**.

### P0 build wiring

- Delete `src/backend/**` and the Express mount in `browserOnlyHelpers.ts`; keep the Vite proxy idea,
  not the Express server.
- `scripts/dev.ts`: spawn `cargo run -p gitvan-server` beside Vite, same port flags and reap
  behaviour.
- Vite dev proxy: `/api` and `/health` → `http://127.0.0.1:5176` (avoids CORS in browser mode).
- Keep `GITVAN_API_PORT` / `GITVAN_VUE_PORT` and the defaults 5176/5177.
- Keep the `test:e2e` flow: reap ports → Vite + axum → Playwright waits on `/health`.
- Loopback only; bind explicitly to `127.0.0.1`.

### P8 sidecar lifecycle

Replace `loadBackend` (`mainProloadHelpers.ts`) with:

1. Resolve the binary path: `process.resourcesPath` in production, `target/debug/gitvan-server` in dev.
2. `spawn` it with no shell, inherit `stderr` only in dev.
3. Poll `/health` with a short backoff; show an error dialog and quit on timeout (no silent white
   window).
4. Kill the process tree on `before-quit`, `window-all-closed`, and an `exit` handler.
5. Add it to electron-builder `extraResources` asar-unpacked.
6. Sign it in `signMacApp.ts` alongside the Electron helpers, or macOS verification fails on an
   unsigned nested Mach-O.

### P9 contract snapshot (do this first, it is the oracle)

1. Run the current TS backend against the `sandbox/*-lab` fixtures.
2. Record request/response JSON for all 86 methods, including error cases and mutation shapes.
3. Commit the snapshots; diff the Rust backend against them on every change.
4. Capture `undefined`-omitted vs `null` cases explicitly; this is the most common silent break.

Do **not** port `tests/backend/**` wholesale. Port only parser tests for `git-helpers`,
`git-changes` and `git-history` (~1,500 LOC of the 8,114); the browser specs cover behavior.

---

## 5. Windows parity

+10–18h typical, +7–12h aggressive. Do it as one workstream after the macOS cut:

- DPAPI secrets, `%APPDATA%\gitvan`, path separators.
- Credential helper: `CreateProcess` cannot run a `.cmd`/`.bat`, hence the shell helper in
  `git-common.ts`; keep the exact env variables (`GITVAN_ASKPASS_*`, `GIT_CONFIG_*`).
- Process-tree kill for the sidecar and for git children.
- `node-pty` already covers ConPTY, so PTY is unchanged.
- Sign the sidecar `.exe` in the NSIS/MSI installer.

---

## 6. Estimate summary

| Scope | Typical | Aggressive |
| --- | --- | --- |
| Rust backend, Electron shell, macOS | 45–73h | 25–40h |
| Windows parity | +10–18h | +7–12h |
| **Primary total** | **55–91h** | **32–52h** |
| *Optional:* Tauri shell | *+40–70h* | *+25–45h* |
| *Optional:* Tauri Windows extras | *+5–10h* | *+3–7h* |

Phase figures assume the parallel waves in §10; a single sequential agent should plan for the sum
(60–95h in Phase 0), not the critical path.

Calendar, assuming a build/test loop from day one:

- 1 agent, sequential: **3–5 weeks**
- 3–4 workers + coordinator: **2–3.5 weeks**

The floor is not lower because 86 handlers × even 5 minutes is 7h, 1,462 LOC of parsing is ~5h at a
generous rate, and the remaining ~4k LOC is ~8h — that is ~20h of typing with zero compile errors
and zero parity debugging. Delivery is typing plus the compile/parity loop.

---

## 7. Parity gates

Do not advance a phase until the prior gate is green.

| Gate | Check |
| --- | --- |
| G0 | Contract snapshots for all 86 methods match byte-for-byte, including error and void bodies |
| G1 | Parser tests for `git-helpers`, `git-changes`, `git-history` pass |
| G2 | **All 29 Playwright specs pass against the Rust backend** |
| G3 | `native-boundary.spec.ts` + `native-pickers.spec.ts` still pass (shell untouched) |
| G4 | Packaged Electron app smoke: launch, repo add, diff 10k lines, commit, push to local remote, terminal, settings |
| G5 | DB upgrade: copy a real pre-port `gitvan.sqlite`, open, no data loss, no re-migration |
| G6 | Perf sanity: 1MB image preview, 10k-commit history, 2k-line diff scroll |

---

## 8. Kill criteria

Run the spike against a clock. The branch is disposable, so abandoning is cheap and should have a
stated trigger rather than a feeling.

| Checkpoint | If this is not true | Action |
| --- | --- | --- |
| Slice 0 (~10h) | bootstrap/changes/diff/stage/commit do not round-trip through axum | stop — the port is not "easy" |
| ~25h | P0–P3 compile and at least one spec is green | reassess scope before writing parsers |
| ~50h | at least half of the 29 specs pass | abandon; the remaining edges are not mechanical |
| ~70h | G2 green and the packaged app commits/pushes/opens a terminal | abandon and stay on Electron |

---

## 9. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| JSON `null` vs absent changes mutation merging | High | G0 snapshots; `skip_serializing_if` discipline |
| Git parsing edge cases (renames, CRLF, unicode, binary, submodules) | High | Port parser tests; fixtures per case |
| Abort/timeout does not kill the git process tree | Medium | Explicit `tokio` cancellation + tree-kill test |
| Unsigned sidecar fails Gatekeeper/notarization | Medium | Sign it in `signMacApp.ts`; verify on a clean Mac |
| Orphaned sidecar after crash or force-quit | Medium | `exit` handler + PID file; kill on next launch |
| Port collision or health timeout shows a blank window | Medium | Ephemeral port + explicit error dialog, never a silent wait |
| `better-sqlite3` removal breaks DB-side test harness assumptions | Medium | Keep the DB specs as Rust integration tests; G5 |
| Contract drift after deleting TS | High | Generated file checked in; CI staleness check |

---

## 10. Execution order

**Slice 0:** walking skeleton (bootstrap → changes → diff → stage → commit), ~10h.
**Wave 1 (parallel):** P0 transport · P1 contract · P2 database · P3 git-common
**Wave 2 (parallel):** P4 parsers · P5 git ops · P7 auth/oauth
**Wave 3:** P6 handlers (needs P1 + P2 + P5) and P8 sidecar lifecycle
**Wave 4:** P9 parity triage, continuously from Wave 1
**Then:** G0–G6 → Windows.

The coordinator owns `service::dispatch`, the method registry, and the contract; workers must not
edit the contract independently.

---

## 11. Branch strategy and rollback

- Branch `rust-port` from `main`. `main` keeps the working Electron app and is never modified
  during the experiment.
- Replace-and-delete per module: when `git-changes` has a Rust equivalent with green parser tests,
  delete `git-changes.ts` on the branch. No flag, no dual implementation, no adapter.
- Keep the renderer, `src/electron/**`, the 29 Playwright specs and the `sandbox/*-lab` fixtures:
  they are the oracle, not porting targets.
- The TS backend can be deleted entirely once G2 is green.
- Remove only backend deps in the final commit: `express`, `better-sqlite3`,
  `@types/better-sqlite3`, `@types/express`. Keep `node-pty`, `electron` and `electron-builder`.
- Rollback: `git checkout main` or delete the branch. The database was never converted, so nothing to
  repair. Do not merge until G4–G6 are green.

---

## 12. Docs and cleanup

When the port lands, update in the same commit:

- `HANDOFF.md` — runtime shape, request path, sidecar lifecycle, repo map.
- `AGENTS.md` — replace the backend section; the shell stays Electron.
- `README.md` — architecture and build instructions.
- `package.json` — `dev`, `build`; remove the backend deps above.
- `playwright.config.ts` — only if the dev command changes.
- `todos.md` — close the entries that this invalidates.

Add this file to the `HANDOFF.md` repository map so the next session finds it. If the spike is
abandoned, none of this applies — delete the branch and leave the docs on `main` alone.

---

## 13. Optional — Tauri shell (deferred)

Do not start this until the Rust backend is green on Electron. It reuses 100% of Phase 0; only the
shell changes. Treat it as a separate product decision, not part of the port.

### What it would buy

- Mac `.app` is **412 MB** and the dmg **160 MB** today (Windows unpacked **487 MB**); Tauri removes
  the Chromium framework. The renderer assets alone are **42 MB**, so the realistic result is a
  ~60–90 MB app, not a 5 MB one.
- Lower idle RAM (WKWebView vs Chromium).
- No Electron in the supply chain; menus/dialogs become Rust.

### What it would cost

| ID | Workstream | Typical | Aggressive |
| --- | --- | --- | --- |
| T1 | Renderer shim (`tauriShim.ts`), generated API types, capability file | 6–10 | 3–5 |
| T2 | Native commands: pickers, reveal, open-with, editor/terminal launch, app menu | 6–10 | 3–5 |
| T3 | PTY: `portable-pty`, resize, exit, event fan-out | 8–14 | 5–8 |
| T4 | Packaging: `.app`/`.dmg`, `.msi`/NSIS, icons, resources | 10–18 | 6–10 |
| T5 | Signing/notarization: hardened runtime, entitlements, keychain prompts | 6–12 | 4–7 |
| T6 | Test harness: browser-mode suite + packaged smoke, native boundary spec | 6–12 | 4–7 |

**40–70h typical.** The backend, contract and `/health` do not change.

### The gate

Tauri on macOS uses **WKWebView**. This app is the worst-case profile for it: Monaco, xterm,
`@pierre/diffs`, virtualized file trees, custom scrollbars, `backdrop-filter`, a custom titlebar.
Before committing, package a Tauri shell and run `large-diff`, `diff-hunk-overlay` and
`file-tree-windowing` by hand. If scroll and render quality are visibly worse, stop — the bundle
size is not worth it.

Other traps:

- macOS `.app` packages are directories; Electron's `showOpenDialog` can select them, Tauri's dialog
  plugin may not (`rfd`/`objc2` or an explicit path field).
- Tauri IPC is JSON: `undefined` disappears, `bigint` throws. Today `sequence` bigints are converted
  to `Number` in `app.ts:471` and there is no `Date` in the contract, so this is not a blocker — but
  audit anything new that crosses the wire.
- `tauri-driver` has no macOS WebDriver; browser-mode specs stay the primary harness and the
  packaged smoke test is manual.
- Windows needs WebView2 availability checks and a ConPTY port.

### Decision rule

Ship Tauri only if **download size or idle memory is a stated product requirement**, and the
WKWebView spike shows no visible regression. Otherwise the Electron shell is the better trade: same
Rust backend, no WebKit risk, no packaging rewrite.

---

## 14. Open questions

1. Windows in the first release, or macOS-only cut?
2. Is the app-menu port required at parity, or can the Vue-only settings entry replace it?
3. Minimum macOS / Windows versions (WebView2, ConPTY) — only relevant to the optional Tauri path.
4. Do we keep browser dev mode permanently? It is the test oracle, so yes unless it is replaced.
5. Auto-update: not present today; confirm it stays out of scope.

---

## Appendix A — crates

```
axum, tokio, tower, hyper
serde, serde_json, ts-rs
rusqlite (bundled), r2d2_sqlite (or a Mutex<Connection>)
reqwest (rustls), url
keyring, windows (DPAPI)
thiserror, tracing, tracing-subscriber
```

Optional Tauri additions: `tauri 2`, `tauri-plugin-dialog`, `tauri-plugin-opener`, `portable-pty`.

## Appendix B — directory layout

```
server/               # gitvan-server sidecar crate
  Cargo.toml
  src/
    main.rs
    dispatch.rs        # service::dispatch + method registry
    http.rs            # axum /api/:method + /health
    contract/          # serde + ts-rs models
    services/
      git/{common,repo,changes,history,merge,stash,tags,helpers,locks,cache}.rs
      database.rs
      auth.rs
      oauth.rs
    appdata.rs
  xtask/               # emits src/shared/apiMethods.ts + TS types

# Optional Tauri shell, later:
src-tauri/
  tauri.conf.json
  capabilities/default.json
  src/commands.rs      # api:<method>, native:*, pty:*
  src/pty.rs
  src/native.rs
```

## Appendix C — estimate provenance

The ranges come from the audited surface in §1: 5,643 LOC backend + 8,114 LOC backend tests +
456 LOC native + ~800 LOC plumbing, 86 handlers, 34 git subcommands, 29 Playwright specs. The test
line is deliberately excluded from hand-porting; the browser suite is the oracle. If the suite is
rewritten instead, add 30–50h.

Keeping Electron saves the packaging, signing, PTY and native-command work (roughly 40–70h) at the
cost of bundle size and memory. The Tauri section states the only conditions under which that trade
is worth revisiting.
