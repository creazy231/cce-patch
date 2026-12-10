// One gate pass against a simulated editor, Marketplace and patcher: every side effect is a fake.
import { describe, expect, test } from "bun:test";
import type { PatchReport } from "../../patch.ts";
import type { CheckResult, Source } from "../lib/check.ts";
import type { GatedEditor, Installed } from "../lib/editors.ts";
import { pauseForEdits, pinOf, runGate, type GateDeps } from "../lib/gate.ts";
import { emptyState, type GateState } from "../lib/state.ts";

const EDITOR: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir: "/ext", cli: "/bin/code", cliArgs: [], appVersion: "1.151.0" };

class World {
  installed: Installed | undefined = { dir: "/ext/cc-2.1.341", version: "2.1.341", pinned: true, patched: true, remote: true, entry: { at: "/ext/cc-2.1.341" } };
  latest: string | undefined = "2.1.341";
  marketDown = false;
  downloadFails = false;
  complete = true;
  fingerprint = "fp1";
  now = new Date("2026-12-10T20:00:00Z");
  /** Claude Code folders on disk besides the installed one (a rollback in place needs the good one). */
  onDisk = new Set<string>();
  /** Runs at each check: VS Code changing Claude Code while the gate checks. */
  onCheck: (version: string) => void = () => {};
  /** Failed checks per version (missing: passes). */
  failing: Record<string, string[]> = {};
  /** Versions whose failure the smoke test couldn't confirm (a retry next run). */
  unconfirmed = new Set<string>();
  /** apply() writes something other than the check's outputs. */
  applyDiffers = false;
  /** apply() throws, as a patcher that breaks on a version does. */
  applyThrows = false;
  hashes: Record<string, Record<string, string>> = { "/ext/cc-2.1.341": { "webview/index.js": "2.1.341@fp1" } };
  calls: string[] = [];
  notes: string[] = [];
  logs: string[] = [];
  /** Folders listed in `.obsolete`. */
  obsolete = new Set<string>();
  /** The state as each save() wrote it, and the calls made by then. */
  saved: { state: GateState; calls: number }[] = [];
  state: GateState | undefined;

  outputs(version: string) {
    return { "webview/index.js": `${version}@${this.fingerprint}` };
  }
  deps(): GateDeps {
    const versionOf = (src: Source) => ("vsix" in src ? src.vsix : src.dir).match(/(\d+\.\d+\.\d+)/)![1];
    return {
      editors: () => [EDITOR],
      installed: () => (this.installed ? { ...this.installed } : undefined),
      waitComplete: async () => this.complete,
      present: (dir) => this.onDisk.has(dir) || this.installed?.dir === dir,
      latest: async () => {
        if (this.marketDown) throw new Error("HTTP 503");
        return this.latest ? { version: this.latest } : undefined;
      },
      download: async (version) => {
        this.calls.push(`download ${version}`);
        if (this.downloadFails) throw new Error("HTTP 503");
        return `/vsix/cc-${version}.vsix`;
      },
      check: async (src, remote): Promise<CheckResult> => {
        const version = versionOf(src);
        this.calls.push(`check ${"vsix" in src ? "vsix" : "dir"} ${version} remote=${remote}`);
        this.onCheck(version);
        const failed = this.failing[version] ?? [];
        const retry = failed.length > 0 && this.unconfirmed.has(version) ? { retry: true } : {};
        return { ok: failed.length === 0, version, failed, warnings: [], outputs: this.outputs(version), ...retry };
      },
      install: (_e, vsix) => {
        this.calls.push(`install ${vsix}`);
        const version = vsix.match(/(\d+\.\d+\.\d+)/)![1];
        this.installed = { dir: `/ext/cc-${version}`, version, pinned: true, patched: false, remote: false, entry: { at: `/ext/cc-${version}` } };
      },
      reinstate: (_e, dir, entry) => {
        this.calls.push(`reinstate ${dir}`);
        if (!this.onDisk.has(dir)) return false;
        const version = dir.match(/(\d+\.\d+\.\d+)/)![1];
        this.onDisk.add(this.installed!.dir);
        this.installed = { dir, version, pinned: true, patched: !!this.hashes[dir], remote: true, entry };
        return true;
      },
      apply: (dir, remote): PatchReport => {
        this.calls.push(`apply ${dir} remote=${remote}`);
        if (this.applyThrows) throw new TypeError("x is undefined");
        const version = dir.match(/(\d+\.\d+\.\d+)/)![1];
        this.hashes[dir] = this.applyDiffers ? { "webview/index.js": "something else" } : this.outputs(version);
        if (this.installed?.dir === dir) this.installed = { ...this.installed, patched: true, remote };
        const failed = this.failing[version] ?? [];
        return { ok: true, checks: failed.map((f) => [f, false]), failed };
      },
      hashes: (dir) => this.hashes[dir] ?? {},
      markObsolete: (_extDir, keep) => this.calls.push(`obsolete keep ${keep}`),
      unobsolete: (_extDir, dir) => {
        if (!this.obsolete.delete(dir)) return false;
        this.calls.push(`unobsolete ${dir}`);
        return true;
      },
      save: () => this.saved.push({ state: structuredClone(this.state!), calls: this.calls.length }),
      pin: (_e, dir) => {
        this.calls.push(`pin ${dir}`);
        if (this.installed?.dir !== dir || this.installed.pinned) return false;
        this.installed = { ...this.installed, pinned: true };
        return true;
      },
      notify: (subtitle, message) => this.notes.push(`${subtitle} | ${message}`),
      log: (line) => this.logs.push(line),
      fingerprint: this.fingerprint,
      now: () => this.now,
    };
  }
  async run(state: GateState) {
    this.state = state;
    return runGate(this.deps(), state);
  }
}

/** A state in which 2.1.341 has passed with fp1, is the good version, and the gate pinned it. */
function checkedState(): GateState {
  const state = emptyState();
  state.editors[EDITOR.label] = {
    good: { version: "2.1.341", dir: "/ext/cc-2.1.341", entry: { at: "/ext/cc-2.1.341" } },
    remote: true,
    pinnedDir: "/ext/cc-2.1.341",
    checks: { "2.1.341@fp1": { version: "2.1.341", fingerprint: "fp1", ok: true, failed: [], warnings: [], at: "x", outputs: { "webview/index.js": "2.1.341@fp1" } } },
  };
  return state;
}

describe("runGate", () => {
  test("1. up to date and checked: nothing to do", async () => {
    const w = new World();
    const summary = await w.run(checkedState());
    expect(w.calls).toEqual([]);
    expect(w.notes).toEqual([]);
    expect(summary).toContain("2.1.341 up to date");
  });

  test("2. a new version that passes is installed, patched and announced", async () => {
    const w = new World();
    w.latest = "2.1.342";
    const state = checkedState();
    const summary = await w.run(state);
    expect(w.calls).toEqual([
      "download 2.1.342",
      "check vsix 2.1.342 remote=true",
      "install /vsix/cc-2.1.342.vsix",
      "apply /ext/cc-2.1.342 remote=true",
      "obsolete keep /ext/cc-2.1.342",
    ]);
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.342", dir: "/ext/cc-2.1.342", entry: { at: "/ext/cc-2.1.342" } });
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.342");
    expect(w.notes).toEqual(["Claude Code 2.1.342 ist bereit | Gepatcht und geprüft. Fenster neu laden (Developer: Reload Window)."]);
    expect(summary).toContain("2.1.342 installed");
  });

  test("3. a new version that fails is held, announced once, and not checked again with the same patcher", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["status dot injected", "status dots follow the session (smoke)"];
    const state = checkedState();
    expect(await w.run(state)).toContain("2.1.342 held");
    expect(w.calls).toEqual(["download 2.1.342", "check vsix 2.1.342 remote=true"]);
    expect(state.editors[EDITOR.label].held).toMatchObject({ version: "2.1.342", fingerprint: "fp1", failed: ["status dot injected", "status dots follow the session (smoke)"] });
    expect(w.notes).toEqual(["Claude Code 2.1.342 zurückgehalten | Der Patch passt noch nicht: Status-Punkte. Du bleibst auf 2.1.341."]);
    w.calls = [];
    await w.run(state);
    expect(w.calls).toEqual([]);
    expect(w.notes.length).toBe(1);
  });

  test("4. a held version goes through once the patcher is fixed", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["status dot injected"];
    const state = checkedState();
    await w.run(state);
    const fixed = new World();
    Object.assign(fixed, { latest: "2.1.342", fingerprint: "fp2", installed: w.installed, hashes: w.hashes });
    await fixed.run(state);
    expect(fixed.calls).toContain("install /vsix/cc-2.1.342.vsix");
    expect(state.editors[EDITOR.label].held).toBeUndefined();
    expect(state.editors[EDITOR.label].good).toMatchObject({ version: "2.1.342" });
  });

  test("5. a newer Marketplace version replaces the hold", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["status dot injected"];
    const state = checkedState();
    await w.run(state);
    w.latest = "2.1.343";
    w.calls = [];
    await w.run(state);
    expect(w.calls.slice(0, 2)).toEqual(["download 2.1.343", "check vsix 2.1.343 remote=true"]);
    expect(state.editors[EDITOR.label].good).toMatchObject({ version: "2.1.343" });
    expect(state.editors[EDITOR.label].held).toBeUndefined();
  });

  test("6. an unpatched version from outside the gate that passes is patched and pinned", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.latest = "2.1.342";
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "apply /ext/cc-2.1.342 remote=true", "pin /ext/cc-2.1.342"]);
    expect(w.installed!.pinned).toBe(true);
    expect(w.notes).toEqual(["Claude Code 2.1.342 ist jetzt gepatcht | Kam ohne die Update-Schleuse, hat die Prüfung bestanden. Fenster neu laden."]);
    expect(state.editors[EDITOR.label].good).toMatchObject({ version: "2.1.342", dir: "/ext/cc-2.1.342" });
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.342");
  });

  test("7. an unpatched version from outside that fails goes back to the good one (its folder gone: from its VSIX)", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["isOpen forced true"];
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toEqual([
      "check dir 2.1.342 remote=true",
      "download 2.1.341",
      "install /vsix/cc-2.1.341.vsix",
      "apply /ext/cc-2.1.341 remote=true",
      "obsolete keep /ext/cc-2.1.341",
    ]);
    expect(w.installed).toMatchObject({ version: "2.1.341", pinned: true });
    expect(state.editors[EDITOR.label].held).toMatchObject({ version: "2.1.342", failed: ["isOpen forced true"] });
    expect(w.notes).toEqual(["Claude Code 2.1.342 zurückgerollt | Kam ohne die Update-Schleuse und passt nicht zum Patch (Sessions-Panel). Zurück auf 2.1.341: Fenster neu laden."]);
  });

  test("8. without a good version to go back to, it is patched anyway and the failures are named", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["drafts kept per session"];
    const state = emptyState();
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "apply /ext/cc-2.1.342 remote=true", "pin /ext/cc-2.1.342"]);
    expect(w.notes).toEqual(["Claude Code 2.1.342 nur teilweise gepatcht | Es fehlt: Entwürfe pro Session. Fenster neu laden; der Patch muss angepasst werden."]);
  });

  test("9. a new patcher re-patches the installed version only when its output changes", async () => {
    const w = new World();
    w.fingerprint = "fp2";
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.341 remote=true", "apply /ext/cc-2.1.341 remote=true"]);
    expect(w.notes).toEqual(["Patch für Claude Code 2.1.341 aktualisiert | Fenster neu laden, um ihn zu nutzen."]);
    const same = new World();
    same.fingerprint = "fp3";
    same.outputs = () => ({ "webview/index.js": "2.1.341@fp1" });
    await same.run(checkedState());
    expect(same.calls).toEqual(["check dir 2.1.341 remote=true"]);
    expect(same.notes).toEqual([]);
  });

  test("9b. a new patcher that fails on the installed version leaves its patch alone and says so once", async () => {
    const w = new World();
    w.fingerprint = "fp2";
    w.failing["2.1.341"] = ["panel resize handle added"];
    const state = checkedState();
    await w.run(state);
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.341 remote=true"]);
    expect(w.notes).toEqual(["Patcher-Stand besteht die Prüfung nicht | Für Claude Code 2.1.341 fehlt: Panel-Breite. Der installierte Patch bleibt, wie er ist."]);
  });

  test("10. an installed patch that differs from the check is reported, and the version isn't marked good", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.applyDiffers = true;
    const state = checkedState();
    await w.run(state);
    expect(state.editors[EDITOR.label].good).toMatchObject({ version: "2.1.341" });
    expect(w.notes).toEqual(["Claude Code 2.1.342: Patch weicht ab | Installiert, aber die gepatchten Dateien sind nicht die geprüften. Bitte `bun run update-gate/update.ts status` ansehen."]);
  });

  test("11. a Marketplace that's down is logged; the installed version is still looked after", async () => {
    const w = new World();
    w.marketDown = true;
    w.fingerprint = "fp2";
    const state = checkedState();
    const summary = await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.341 remote=true", "apply /ext/cc-2.1.341 remote=true"]);
    expect(w.logs.some((l) => l.includes("HTTP 503"))).toBe(true);
    expect(summary).toContain("Marketplace");
  });

  test("12. a folder VS Code is still writing is left for the next run", async () => {
    const w = new World();
    w.complete = false;
    w.latest = "2.1.342";
    expect(await w.run(checkedState())).toContain("incomplete");
    expect(w.calls).toEqual([]);
  });

  test("a patch with --no-remote stays without the remote; an unpatched folder gets it", async () => {
    const w = new World();
    w.installed = { ...w.installed!, remote: false };
    w.latest = "2.1.342";
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toContain("check vsix 2.1.342 remote=false");
    expect(state.editors[EDITOR.label].remote).toBe(false);
  });

  test("a check holds for one feature set: the installed copy without the remote is checked without it", async () => {
    const w = new World();
    w.installed = { ...w.installed!, remote: false };
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.341 remote=false"]);
    expect(Object.keys(state.editors[EDITOR.label].checks!)).toEqual(["2.1.341@fp1", "2.1.341@fp1+no-remote"]);
  });

  test("a version whose patch doesn't come out as checked isn't made the good one", async () => {
    const w = new World();
    w.fingerprint = "fp2";
    w.applyDiffers = true;
    const state = checkedState();
    delete state.editors[EDITOR.label].good;
    expect(await w.run(state)).toContain("differs from the check");
    expect(state.editors[EDITOR.label].good).toBeUndefined();
  });

  test("a Claude Code that VS Code changed during the check isn't replaced: the next run looks again", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.onCheck = (version) => {
      if (version === "2.1.342") w.installed = { dir: "/ext/cc-2.1.343-darwin-arm64", version: "2.1.343", pinned: false, patched: false, remote: false };
    };
    const summary = await w.run(checkedState());
    expect(w.calls).not.toContain("install /vsix/cc-2.1.342.vsix");
    expect(summary).toContain("changed during the check");
  });

  test("no Claude Code: nothing happens", async () => {
    const w = new World();
    w.installed = undefined;
    expect(await w.run(emptyState())).toContain("not installed");
    expect(w.calls).toEqual([]);
  });
});

describe("pinning", () => {
  test("a gallery copy that is patched and checked is pinned in place: nothing is reinstalled", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.341-darwin-arm64", version: "2.1.341", pinned: false, patched: true, remote: true };
    w.hashes["/ext/cc-2.1.341-darwin-arm64"] = { "webview/index.js": "2.1.341@fp1" };
    const state = checkedState();
    delete state.editors[EDITOR.label].pinnedDir;
    const summary = await w.run(state);
    expect(w.calls).toEqual(["pin /ext/cc-2.1.341-darwin-arm64"]);
    expect(w.installed!.pinned).toBe(true);
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.341-darwin-arm64");
    expect(w.logs).toContain("VS Code Insiders: pinned Claude Code 2.1.341");
    expect(w.notes).toEqual([]);
    expect(summary).toBe("VS Code Insiders: 2.1.341 pinned; 2.1.341 up to date");
  });

  test("a version going back to the good one isn't pinned: the good one comes from its VSIX, pinned", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.failing["2.1.342"] = ["status dots follow the session (smoke)"];
    const state = checkedState();
    await w.run(state);
    expect(w.calls.filter((c) => c.startsWith("pin"))).toEqual([]);
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.341");
  });

  test("a pin VS Code carried over to a newer version (its Update button) is the gate's: checked, adopted, kept up to date", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342-darwin-arm64", version: "2.1.342", pinned: true, patched: false, remote: false };
    w.latest = "2.1.342";
    const state = checkedState();
    const summary = await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "apply /ext/cc-2.1.342-darwin-arm64 remote=true"]);
    expect(state.editors[EDITOR.label].good).toMatchObject({ version: "2.1.342", dir: "/ext/cc-2.1.342-darwin-arm64" });
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.342-darwin-arm64");
    expect(summary).toBe("VS Code Insiders: 2.1.342 patched; 2.1.342 up to date");
  });

  test("a pin VS Code carried over to a newer version that fails is rolled back", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342-darwin-arm64", version: "2.1.342", pinned: true, patched: false, remote: false };
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["status dot injected"];
    w.onDisk.add("/ext/cc-2.1.341");
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "reinstate /ext/cc-2.1.341"]);
    expect(w.installed).toMatchObject({ version: "2.1.341", pinned: true });
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.341");
  });

  test("a pinned copy the gate finds without a good version (its first run) is someone else's: not updated", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.341-darwin-arm64", version: "2.1.341", pinned: true, patched: false, remote: false };
    w.latest = "2.1.342";
    const state = emptyState();
    const summary = await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.341 remote=true", "apply /ext/cc-2.1.341-darwin-arm64 remote=true"]);
    expect(summary).toBe("VS Code Insiders: 2.1.341 patched; 2.1.341 pinned outside the gate: not updated");
    expect(state.editors[EDITOR.label].pinnedDir).toBeUndefined();
  });

  test("a version someone else pinned (Install Specific Version…) stays: kept patched, not updated", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.340-darwin-arm64", version: "2.1.340", pinned: true, patched: false, remote: false };
    w.latest = "2.1.342";
    const state = checkedState();
    const summary = await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.340 remote=true", "apply /ext/cc-2.1.340-darwin-arm64 remote=true"]);
    expect(summary).toContain("2.1.340 pinned outside the gate: not updated");
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.341");
  });

  test("a version someone else pinned that fails is patched as far as it goes, not rolled back", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.340-darwin-arm64", version: "2.1.340", pinned: true, patched: false, remote: false };
    w.failing["2.1.340"] = ["drafts kept per session"];
    w.onDisk.add("/ext/cc-2.1.341");
    await w.run(checkedState());
    expect(w.calls).toEqual(["check dir 2.1.340 remote=true", "apply /ext/cc-2.1.340-darwin-arm64 remote=true"]);
    expect(w.notes).toEqual(["Claude Code 2.1.340 nur teilweise gepatcht | Es fehlt: Entwürfe pro Session. Fenster neu laden; der Patch muss angepasst werden."]);
  });
});

describe("after the second review", () => {
  test("the pin is written down before it is set, so a run stopped right after still knows it as its own", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.341-darwin-arm64", version: "2.1.341", pinned: false, patched: true, remote: true };
    w.hashes["/ext/cc-2.1.341-darwin-arm64"] = { "webview/index.js": "2.1.341@fp1" };
    const state = checkedState();
    delete state.editors[EDITOR.label].pinnedDir;
    await w.run(state);
    const pinAt = w.calls.indexOf("pin /ext/cc-2.1.341-darwin-arm64");
    expect(pinAt).toBeGreaterThanOrEqual(0);
    const before = w.saved.find((x) => x.calls <= pinAt && x.state.editors[EDITOR.label].pinnedDir === "/ext/cc-2.1.341-darwin-arm64");
    expect(before?.state.editors[EDITOR.label].good?.version).toBe("2.1.341");
  });

  test("an installed version is written down right after the install", async () => {
    const w = new World();
    w.latest = "2.1.342";
    await w.run(checkedState());
    const installAt = w.calls.indexOf("install /vsix/cc-2.1.342.vsix");
    const after = w.saved.find((x) => x.calls > installAt && x.state.editors[EDITOR.label].pinnedDir === "/ext/cc-2.1.342");
    expect(after?.state.editors[EDITOR.label].good?.version).toBe("2.1.342");
  });

  test("a VSIX rollback whose run stopped before writing the state: still the gate's pin, and updates go on", async () => {
    const w = new World();
    // The state as written before the rollback: good was 2.1.341 in its gallery folder, now gone.
    const state = checkedState();
    state.editors[EDITOR.label].good = { version: "2.1.341", dir: "/ext/cc-2.1.341-darwin-arm64", entry: { at: "/ext/cc-2.1.341-darwin-arm64" } };
    state.editors[EDITOR.label].pinnedDir = "/ext/cc-2.1.341-darwin-arm64";
    // On disk: the rollback's VSIX copy of 2.1.341, pinned by the CLI and patched.
    w.installed = { dir: "/ext/cc-2.1.341", version: "2.1.341", pinned: true, patched: true, remote: true };
    w.latest = "2.1.343";
    const summary = await w.run(state);
    expect(summary).not.toContain("outside");
    expect(w.calls).toContain("install /vsix/cc-2.1.343.vsix");
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.343");
  });

  test("a version someone else pinned doesn't become the good one", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.340-darwin-arm64", version: "2.1.340", pinned: true, patched: false, remote: false };
    const state = checkedState();
    await w.run(state);
    expect(w.calls).toContain("apply /ext/cc-2.1.340-darwin-arm64 remote=true");
    expect(state.editors[EDITOR.label].good?.version).toBe("2.1.341");
  });

  test("the installed folder is taken off .obsolete: VS Code would delete it at its next start", async () => {
    const w = new World();
    w.obsolete.add("/ext/cc-2.1.341");
    w.obsolete.add("/ext/cc-2.1.340");
    const summary = await w.run(checkedState());
    expect(w.calls).toEqual(["unobsolete /ext/cc-2.1.341"]);
    expect([...w.obsolete]).toEqual(["/ext/cc-2.1.340"]);
    expect(summary).toBe("VS Code Insiders: 2.1.341 up to date");
  });

  test("Claude Code changing during the rollback's check: nothing patched or pinned, the next run looks again", async () => {
    const w = new World();
    w.fingerprint = "fp2";
    w.installed = { dir: "/ext/cc-2.1.342-darwin-arm64", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.latest = "2.1.343";
    w.failing["2.1.342"] = ["isOpen forced true"];
    w.onDisk.add("/ext/cc-2.1.341");
    w.onCheck = (version) => {
      if (version === "2.1.341") w.installed = { dir: "/ext/cc-2.1.343-darwin-arm64", version: "2.1.343", pinned: false, patched: false, remote: false };
    };
    const summary = await w.run(checkedState());
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "check dir 2.1.341 remote=true"]);
    expect(w.notes).toEqual([]);
    expect(summary).toBe("VS Code Insiders: Claude Code changed during the check of 2.1.341: next run; Claude Code changed during this run: next run");
  });

  test("a failure the smoke test couldn't confirm holds the version for now; the next run checks it again", async () => {
    const w = new World();
    w.latest = "2.1.342";
    w.failing["2.1.342"] = ["status dots follow the session (smoke)"];
    w.unconfirmed.add("2.1.342");
    const state = checkedState();
    await w.run(state);
    expect(state.editors[EDITOR.label].held).toMatchObject({ version: "2.1.342", retry: true });
    expect(state.editors[EDITOR.label].checks?.["2.1.342@fp1"]).toBeUndefined();
    delete w.failing["2.1.342"];
    w.calls = [];
    await w.run(state);
    expect(w.calls).toEqual(["download 2.1.342", "check vsix 2.1.342 remote=true", "install /vsix/cc-2.1.342.vsix", "apply /ext/cc-2.1.342 remote=true", "obsolete keep /ext/cc-2.1.342"]);
    expect(state.editors[EDITOR.label].held).toBeUndefined();
  });

  test("an upgrade takes a check already made for the same version and patcher", async () => {
    const w = new World();
    w.latest = "2.1.342";
    const state = checkedState();
    state.editors[EDITOR.label].checks!["2.1.342@fp1"] = { version: "2.1.342", fingerprint: "fp1", ok: true, failed: [], warnings: [], at: "x", outputs: { "webview/index.js": "2.1.342@fp1" } };
    await w.run(state);
    expect(w.calls).toEqual(["download 2.1.342", "install /vsix/cc-2.1.342.vsix", "apply /ext/cc-2.1.342 remote=true", "obsolete keep /ext/cc-2.1.342"]);
  });
});

describe("pinOf", () => {
  const at = (dir: string, version: string, pinned = true): Installed => ({ dir, version, pinned, patched: true, remote: true });
  const st = { good: { version: "2.1.341" }, pinnedDir: "/ext/cc-2.1.341" };
  test("unpinned, the gate's own pin, a pin carried over to a newer version, someone else's", () => {
    expect(pinOf(at("/ext/cc-2.1.342", "2.1.342", false), st)).toBe("none");
    expect(pinOf(at("/ext/cc-2.1.341", "2.1.341"), st)).toBe("gate");
    expect(pinOf(at("/ext/cc-2.1.342-darwin-arm64", "2.1.342"), st)).toBe("gate");
    expect(pinOf(at("/ext/cc-2.1.340", "2.1.340"), st)).toBe("outside");
    expect(pinOf(at("/ext/cc-2.1.342", "2.1.342"), {})).toBe("outside");
  });

  test("a pin on the good version in another folder is the gate's: a VSIX it installed before its run stopped", () => {
    expect(pinOf(at("/ext/cc-2.1.341-darwin-arm64", "2.1.341"), st)).toBe("gate");
  });
});

describe("rollback", () => {
  /** 2.1.341 is good and patched in its folder; VS Code put 2.1.342 in by itself, unpinned. */
  function outside(w: World, failed = ["isOpen forced true"]): GateState {
    w.installed = { dir: "/ext/cc-2.1.342-darwin-arm64", version: "2.1.342", pinned: false, patched: false, remote: false, entry: { at: "/ext/cc-2.1.342-darwin-arm64" } };
    w.latest = "2.1.342";
    w.failing["2.1.342"] = failed;
    w.onDisk.add("/ext/cc-2.1.341");
    return checkedState();
  }

  test("goes back in place while the good folder is there: nothing downloaded, extracted or deleted", async () => {
    const w = new World();
    const state = outside(w);
    const summary = await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "reinstate /ext/cc-2.1.341"]);
    expect(w.installed).toMatchObject({ dir: "/ext/cc-2.1.341", version: "2.1.341", pinned: true });
    expect(state.editors[EDITOR.label].held).toMatchObject({ version: "2.1.342", failed: ["isOpen forced true"] });
    expect(state.editors[EDITOR.label].pinnedDir).toBe("/ext/cc-2.1.341");
    expect(w.notes).toEqual(["Claude Code 2.1.342 zurückgerollt | Kam ohne die Update-Schleuse und passt nicht zum Patch (Sessions-Panel). Zurück auf 2.1.341: Fenster neu laden."]);
    expect(summary).toBe("VS Code Insiders: 2.1.342 failed (Sessions-Panel), rolled back to 2.1.341; 2.1.342 held (Sessions-Panel), on 2.1.341");
  });

  test("in place, the good folder is checked with the current patcher first, and patched again if its patch is older", async () => {
    const w = new World();
    const state = outside(w);
    w.fingerprint = "fp2";
    delete w.hashes["/ext/cc-2.1.341"];
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "check dir 2.1.341 remote=true", "reinstate /ext/cc-2.1.341", "apply /ext/cc-2.1.341 remote=true"]);
    expect(w.notes.some((n) => n.includes("weicht ab"))).toBe(false);
  });

  test("the good version failing too with the current patcher: no rollback, a partial patch", async () => {
    const w = new World();
    const state = outside(w);
    w.fingerprint = "fp2";
    w.failing["2.1.341"] = ["status dot injected"];
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "check dir 2.1.341 remote=true", "apply /ext/cc-2.1.342-darwin-arm64 remote=true", "pin /ext/cc-2.1.342-darwin-arm64"]);
    expect(w.notes).toEqual(["Claude Code 2.1.342 nur teilweise gepatcht | Es fehlt: Sessions-Panel. Fenster neu laden; der Patch muss angepasst werden."]);
  });

  test("a rollback that fails leaves the version patched as far as it goes, says why, and is tried again", async () => {
    const w = new World();
    const state = outside(w);
    w.onDisk.clear();
    w.downloadFails = true;
    await w.run(state);
    expect(w.calls).toEqual(["check dir 2.1.342 remote=true", "download 2.1.341", "apply /ext/cc-2.1.342-darwin-arm64 remote=true", "pin /ext/cc-2.1.342-darwin-arm64"]);
    expect(w.notes).toEqual(["Claude Code 2.1.342 nur teilweise gepatcht | Es fehlt: Sessions-Panel. Zurück auf 2.1.341 ging nicht (HTTP 503). Fenster neu laden; der Patch muss angepasst werden."]);
    w.calls = [];
    w.downloadFails = false;
    await w.run(state);
    expect(w.calls).toEqual(["download 2.1.341", "install /vsix/cc-2.1.341.vsix", "apply /ext/cc-2.1.341 remote=true", "obsolete keep /ext/cc-2.1.341"]);
    expect(w.notes[1]).toStartWith("Claude Code 2.1.342 zurückgerollt");
  });

  test("a patcher that breaks on a version from outside: said so, and the run goes on", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.failing["2.1.342"] = ["patcher threw: TypeError: x is undefined"];
    w.applyThrows = true;
    const state = emptyState();
    const summary = await w.run(state);
    expect(w.notes).toEqual(["Claude Code 2.1.342 nicht gepatcht | Der Patcher bricht ab (x is undefined). Der Patch muss angepasst werden."]);
    expect(summary).toBe("VS Code Insiders: 2.1.342 not patched (the patcher broke: x is undefined); 2.1.342 pinned; 2.1.342 up to date");
    expect(state.failingSince).toBe("2026-12-10T20:00:00.000Z");
  });

  test("this patcher's own partial patch isn't announced again as a failing patcher", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.failing["2.1.342"] = ["drafts kept per session"];
    const state = emptyState();
    await w.run(state);
    await w.run(state);
    expect(w.notes).toEqual(["Claude Code 2.1.342 nur teilweise gepatcht | Es fehlt: Entwürfe pro Session. Fenster neu laden; der Patch muss angepasst werden."]);
  });

  test("the same version coming back again is rolled back again, and said again the next day", async () => {
    const w = new World();
    const state = outside(w);
    await w.run(state);
    const again = () => {
      w.installed = { dir: "/ext/cc-2.1.342-darwin-arm64", version: "2.1.342", pinned: false, patched: false, remote: false, entry: { at: "/ext/cc-2.1.342-darwin-arm64" } };
    };
    again();
    await w.run(state);
    expect(w.installed!.version).toBe("2.1.341");
    expect(w.notes.length).toBe(1);
    again();
    w.now = new Date("2026-12-11T20:00:00Z");
    await w.run(state);
    expect(w.notes.length).toBe(2);
  });
});

describe("a gate that keeps failing", () => {
  test("says so once after a day of runs that all failed; a run without an error starts over", async () => {
    const w = new World();
    w.marketDown = true;
    const state = checkedState();
    const at = (h: number) => new Date(Date.parse("2026-12-10T08:00:00Z") + h * 3600_000);
    for (const h of [0, 12, 23]) {
      w.now = at(h);
      await w.run(state);
    }
    expect(state.failingSince).toBe(at(0).toISOString());
    expect(w.notes).toEqual([]);
    w.now = at(25);
    await w.run(state);
    w.now = at(26);
    await w.run(state);
    expect(w.notes).toEqual([
      "Update-Schleuse läuft nicht sauber | Seit über einem Tag endet jeder Lauf mit einem Fehler, zuletzt: VS Code Insiders: Marketplace: HTTP 503. Neue Claude-Code-Versionen kommen so nicht an.",
    ]);
    w.marketDown = false;
    w.now = at(27);
    await w.run(state);
    expect(state.failingSince).toBeUndefined();
  });
});

describe("pauseForEdits", () => {
  const notes: string[] = [];
  const note = (subtitle: string, message: string) => notes.push(`${subtitle} | ${message}`);
  const at = (h: number) => new Date(Date.parse("2026-12-10T08:00:00Z") + h * 3600_000);

  test("waits quietly for a day, then says so once; a full pass ends the pause", async () => {
    notes.length = 0;
    const state = checkedState();
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(0), note);
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(23), note);
    expect(state.pausedSince).toBe(at(0).toISOString());
    expect(notes).toEqual([]);

    pauseForEdits(state, { dirty: ["patch.ts", "remote-bridge/bridge.js", "update-gate/update.ts", "update-gate/lib/gate.ts"] }, at(25), note);
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(30), note);
    expect(notes).toEqual([
      "Update-Schleuse pausiert | Der Patcher hat nicht committete Änderungen (patch.ts, remote-bridge/bridge.js, update-gate/update.ts …). Neue Claude-Code-Versionen warten, bis sie committet sind.",
    ]);

    await new World().run(state);
    expect(state.pausedSince).toBeUndefined();
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(40), note);
    expect(state.pausedSince).toBe(at(40).toISOString());
    expect(notes.length).toBe(1);
  });

  test("a Claude Code left unpatched while the gate waits is said at once, once per version", () => {
    notes.length = 0;
    const state = checkedState();
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(0), note, [{ label: "VS Code Insiders", version: "2.1.342" }]);
    pauseForEdits(state, { dirty: ["patch.ts"] }, at(1), note, [{ label: "VS Code Insiders", version: "2.1.342" }]);
    expect(notes).toEqual(["Claude Code 2.1.342 ist nicht gepatcht | VS Code Insiders: Die Update-Schleuse wartet (nicht committete Änderungen am Patcher) und patcht bis dahin nichts."]);
  });

  test("a checkout that isn't main, or a rebase going on, is said as such", () => {
    notes.length = 0;
    const state = checkedState();
    pauseForEdits(state, { dirty: [], blocked: "checked out: feature-x, not main" }, at(0), note);
    pauseForEdits(state, { dirty: [], blocked: "checked out: feature-x, not main" }, at(24), note);
    expect(notes).toEqual([
      "Update-Schleuse pausiert | Der Patcher-Stand ist gerade nicht freigegeben (checked out: feature-x, not main). Neue Claude-Code-Versionen warten, bis main wieder ausgecheckt ist und nichts mehr in Arbeit ist.",
    ]);
  });

  test("when git fails, the notice says so instead of naming files", () => {
    notes.length = 0;
    const state = checkedState();
    pauseForEdits(state, { dirty: [], error: "git status failed: xcrun: error: invalid active developer path" }, at(0), note);
    pauseForEdits(state, { dirty: [], error: "git status failed: xcrun: error: invalid active developer path" }, at(24), note);
    expect(notes).toEqual([
      "Update-Schleuse pausiert | Der Patcher lässt sich nicht prüfen (git status failed: xcrun: error: invalid active developer path). Neue Claude-Code-Versionen warten, bis das behoben ist.",
    ]);
  });
});
