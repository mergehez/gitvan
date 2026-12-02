# Releasing

This document covers the maintainer-side steps for preparing a public-safe release of Gitvan.

Releases are built locally with electron-builder (`electron.config.js` → `src/electronUtils/electronConfig.ts`).

## Before You Start

Make sure the working tree does not contain local-only artifacts or secrets.

Suggested checks:

```bash
rg -n '/Users/|Apple Development:|@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' . --glob '!.git' --glob '!node_modules' --glob '!dist' --glob '!build' --glob '!release'
git status --short
git ls-files | rg '^(release|build|dist|node_modules|\.vite)/'
```

Review [PUBLIC_PUBLISH_CHECKLIST.md](PUBLIC_PUBLISH_CHECKLIST.md) and resolve any unchecked release blockers first.

## Local Config

Create a local `.env` file if you need signing, notarization, or a local real-database path for development-only tests.

Supported values are documented in [.env.example](.env.example).

Do not commit `.env`.

## Development Validation

Install dependencies:

```bash
bun install
```

Bun is the primary app runtime and script runner.

Run tests:

```bash
bun run test:ui        # unit and component specs
bun run test:e2e       # browser specs; owns its ports and a fresh database per run
bun run test:electron  # builds the app, then launches the packaged bundle in the Electron shell
```

Build the app:

```bash
bun run build
```

Or use the combined validation script:

```bash
bun run release:validate
```

This runs `bun run test:validate` (the unit and component suites plus `vue-tsc --noEmit`) and then the production build. It is the gate a release has to pass: `bun do.ts release` runs it for you before it builds, unless `--skip-tests` is passed.

## Build A macOS Release

Current local build:

```bash
bun run release:mac
```

This runs the validation gate above, ensures the macOS iconset exists in `assets/`, builds with electron-builder, installs the app bundle to `/Applications`, and produces the DMG under `build/`.

For a signed local build:

```bash
bun run release:mac:signed
```

For a signed and notarized local build:

```bash
bun run release:mac:notarize
```

## Build A Windows Release

Windows installers are built on Windows, because the packaged app has to carry the Windows builds of
`better-sqlite3` and `node-pty` from `node_modules`:

```bash
bun install
bun run build:electron:win
```

This runs electron-builder with the `win` target (NSIS, x64 + arm64) from `src/electronUtils/electronConfig.ts`
and writes the setup and portable executables to `build/`. `bun run build` (renderer + host-platform installer) also works when
run on Windows.

## Release Hygiene

Run the release audit:

```bash
bun run release:audit
```

This audit scans tracked files for publish-sensitive text, shows the current git status, and fails only when it finds actual blockers.

Before pushing a release branch or tag:

- make sure `release/` is not tracked
- make sure `dist/` and `build/` are not tracked
- make sure sandbox fixtures do not contain nested `.git` metadata
- make sure no real local database files are staged
- make sure no real client IDs, tokens, or signing values appear in tracked files

## Publish A GitHub Release

Use GitHub Releases for public DMG distribution. Do not commit generated binaries to the repository.

Recommended flow:

1. Update the version in `package.json`.
2. Update `CHANGELOG.md` for the release.
3. Run `bun install` if dependencies changed.
4. Run `bun do.ts release:audit`.
5. Build the public artifact with `bun run release:mac`; it runs `bun run release:validate` first and stops if a spec or the typecheck fails.
6. Confirm the app bundle exists under `build/` and the DMG exists next to it.
7. Build the Windows installer on Windows with `bun run build:electron:win`.
8. Create and push the matching git tag, for example `v0.0.1`.
9. Create a GitHub Release from that tag.
10. Use the matching `CHANGELOG.md` entry as the release notes.
11. Upload the generated DMG and Windows installer from `build/` to the release.

## Signing And Notarization

The macOS release wrapper drives electron-builder's signing and notarization flow. The packed bundle is
ad-hoc signed by `src/electronUtils/signMacApp.ts` so its renamed helper bundles can start Chromium's
sandbox (see `HANDOFF.md` §11).

Preferred environment variables:

- `ELECTRON_DEVELOPER_ID`
- `ELECTRON_TEAMID`
- `ELECTRON_APPLEID`
- `ELECTRON_APPLEIDPASS`

Windows signing uses electron-builder's Authenticode integration. The build signs the app
executables, the setup and the portable executable, and timestamps them with the RFC 3161 server
configured in `electronConfig.ts` (`sha256`, DigiCert). An unsigned installer runs but shows a
SmartScreen warning.

**Option A — exportable `.pfx` (OV certificate):**

```powershell
$env:CSC_LINK = 'C:\certs\gitvan.pfx'
$env:CSC_KEY_PASSWORD = 'the-pfx-password'
bun run build:electron:win
```

Keep the `.pfx` outside the repository. New CA/B-issued OV/EV certificates usually cannot be
exported; they live on a hardware token or in a cloud signing service.

**Option B — certificate in the Windows store (EV token):**

Install the token driver, confirm the certificate is in `Cert:\CurrentUser\My`, then add to
`electronConfig.win.signtoolOptions`:

```ts
certificateSubjectName: 'Your Company Name',
// or certificateSha1: '...',
```

Build on Windows with the token attached; `signtool` may prompt for the token PIN.

**Option C — Azure Trusted Signing (no token):**

Configure `electronConfig.win.azureSignOptions` with `publisherName`, `endpoint`,
`certificateProfileName` and `codeSigningAccountName`, and set the Entra ID environment variables
(`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`). electron-builder invokes
`Invoke-TrustedSigning` instead of a local certificate.

Verify both the artifacts and the packaged app:

```powershell
Get-AuthenticodeSignature .\build\gitvan-0.1.1-windows-x64-setup.exe | Format-List
Get-AuthenticodeSignature .\build\win-unpacked\Gitvan.exe | Format-List
```

Both should report `Valid`. EV certificates and Azure Trusted Signing give immediate SmartScreen
reputation; a new OV certificate may still warn until reputation builds.

## Publishing Recommendation

Use GitHub Releases for DMG and ZIP distribution rather than committing generated binaries to the repository.

Keep source control focused on source, docs, tests, and reproducible build scripts.
