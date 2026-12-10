# Update Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** New Claude Code versions reach VS Code only after the patch passed its checks against that exact VSIX. The user is told what is ready, what is held and what was rolled back, and needs to run nothing by hand.

**Architecture:**
- `patch.ts` gets the following:
  - a structured report for each `patchOne`;
  - a verify line for every patch step;
  - bracket-matched mount props;
  - the installed folder taken from `extensions.json`.
- A new `update-gate/` folder holds the following:
  - a Bun CLI, with these parts in `lib/`:
    - a Marketplace client;
    - a sandbox check (patchOne, parse, headless-Chrome smoke);
    - editor install through the editor CLI;
    - state and lock files;
    - notifications;
    - a LaunchAgent;
  - `lib/gate.ts`, which runs one gate pass with every side effect injected.

**Tech Stack:** Bun 1.3 (TypeScript, `bun test`), Node built-ins, `/usr/bin/unzip`, `/usr/bin/git`, `/usr/bin/osascript`, `/bin/launchctl`, system Chrome over the DevTools protocol. No npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-10-update-gate-design.md`

## Global Constraints

- **No dependencies, no build step.** Only Bun APIs and Node built-ins, as in the rest of the repo.
- **External tools by absolute path.** Under launchd, `PATH` is `/usr/bin:/bin:/usr/sbin:/sbin`, so tools are called as `/usr/bin/git`, `/usr/bin/unzip`, `/usr/bin/osascript` and `/bin/launchctl`. Bun is called as `process.execPath` at install time.
- **Gated editors:** VS Code Insiders (`~/.vscode-insiders/extensions`, `Visual Studio Code - Insiders.app`) and VS Code (`~/.vscode/extensions`, `Visual Studio Code.app`). The CLI is `<app>/Contents/Resources/app/bin/code`.
- **Paths:**
  - state home: `~/.cce-patch` (env `CCE_PATCH_HOME` overrides it), holding `update-gate.json`, `update-gate.lock`, `vsix/` and `sandbox-*`;
  - log: `~/Library/Logs/cce-patch/update-gate.log`;
  - agent: label `local.cce-patch.update-gate`, plist in `~/Library/LaunchAgents/`.
- **Marketplace query.** POST `https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery` with these headers:
  - `Content-Type: application/json`
  - `Accept: application/json;api-version=7.2-preview.1`

  and this body:

  ```
  {"filters":[{"criteria":[{"filterType":7,"value":"anthropic.claude-code"}],"pageNumber":1,"pageSize":1}],"flags":17}
  ```
- **Marketplace download.** `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/anthropic/vsextensions/claude-code/<v>/vspackage?targetPlatform=<platform>`
- **Platform:** `darwin-arm64` on arm64, `darwin-x64` on x64.
- **Install:** `<cli> --install-extension <vsix> --force`, with env `{HOME, USER, LANG, PATH:"/usr/bin:/bin:/usr/sbin:/sbin"}` only (no `VSCODE_*`, no `ELECTRON_RUN_AS_NODE`) and a 10 min timeout.
- **Patcher paths** (git status and fingerprint): `patch.ts`, `remote-bridge`, `claude-commit/install.ts` and `update-gate`, excluding `remote-bridge/test` and `update-gate/test`.
- **Notifications:** title "Claude Code", texts in German, each event once.
- **Tests stay off the real system.** They never touch real editors, the Marketplace, launchd or notifications (everything is injected). They never read extension code, only synthetic snippets, as in `test/`.
- **Smoke failures** are named like verify lines and end in ` (smoke)`.

## Review Focus

1. **A download that breaks off half-way must never be installed.** It is written to `.part` and renamed only after `extension/package.json` validates. Test in Task 3.
2. **The extensions folder can still be changing** (VS Code extracting an update). The gate waits until the folder named in `extensions.json` has `package.json`, `extension.js` and `webview/index.js`, and skips the editor this run if not. Tests in Tasks 5 and 7.
3. **A held version with an unchanged patcher** is neither re-checked nor notified again. A new fingerprint re-checks it, and a newer Marketplace version replaces the hold. Test in Task 7.
4. **A version from outside the gate that fails** goes back to the last good VSIX. Without one, it is patched anyway and the failures are named. It is never left unpatched. Test in Task 7.
5. **Patcher files with uncommitted changes:** the gate does nothing to the extensions, but `status` says why. Test in Task 4.

---

### Task 1: `patch.ts`: the installed folder comes from `extensions.json`

**Files:**
- Modify: `patch.ts` (`EDITOR_CONFIGS`, `extractVersion`, `findAllExtensionDirs`)
- Test: `test/active-dir.test.ts`

**Interfaces:**
- Produces:
  - `export const EDITOR_CONFIGS: { label: string; extDir: string }[]`
  - `export function compareVersions(a: string, b: string): number` (numeric x.y.z; folder names work too)
  - `export function activeExtensionDir(extDir: string): string | undefined`

- [ ] **Step 1: Write the failing tests.** Each builds a temp extensions folder with empty `anthropic.claude-code-*` folders:
  - `picks the folder extensions.json names, not the newest`: folders `…-2.1.341-darwin-arm64` and `…-2.1.340`, `extensions.json` entry `{identifier:{id:"anthropic.claude-code"}, version:"2.1.340", relativeLocation:"anthropic.claude-code-2.1.340"}` → `…-2.1.340`.
  - `skips .obsolete folders without extensions.json`: `.obsolete` = `{"anthropic.claude-code-2.1.341-darwin-arm64":true}` → `…2.1.340`.
  - `falls back to the newest folder`: no json, no obsolete → `…2.1.341…`.
  - `ignores an extensions.json entry whose folder is gone`: falls back.
  - `compareVersions("2.1.341","2.1.340") > 0`, `compareVersions("anthropic.claude-code-2.1.9","anthropic.claude-code-2.1.10") < 0`.
- [ ] **Step 2:** Run `bun test ./test/active-dir.test.ts` → FAIL (not exported).
- [ ] **Step 3: Implement.** Match the identifier case-insensitively. `location.path` is the fallback for `relativeLocation`. `findAllExtensionDirs` uses `activeExtensionDir` per editor.
- [ ] **Step 4:** `bun test ./test` → all pass.

### Task 2: `patch.ts`: a verify line for every step, a report, exit code 2

**Files:**
- Modify: `patch.ts` (`patchWebviewJs` steps 6/6b, `patchWebviewCss`, `patchStylesheet`, `patchOne`, `patch`)
- Test: `test/verify.test.ts`

**Interfaces:**
- Produces:
  - `export interface PatchReport { ok: boolean; checks: [string, boolean][]; failed: string[] }`
  - `export function patchOne(extDir: string, label: string, revert: boolean, remote: boolean): PatchReport` (`ok` = the old boolean)
  - `export function sessionsListGated(code: string, mountEsc: string): boolean | undefined` (undefined: no forced mount props found)
  - `export function sessionRowBinding(code: string): string | undefined` (the `X` of `X=W(function({session:…` holding the row button; for the smoke test)

- [ ] **Step 1: Write the failing tests.**
  - `list gate found past 600 characters`: code `` b(Q,{isOpen:!0,onClose:()=>{},a:"<700×x>",localSessions:z?S.listedSessions():[]}) `` → `sessionsListGated(code,"Q") === true`.
  - `ungated list`: `localSessions:S.listedSessions()` → `false`.
  - `nested object`: the gate inside a nested `{}` → `false` (top level only).
  - `no forced mount` → `undefined`.
  - `patchOne names the effort and stylesheet checks`: a temp folder whose `extension.js` holds `if(this.options.effort)A.push("--effort",this.options.effort)` and whose webview is synthetic and unpatchable.
    - `report.checks` includes `["CLI runs at effort max", true]`, `["effort picker defaults to max", false]` and `["panel styled as a sidebar (index.css)", false]`.
    - `report.failed` lists every false check.
  - `sessionRowBinding`: on `ROWS["2.1.341"]` from `test/fixtures/rows.ts` it returns `"Rw"`, and the same for 2.1.220 and 2.1.340.
- [ ] **Step 2:** `bun test ./test/verify.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
  - **Step 6b:** bracket-match the mount props (`findClose` from the `{` after `mountEsc,`, then `topLevelKey`), replacing `[^]{0,600}?`. The verify line `sessions list not gated on the dropdown` becomes `sessionsListGated(...) === false`; `patchWebviewJs` returns `listGated`.
  - **`patchWebviewCss`** returns `missing: string[]` (`dropdown rule`, `overlay rule`, `app layout classes`, `chat content rule`).
  - **`patchStylesheet`** returns per-step results, and the CSS is patched before the verify block.
  - **New checks:**
    - `CLI runs at effort max` (`.push((FLAG()?"--effort",this.options.effort||"max")` in the patched extension.js);
    - `effort picker defaults to max` (`effortLevel=X("max")`);
    - per stylesheet `<file>`: `panel styled as a sidebar (<file>)` (missing empty), `panel look (<file>)`, `status dot style (<file>)`, `selection chip style (<file>)`, `Connection tab style (<file>)` (remote), and for newLook.css `new look card → panel (newLook.css)`.
  - **`patch()`** prints `FAILED checks: <label>: a, b` and calls `process.exitCode = 2` when any apply-mode check failed. Revert is unchanged.
- [ ] **Step 4:** `bun test ./test` → pass. Then run the sandbox dry runs on the scratch copies of 2.1.220, 2.1.340 and 2.1.341 (`HOME=<scratch>/homeNNN bun run patch.ts --no-commit-button`): every check is `ok`, exit 0, and the output files are byte-identical to the committed patcher's (sha256 before and after).
- [ ] **Step 5:** Commit: `🔒 Make every patch step answer to a verify line`.

### Task 3: Marketplace client

**Files:**
- Create: `update-gate/lib/marketplace.ts`
- Test: `update-gate/test/marketplace.test.ts`, fixture `update-gate/test/fixtures/query.json` (trimmed real response shape: 4 versions × platforms, one pre-release, one with engine `^1.200.0`)

**Interfaces:**
- Produces:
  - `export interface MarketVersion { version: string; engine?: string }`
  - `export function satisfiesEngine(range: string | undefined, editorVersion: string): boolean` (`^x.y.z`, `>=x.y.z`, `*`, unknown → true; `-insider` suffix ignored)
  - `export function pickLatest(json: unknown, platform: string, editorVersion: string): MarketVersion | undefined`
  - `export async function latestVersion(platform: string, editorVersion: string, fetchFn?: typeof fetch): Promise<MarketVersion | undefined>`
  - `export async function downloadVsix(version: string, platform: string, dir: string, fetchFn?: typeof fetch): Promise<string>` (an existing valid file is reused)
  - `export function vsixManifest(vsix: string): { publisher: string; name: string; version: string }` (via `/usr/bin/unzip -p <vsix> extension/package.json`)

- [ ] **Step 1: Write the failing tests.**
  - `pickLatest skips pre-release, other platforms and too-new engines`.
  - `satisfiesEngine("^1.94.0","1.151.0-insider")` → true; `("^1.200.0","1.151.0")` → false; `("^2.0.0","1.151.0")` → false.
  - `downloadVsix writes the file only when valid`: a local `Bun.serve` serves a zip built with `zip()` from `claude-commit/install.ts` holding `extension/package.json` `{publisher:"Anthropic",name:"claude-code",version:"2.1.342"}` → the path ends in `anthropic.claude-code-2.1.342-darwin-arm64.vsix`.
  - `a truncated download leaves no file`: the server sends half the bytes → rejects, and `readdirSync(dir)` is empty.
  - `a VSIX naming another version is rejected`.
- [ ] **Step 2:** `bun test update-gate/test/marketplace.test.ts` → FAIL.
- [ ] **Step 3:** Implement as specified. The fetch base URLs are module constants, and the download takes `fetchFn` so tests can point it at the local server through a wrapper.
- [ ] **Step 4:** The tests pass.

### Task 4: State, lock, patcher status, notifications

**Files:**
- Create: `update-gate/lib/state.ts`, `update-gate/lib/system.ts`
- Test: `update-gate/test/state.test.ts`, `update-gate/test/system.test.ts`

**Interfaces:**
- Produces:
  - `state.ts`:
    - `gateHome(): string`
    - `stateFile()`, `lockFile()`, `vsixDir()`
    - `interface CheckRecord { version: string; fingerprint: string; ok: boolean; failed: string[]; warnings: string[]; at: string }`
    - `interface EditorState { good?: { version: string; vsix?: string }; held?: { version: string; failed: string[]; fingerprint: string; at: string }; checks?: Record<string, CheckRecord> /* key: version@fingerprint */; remote?: boolean }`
    - `interface GateState { editors: Record<string, EditorState>; notified: Record<string, string>; lastRun?: { at: string; summary: string } }`
    - `loadState(): GateState`, `saveState(s: GateState): void` (tmp + rename)
    - `acquireLock(): (() => void) | undefined`
    - `pruneVsix(keep: number): void`
  - `system.ts`:
    - `patcherStatus(repo: string): { clean: boolean; dirty: string[]; fingerprint: string }`
    - `notify(title: string, message: string, runner?: (cmd: string, args: string[]) => void): void`
    - `featureName(check: string): string` (German label for known verify lines, else the line itself)

- [ ] **Step 1: Write the failing tests.**
  - `state round-trips under CCE_PATCH_HOME`.
  - `a broken state file reads as empty state`.
  - `lock: second acquire fails while held, succeeds after release, and takes over a dead pid` (write a lock holding pid 999999).
  - `pruneVsix keeps the newest 3 by version`.
  - `patcherStatus in a temp git repo`: clean → `clean:true`, fingerprint = HEAD; a modified `patch.ts` → `dirty:["patch.ts"]`; a change only under `update-gate/test/` → clean.
  - `notify passes escaped text to /usr/bin/osascript` (quotes and backslashes in the message).
  - `featureName("status dot injected") === "Status-Punkte"`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement.**
  - `patcherStatus` runs `/usr/bin/git -C repo status --porcelain -- <pathspecs>` and `log -1 --format=%H -- <pathspecs>`. Without git, the fingerprint is `sha256` of the patcher files' contents and `clean` is `true`.
- [ ] **Step 4:** Pass.

### Task 5: The check (sandbox, patch, parse, hashes)

**Files:**
- Create: `update-gate/lib/check.ts`
- Test: `update-gate/test/check.test.ts`

**Interfaces:**
- Consumes: `patchOne`, `PatchReport` (Task 2); `SmokeFn` (Task 6, injected).
- Produces:
  - `export interface CheckResult { ok: boolean; version: string; failed: string[]; warnings: string[]; outputs: Record<string, string> }`
  - `export type Source = { vsix: string } | { dir: string }`
  - `export async function checkSource(src: Source, remote: boolean, smoke: SmokeFn | null): Promise<CheckResult>`
  - `export function outputHashes(extDir: string): Record<string, string>`: sha256 of `extension.js`, `webview/index.js`, `webview/index.css`, `webview/newLook.css` (when present) and every file under `cce-remote/`, keyed by relative path.
  - `export function isPatched(dir: string): boolean`: `webview/index.js.bak` exists and differs from `webview/index.js`.
  - `export function isComplete(dir: string): boolean`

- [ ] **Step 1: Write the failing tests.** They use a synthetic extension folder (`extension.js` with the effort anchor, a tiny webview, `package.json` version `9.9.9`):
  - `checkSource({dir}) copies the originals (.bak if present), never writes the source`: the source's hashes are unchanged after the check.
  - `failed lists the patch's FAIL lines and the smoke failures`: a stub smoke returns `{ran:true, failed:["status dots follow the session (smoke)"], warnings:[]}`.
  - `a smoke that didn't run is a warning, not a failure`.
  - `parse failure is named "patched webview/index.js parses"`: a stub patch result can't produce this, so feed a source whose `.bak` is valid but whose patched output is made unparsable through an injected `patch` function. To allow that, `checkSource` takes an optional 4th arg `patch = patchOne`.
  - `checkSource({vsix}) extracts only extension.js, package.json and webview/`.
  - `isPatched` and `isComplete` truth tables.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement.**
  - The sandbox is `mkdtemp(join(gateHome(), "sandbox-"))`, removed in `finally`.
  - VSIX extraction is `/usr/bin/unzip -q -o <vsix> 'extension/extension.js' 'extension/package.json' 'extension/webview/*' -d <tmp>`.
  - Parsing uses `new Bun.Transpiler({loader:"js"}).scan(code)`.
- [ ] **Step 4:** Pass.

### Task 6: Smoke test in headless Chrome

**Files:**
- Create: `update-gate/lib/smoke.ts` (browser launch, CDP, pages, verdict)
- Test: `update-gate/test/smoke.test.ts`

**Interfaces:**
- Consumes: `sessionRowBinding` (Task 2).
- Produces:
  - `export interface SmokeResult { ran: boolean; failed: string[]; warnings: string[] }`
  - `export type SmokeFn = (sandbox: string, remote: boolean) => Promise<SmokeResult>`
  - `export interface SmokeNames { row: string; signal: string; session: string; react: string; jsx: string }`
  - `export function findSmokeNames(original: string, patched: string): SmokeNames | undefined`
  - `export interface PageReport { started: boolean; errors: string[]; sash: boolean; docked: boolean; rowLayout: boolean; connectionTab: boolean; row?: { rendered: boolean; steps?: [string, string | null, boolean][]; error?: string } }`
  - `export function judge(orig: PageReport, patched: PageReport, look: "default" | "new", remote: boolean): { failed: string[]; warnings: string[] }`
  - `export function findBrowser(): string | undefined`
  - `export const smokeTest: SmokeFn`

- [ ] **Step 1: Write the failing tests.**
  - **Names** on synthetic code `var Rw=Bo(function({session:t,isActive:i}){…})` (from `test/fixtures/rows.ts`) plus snippets `busy=J(!1)`, `static fromServer(e,t,n,o=new up(t,n,!0))`, `Pve.createRoot(A())` and the patched dot `d("span",{className:"cce-status-dot"` → `{row:"Rw",signal:"J",session:"up",react:"Pve",jsx:"d"}`. Patched root form `(window.__cceRemote&&window.__cceRemote.attach(f),Pve).createRoot(` → react `Pve`. A missing piece → `undefined`.
  - **Judge:**
    - patched started false while orig true → `webview starts (smoke)`.
    - a new error in patched → `no new errors in the webview (smoke)` with the message.
    - orig not started → warning only.
    - `sash` or `docked` false → `panel docked in the chat (smoke)` (`… with the new look (smoke)` for look new).
    - remote and no Connection tab → `Connection tab shown (smoke)`.
    - a row step false → `status dots follow the session (smoke)`.
    - orig row not rendered → warning `row test skipped: …`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement.**
  - **Browser.** Bun.serve on 127.0.0.1:0 serves `/<variant>/` pages and files from the sandbox (`.bak` = original). The browser is found in `/Applications`: Google Chrome, Chromium, Brave Browser, Microsoft Edge. It is launched with `--headless=new --remote-debugging-port=0 --user-data-dir=<tmp> --no-first-run --no-default-browser-check --use-mock-keychain --password-store=basic about:blank`, and the port is read from `<tmp>/DevToolsActivePort`.
  - **Page.** Stub `acquireVsCodeApi`, `#claude-error`, `#root`, `IS_SIDEBAR=true`, and error and rejection listeners. The bundle is served with the appended line `;try{window.__cceSmoke={row:R,signal:S,Session:C,react:D,jsx:J}}catch(e){window.__cceSmokeError=String(e)}`.
  - **Waiting.** Poll up to 15 s for `CLAUDE_PANEL_STARTED` and `#root` children, then wait 500 ms.
  - **Row rig.** In-page, ported from the scratch `rig/rig.js`: idle → seen, busy → running, stopped → done, active → seen, permission → waiting.
  - **Variants.** It runs `orig` and `patched` with index.css, then `patched-new` (newLook.css, `body[data-look=new]`) when newLook.css exists, against `orig-new`.
- [ ] **Step 4:** Unit tests pass. Then the manual E2E: `bun -e` runs `smokeTest` on the scratch sandboxes of 2.1.341, 2.1.340 and 2.1.220 → `failed: []`. On a copy of 2.1.341 whose patched dot is removed, it fails with `status dots follow the session (smoke)`.

### Task 7: Editors and the gate pass

**Files:**
- Create: `update-gate/lib/editors.ts`, `update-gate/lib/gate.ts`
- Test: `update-gate/test/editors.test.ts`, `update-gate/test/gate.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4 and 5.
- Produces:
  - `editors.ts`:
    - `interface GatedEditor { key: string; label: string; extDir: string; cli?: string; cliArgs: string[]; appVersion?: string }`
    - `gatedEditors(home?: string): GatedEditor[]`
    - `interface Installed { dir: string; version: string; pinned: boolean; patched: boolean; remote: boolean }`
    - `installed(e: GatedEditor): Installed | undefined` (from `extensions.json`)
    - `installVsix(e: GatedEditor, vsix: string, run?): void`
    - `markObsolete(extDir: string, keepDir: string): void` (merges `.obsolete`)
    - `async waitComplete(dir: string, timeoutMs?: number, sleep?): Promise<boolean>`
  - `gate.ts`:
    - `interface GateDeps { editors(): GatedEditor[]; installed(e): Installed | undefined; waitComplete(dir): Promise<boolean>; latest(e): Promise<MarketVersion | undefined>; download(version: string): Promise<string>; check(src: Source, remote: boolean): Promise<CheckResult>; install(e, vsix): void; apply(dir: string, remote: boolean): PatchReport; hashes(dir: string): Record<string, string>; markObsolete(extDir: string, keepDir: string): void; notify(title: string, msg: string): void; log(line: string): void; fingerprint: string; now(): Date }`
    - `async function runGate(deps: GateDeps, state: GateState): Promise<string>` (returns a one-line summary)

- [ ] **Step 1: Write the failing tests for editors.**
  - `installed reads version, pinned and folder from extensions.json`.
  - `installVsix runs the CLI with a clean env`: the fake runner sees no `VSCODE_IPC_HOOK_CLI` and no `ELECTRON_RUN_AS_NODE`, and gets args `[...cliArgs, "--install-extension", vsix, "--force"]`.
  - `markObsolete keeps other entries`.
  - `waitComplete gives up after the timeout with an injected sleep`.
- [ ] **Step 2: Write the failing tests for the gate**, with fake deps recording calls:
  1. **up to date, already checked** → no download, no notify.
  2. **new version passes** → download, check, install, apply, then hashes equal the check's outputs. `good` is the new version, one notification "Claude Code 2.1.342 ist bereit", and `markObsolete` is called.
  3. **new version fails** → no install. `held` is recorded with the failed checks, and a notification says "zurückgehalten" with `featureName`s. A second run with the same fingerprint: no download, no notify.
  4. **held, new fingerprint, now passes** → installs, and `held` is cleared.
  5. **held 2.1.342, Marketplace now 2.1.343** → checks 2.1.343.
  6. **unpatched installed version passes** → apply and notify "jetzt gepatcht".
  7. **unpatched installed version fails, good VSIX known** → install good, apply, notify "zurück auf".
  8. **unpatched installed version fails, no good** → apply anyway, notify the failures.
  9. **installed and patched, new fingerprint, output differs, passes** → apply, notify "Patch aktualisiert"; output equal → no apply, no notify.
  10. **apply's hashes differ from the check's** → notify an error, and `good` is not updated.
  11. **Marketplace throws** → logged, other steps still ran, no throw.
  12. **folder incomplete** → editor skipped this run.
- [ ] **Step 3:** FAIL.
- [ ] **Step 4:** Implement `editors.ts` and `gate.ts` per the spec's "One run of the gate". Remote = `installed.remote || state.remote ?? true`, written back to state. A check record is keyed `version@fingerprint`.
- [ ] **Step 5:** Pass.
- [ ] **Step 6:** Commit Tasks 3–7: `✨ Add the update gate's checks and install logic`.

### Task 8: CLI, LaunchAgent, revert hook

**Files:**
- Create: `update-gate/update.ts`, `update-gate/lib/agent.ts`
- Modify: `patch.ts` (`--revert` removes the agent)
- Test: `update-gate/test/agent.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `agent.ts`:
    - `AGENT_LABEL = "local.cce-patch.update-gate"`
    - `agentPlistPath(home?)`
    - `agentPlist(o: { bun: string; script: string; repo: string; watch: string[]; log: string }): string`
    - `installAgent(o, launchctl?)`
    - `uninstallAgent(launchctl?): boolean`
    - `agentInstalled(): boolean`
  - `update.ts` commands:
    - `run` (default): lock, patcher status, `runGate` with real deps, logs with ISO timestamps, rotates the log past 5 MB;
    - `status`;
    - `check [version] [--dir <folder>] [--no-remote]`: exit 0 on pass, 2 on fail;
    - `install-agent`: pins each gated editor's installed version via download, check, install, apply; then writes and bootstraps the agent;
      - **Changed in Task 9:** the rehearsal showed that the CLI deletes the folder it replaces when it reinstalls the same version, the folder open windows run Claude Code from. So the pass pins in place instead (`pinInstalled` in `editors.ts`, `GateDeps.pin`, called for whatever stays installed), `pinEditor` is gone, and `install-agent` is one pass followed by the agent. A git that fails counts as uncommitted, and a day of waiting is notified once (`pauseForEdits`).
    - `uninstall-agent`.

- [ ] **Step 1: Write the failing tests.**
  - `plist holds absolute bun, the script, run, RunAtLoad, StartInterval 3600, WatchPaths, ProcessType Background, the log paths and PATH /usr/bin:/bin:/usr/sbin:/sbin`, and XML-escapes paths.
  - `installAgent boots out, then bootstraps gui/<uid>`, with a fake launchctl recording args.
  - `uninstallAgent removes the plist and boots out`; with no plist it returns false and runs nothing.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement.** `patch.ts --revert`: if `agentInstalled()`, call `uninstallAgent()` and print the note that Claude Code stays pinned (how to turn **Auto Update** back on).
- [ ] **Step 4:** All suites pass: `bun test ./test`, `bun test update-gate/test`, `bun test remote-bridge/test`, `bun test claude-commit/test`.
- [ ] **Step 5:** Commit: `✨ Add the update gate's CLI and LaunchAgent`.

### Task 9: End to end, then for real

- [ ] **Step 1: Isolated E2E.**
  - Use a scratch `--extensions-dir` and `--user-data-dir` with 2.1.340 installed from its VSIX.
  - Run `runGate` with real modules: editor = isolated Insiders (`cliArgs: ["--user-data-dir", u, "--extensions-dir", ext]`), and a `latest` stub returning 2.1.341 whose download returns the cached VSIX.
  - Expect 2.1.341 installed, pinned and patched, with sha256 equal to the sandbox's.
  - Then a run with a patcher that fails (an injected check that fails) → held, nothing installed.
- [ ] **Step 2: Real pin.** Run `bun run update-gate/update.ts install-agent`.
  - Insiders' Claude Code 2.1.341 is pinned in place (its gallery folder untouched), patched, and identical to the sandbox output (changed from "reinstalled from its VSIX": see Task 8).
  - The agent is loaded, `launchctl kickstart -k gui/<uid>/local.cce-patch.update-gate` runs once, and the log shows a clean run with `status` up to date.
- [ ] **Step 3: Docs.** A CLAUDE.md "update-gate/" section plus the patch.ts changes; README usage. Commit `📝 Document the update gate`.
- [ ] **Step 4:** A fresh reviewer on the most capable model reviews the whole change (`git diff ea7cebd..HEAD`). Fix what holds up, re-run the suites, commit.

## After the review

What the review of `ea7cebd..bdb95e3` changed, and the design doc now says:
- A failing version from outside goes back **in place** while the good folder is on disk (`reinstate`), from its VSIX only when it's gone. The state keeps the good folder and its `extensions.json` entry instead of a VSIX path. A rollback that fails is said and retried.
- **Whose pin it is** (`pinOf`): someone else's pin (Install Specific Version…) is respected; a pin VS Code's Update button carried over to a newer version is the gate's. `uninstall-agent` and `--revert` take off the gate's pin (`lib/release.ts`).
- The patcher is **released** only on `main` with nothing half done; git runs with `--no-optional-locks`. While the gate waits, an unpatched Claude Code is said at once.
- A lock older than 2 h is taken over, a run ends after 45 minutes, and a day of failing runs is said once.
- The check fails on a patcher that throws. A smoke failure counts only when a second run repeats it, each DevTools command has 30 s, and the panel part runs where the original renders the app layout's body.
- `activeExtensionDir` never takes an obsolete folder, and says "not installed" for an `extensions.json` without Claude Code. Patched files are written by rename. The stylesheet verify lines fail on a missing class from 2.1.340 on.

A second review (of 4b66416) led to these changes:
- The state is written before a pin and after an install, and a pin on the good version also counts as the gate's. Before, a run stopped after a VSIX rollback could take its own pin for someone else's and stop updating.
- A version someone else pinned no longer becomes the good one.
- Every top-level condition in `localSessions` is a gate. Before, `z?…:EMPTY` passed.
- The installed folder is kept off `.obsolete`.
- A change by VS Code during the run leaves the editor to the next run.
- An unconfirmed smoke failure is checked again next run.
- The upgrade uses a cached check.
