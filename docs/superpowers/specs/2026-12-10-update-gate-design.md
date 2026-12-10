# Update gate for Claude Code (design)

Date: 2026-12-10 · Status: approved by the user's choice of option A; details decided by Claude ("entscheide alles weitere selbst").

## Why

Claude Code ships about daily (25 versions in six weeks), and 8 of the 11 releases since 2.1.330 needed a patcher fix. Each time VS Code installed the new version on its own, the user restarted into an unpatched or half-patched extension and had to notice it: a `FAIL` line in a long log, or a feature quietly gone (2.1.341: the status dots; `patch.ts` still printed "Done").

The user asked how to stop updates from breaking the patch and picked **A, an update gate**: Claude Code no longer updates itself. A background job installs a new version only after the patch has been checked against it, and otherwise keeps the user on the version that works. The user accepted being one to three days behind on releases that break the patch. Making the patcher's anchors sturdier (part of option B) is done as well, so fewer versions are held.

## Goals

- A new Claude Code version reaches the editor only after the patch passed its checks against that exact VSIX: every verify line, a parse of the patched bundles, and a headless render of the real webview.
- The user is told when a version is ready ("reload the windows"), or held ("2.1.342 zurückgehalten: Status-Punkte").
- A version that comes in some other way (VS Code's Update button, the CLI's IDE auto-install, a manual install) is patched within seconds. If it fails the checks, the gate puts the last good version back.
- When the patcher is fixed and committed, a held version goes through again by itself, and the installed version gets the new patch.
- `patch.ts` keeps working on its own, as before, and gets louder about failures.

## Non-goals

- No gate for Cursor and VSCodium. They use Open VSX, and Cursor isn't installed on this Mac (only a stale 2.1.220 folder). They get the patch as before, by `patch.ts`.
- No Windows or Linux agent: the agent is a macOS LaunchAgent. The `check` command works anywhere Bun runs.
- No push to the phone. A macOS notification and the log are enough.

## Anti-goals

- Installing a version that wasn't checked, or one whose check failed (except the rollback's own reinstall of a good version).
- Patching with a half-edited `patch.ts`. The gate acts only when the patcher's files are committed.
- Leaving the user with no notice when something is held or rolled back.

## Approaches considered

- **A, update gate (picked by the user).** Pin Claude Code, then check and install new versions in the background. Trade-off: up to a few days behind on releases that break the patch.
- **B, re-patch at once plus sturdier anchors.** Always the newest version, but a broken release reaches the user, just noticed sooner.
- **C, re-patch at once only.** Makes failures visible, doesn't make them rarer.

The gate includes B's re-patching as its safety net, and the sturdier anchors go into `patch.ts`.

## How it works

### Pinning

Pinned means `"pinned": true` in the extension's `metadata` in `extensions.json`. VS Code sets it itself for an install of a given version (`code --install-extension anthropic.claude-code@2.1.340`, "Install Specific Version…") and for a VSIX, and it shows updates for a pinned extension without installing them.

Verified with Insiders 1.150 in isolated profiles (2026-12-10):
- Two instances each had 2.1.340 from the gallery. In one, the gate had set the pin before the start. After "Check for Extension Updates", VS Code updated the unpinned one to 2.1.341 and left the pinned one alone.
- VS Code checks for extension updates about 10–20 s after it starts. Its own update installs the new folder next to the old one and lists the old one in `.obsolete`, which it deletes at its next start.
- Not verified: whether a VS Code that is already running honors a pin set while it runs, before its next start. The gate doesn't depend on it: an update VS Code makes anyway is caught as a version from outside (below).

**The gate pins in place.** It sets the flag on the installed copy's entry (the file rewritten by a rename) and never reinstalls the same version to pin it. The rehearsal showed why: the CLI, installing 2.1.341 from its VSIX over the gallery's 2.1.341, deleted the gallery folder at once. Open windows run Claude Code from that folder, its `claude` binary for every new session and its webview files for every new view.

Installing *another* version from a VSIX is harmless to open windows:
- It lands in a folder of its own, without the platform suffix (`anthropic.claude-code-2.1.341`), next to the old folder, which the CLI leaves on disk without writing `.obsolete`. The gate lists the other Claude Code folders there itself.
- After a rollback, the newer folder is still there and `extensions.json` names the older one.
- The CLI keeps an entry's pin across a later gallery install of the extension.

So "which folder is installed" must come from `extensions.json`, not from the highest version number. `patch.ts` changes accordingly (below).

**Whose pin it is** (added after the review). VS Code writes `pinned: installGivenVersion ? true : options.pinned ?? existing.pinned` for every install (read in Insiders 1.150's shared process and workbench, and seen in the isolated E2E: a gallery install over a pinned copy came in pinned). So its Update button carries a pin over to the version it installs on a gallery copy, and drops it (`pinned: false`) on a VSIX copy. The gate records the folder it pinned (`pinnedDir`) and tells three cases apart:
- no pin: the gate pins it;
- the gate's pin, or a pin on the last good version or a newer one: the gate's. That's an update from outside (checked like one), or a VSIX the gate installed in a run that stopped before it wrote its state;
- a pin on an older version, or any pin before there is a good version: someone else's choice (Install Specific Version…). That version is kept patched and never updated or rolled back, and it doesn't become the good version.

The state is written before a pin is set, after an install and after each editor, so a run that stops part-way still knows its pin. `uninstall-agent` and `patch.ts --revert` take off the pin the gate calls its own, so VS Code updates Claude Code by itself again; someone else's pin stays.

### One run of the gate

`bun run update-gate/update.ts run` does this. The LaunchAgent runs it hourly, at login, whenever a gated editor's extensions folder changes, and after a commit in this repo.

1. **Lock** `~/.cce-patch/update-gate.lock` (pid; a dead pid's lock, or one older than 2 h, is taken over). If another run holds it, exit. A watchdog ends a run after 45 minutes.
2. **Patcher released?** Run `git status --porcelain` on the patcher's files: `patch.ts`, `remote-bridge/` without its tests, `claude-commit/install.ts`, and `update-gate/` without its tests. If any is changed or untracked, log and stop. The same when the checkout isn't `main` (or `master`), or a rebase, merge, cherry-pick, revert or bisect is going on: the gate rolls out main only. Git runs with `--no-optional-locks`, so the gate never takes the index lock from someone working in the repo.
   - The patcher fingerprint is the last commit that touched them. Outside git, it is a hash of their contents.
   - A git that fails (an Xcode license not yet accepted, say) counts as uncommitted: the gate can't tell.
   - After a day of waiting, one notification says why ("Update-Schleuse pausiert"). A Claude Code it finds unpatched while it waits is said at once, once per version: nothing else will patch it.
3. **Each gated editor** (VS Code Insiders, VS Code, where the app and Claude Code are installed):
   1. **Installed version.** Find it with `activeExtensionDir`, and wait (up to 60 s) until the folder is complete.
   2. **Keep it patched with the current patcher.** If this version and fingerprint haven't been checked yet, check its original files in a sandbox.
      - Pass: if the installed files differ from the sandbox's output, patch the folder and confirm it is byte-identical to the sandbox. Notify "jetzt gepatcht" (it was unpatched) or "Patch aktualisiert".
      - Fail on an unpatched folder (a version from outside the gate): go back to the last good version and notify. While its folder is still on disk (VS Code deletes obsolete folders only at its next start), that happens in place: the folder is checked with the current patcher, its saved `extensions.json` entry goes back in, pinned, and it comes off `.obsolete`. Otherwise its VSIX is downloaded and installed. Without a good version to go back to, or when it fails too, patch anyway and notify which checks failed. A patcher that throws on the version is said as such.
      - Fail on the good version itself (a new patcher fails on it): leave its patch alone, there's nothing to go back to. Notify once that the current patcher fails on it. A version from outside goes back even when someone patched it by hand: the released patcher is what counts.
      - VS Code changing Claude Code during the run: leave the editor to the next run.
      - The installed folder always comes off `.obsolete`.
   3. **Pin** whatever stays installed, in place. A version the gate installed from a VSIX is pinned already.
   4. **Upgrade.** Ask the Marketplace for the newest stable version for this platform whose engine range fits the editor's version. If it is newer than the installed one, and not already held with the same fingerprint:
      - Download its VSIX to `~/.cce-patch/vsix/` and validate it (zip, `extension/package.json` names `anthropic.claude-code` and the version).
      - Check it in a sandbox.
      - Pass: install it with the editor's CLI (clean environment, `--install-extension <vsix> --force`), which pins it, then patch it. Confirm the patched files are byte-identical to the sandbox's. Mark the other Claude Code folders in `.obsolete`, so VS Code deletes them at its next start. Notify "bereit, Fenster neu laden".
      - Fail: record it as held (version, failed checks, fingerprint). Notify once.
4. **Prune** the VSIX cache to the three newest files. Then release the lock.

Errors such as the Marketplace being offline, a failed download or a failed CLI install are logged. The next run retries.

### The check

The check runs in a sandbox under `~/.cce-patch/`, holding only the files the patch touches:
- `extension.js`
- `package.json`
- the `webview/` folder (from the VSIX, or the folder's `.bak` originals)

`patchOne` patches it with the same feature set as the installed copy: the phone remote is on when the installed folder has `cce-remote/`, and on by default. It fails when:
- any verify line fails;
- `Bun.Transpiler.scan` can't parse the patched `extension.js` or `webview/index.js`;
- the smoke test finds a difference that the original doesn't have, in two runs (a failure in one run only is a warning). When the second run can't run at all, the first run's failures hold the version, but the check isn't kept: the next run checks again.

A patcher that throws fails the check too, with its error.

The smoke test runs in headless system Chrome (or another Chromium browser in `/Applications`) through the DevTools protocol, with a throwaway profile. It doesn't depend on minified names, except in its row part, which finds them from the bundle.

The real webview boots without VS Code. Given a stub `acquireVsCodeApi`, `#root` and `#claude-error`, it starts (`CLAUDE_PANEL_STARTED`) and renders the chat's layout with the docked panel (tried on 2.1.220 and 2.1.341; the message field never shows in the stub). Each page loads the bundle as a module, original and patched alike. Each DevTools command has 30 s and each run 5 minutes: a patched page that stops answering fails.

- **Boot.** The patched webview starts whenever the original does. It adds no uncaught error the original doesn't have.
- **Panel.** Where the original renders the app layout's body (the element the patch lays out as a row, found as `patch.ts` finds it), the patched page shows the panel, docked:
  - `.cce-sash` is present;
  - the dropdown element has `position: relative`;
  - the chat body lays out as a row;
  - the tab row has a **Connection** tab when the remote is on.

  The same check runs once more with `newLook.css` and `data-look="new"`.
- **Row.** A line appended to the module exposes five names, found by regex in the original bundle:
  - the session row (the `function({session…isActive…})` binding from `patch.ts`'s row lookup);
  - the signal constructor (`busy=X(!1)`);
  - the session class (`static fromServer(…new X(`);
  - React DOM (`X.createRoot(`);
  - the JSX helper (the dot's own call).

  Then the real row is rendered in the original (control: it must render a button) and in the patched page. The dot must be the button's first child and follow idle → seen, busy → running, stopped while not viewed → done, active → seen, permission request → waiting.

If a part can't run (no browser, names not found, or the original itself doesn't boot or render), that part is reported as a warning and doesn't hold the version. Failures are named like verify lines, ending in "(smoke)".

### State, notifications, agent

- **State.** `~/.cce-patch/update-gate.json` (`CCE_PATCH_HOME` overrides the folder, for tests). Per editor it holds:
  - the last good version, its folder and its `extensions.json` entry (for a rollback in place);
  - the folder the gate pinned;
  - the held version, its failed checks and the fingerprint;
  - the check results per version and fingerprint;
  - what was notified.

  It also holds since when every run has failed: after a day of runs that all ended in an error, one notification. It is written atomically.
- **Notifications.** `osascript` `display notification`, title "Claude Code", in German. Each one is sent once per event (version, fingerprint and failure set).
- **Agent.** `~/Library/LaunchAgents/local.cce-patch.update-gate.plist`:
  - runs the absolute path of `bun` with `update-gate/update.ts run`;
  - `RunAtLoad`, `StartInterval` 3600;
  - `WatchPaths`: each gated editor's extensions folder and its `extensions.json`, and this repo's `.git/logs/HEAD` (a commit can let a held version in);
  - `ProcessType` Standard (Background throttles CPU and I/O, and the check renders a browser);
  - log in `~/Library/Logs/cce-patch/update-gate.log`, renamed to `.1` past 5 MB.

  launchd can read the repo on the external volume (tested with a temporary agent).
- **`update.ts install-agent`** refuses while the patcher isn't released. Otherwise it runs one pass right away, which pins each gated editor's Claude Code in place and shows its result in the terminal, then bootstraps the agent and sends a test notification (macOS lists `osascript`'s under Script Editor). **`uninstall-agent`** boots it out, deletes the plist and takes off the gate's pin.
- **`status`** prints, per editor: the installed version, whether it's pinned and patched, the Marketplace's newest version, and what's held. It also shows the agent and the last run.
- **`check [version | --dir <folder>]`** runs the check without installing anything, for whoever fixes the patcher.

### Changes to `patch.ts`

- `patchOne` returns its checks, and `patch.ts` ends with a summary of every `FAIL` per editor. It exits with code 2 when a check failed.
- Every patch step gets a verify line:
  - the CLI's `--effort` default;
  - the effort picker's default;
  - per stylesheet: sidebar layout, panel look, dots, selection chip, Connection tab, and the new look's card → panel.

  No verify line may pass because its anchor is gone: the gate trusts them.
- The list gate (`localSessions:X?…:[]`) and its verify line look inside the bracket-matched props of the mount, instead of within 600 characters of it.
- **`activeExtensionDir`**: the folder that `extensions.json` names for `anthropic.claude-code`, else the newest Claude Code folder not listed in `.obsolete`. A readable `extensions.json` without an entry means not installed, and an obsolete folder is never taken.
- The stylesheet verify lines fail from 2.1.340 on when a class they style isn't in the bundle; older versions lack some by design, so there one rule is enough.
- Patched files are written to a temporary file and renamed into place.
- `--revert` also removes the gate's LaunchAgent, if there is one, and takes off the gate's pin.

## Left to the builder

- Which other fixed windows in `patch.ts` to replace now. Only those whose miss would let a verify line pass need it, and the gate holds every other miss.
- Exact log wording, and the German notification texts.
