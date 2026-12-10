// One gate pass against a simulated editor, Marketplace and patcher: every side effect is a fake.
import { describe, expect, test } from "bun:test";
import type { PatchReport } from "../../patch.ts";
import type { CheckResult, Source } from "../lib/check.ts";
import type { GatedEditor, Installed } from "../lib/editors.ts";
import { pauseForEdits, runGate, type GateDeps } from "../lib/gate.ts";
import { emptyState, type GateState } from "../lib/state.ts";

const EDITOR: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir: "/ext", cli: "/bin/code", cliArgs: [], appVersion: "1.151.0" };

class World {
  installed: Installed | undefined = { dir: "/ext/cc-2.1.341", version: "2.1.341", pinned: true, patched: true, remote: true };
  latest: string | undefined = "2.1.341";
  marketDown = false;
  complete = true;
  fingerprint = "fp1";
  /** Failed checks per version (missing: passes). */
  failing: Record<string, string[]> = {};
  /** apply() writes something other than the check's outputs. */
  applyDiffers = false;
  hashes: Record<string, Record<string, string>> = { "/ext/cc-2.1.341": { "webview/index.js": "2.1.341@fp1" } };
  calls: string[] = [];
  notes: string[] = [];
  logs: string[] = [];

  outputs(version: string) {
    return { "webview/index.js": `${version}@${this.fingerprint}` };
  }
  deps(): GateDeps {
    const versionOf = (src: Source) => ("vsix" in src ? src.vsix.match(/(\d+\.\d+\.\d+)/)![1] : this.installed!.version);
    return {
      editors: () => [EDITOR],
      installed: () => (this.installed ? { ...this.installed } : undefined),
      waitComplete: async () => this.complete,
      latest: async () => {
        if (this.marketDown) throw new Error("HTTP 503");
        return this.latest ? { version: this.latest } : undefined;
      },
      download: async (version) => {
        this.calls.push(`download ${version}`);
        return `/vsix/cc-${version}.vsix`;
      },
      check: async (src, remote): Promise<CheckResult> => {
        const version = versionOf(src);
        this.calls.push(`check ${"vsix" in src ? "vsix" : "dir"} ${version} remote=${remote}`);
        const failed = this.failing[version] ?? [];
        return { ok: failed.length === 0, version, failed, warnings: [], outputs: this.outputs(version) };
      },
      install: (_e, vsix) => {
        this.calls.push(`install ${vsix}`);
        const version = vsix.match(/(\d+\.\d+\.\d+)/)![1];
        this.installed = { dir: `/ext/cc-${version}`, version, pinned: true, patched: false, remote: false };
      },
      apply: (dir, remote): PatchReport => {
        this.calls.push(`apply ${dir} remote=${remote}`);
        const version = dir.match(/(\d+\.\d+\.\d+)/)![1];
        this.hashes[dir] = this.applyDiffers ? { "webview/index.js": "something else" } : this.outputs(version);
        if (this.installed?.dir === dir) this.installed = { ...this.installed, patched: true, remote };
        const failed = this.failing[version] ?? [];
        return { ok: true, checks: failed.map((f) => [f, false]), failed };
      },
      hashes: (dir) => this.hashes[dir] ?? {},
      markObsolete: (_extDir, keep) => this.calls.push(`obsolete keep ${keep}`),
      pin: (_e, dir) => {
        this.calls.push(`pin ${dir}`);
        if (this.installed?.dir !== dir || this.installed.pinned) return false;
        this.installed = { ...this.installed, pinned: true };
        return true;
      },
      notify: (subtitle, message) => this.notes.push(`${subtitle} | ${message}`),
      log: (line) => this.logs.push(line),
      fingerprint: this.fingerprint,
      now: () => new Date("2026-12-10T20:00:00Z"),
    };
  }
  async run(state: GateState) {
    return runGate(this.deps(), state);
  }
}

/** A state in which 2.1.341 has passed with fp1 and is the good version. */
function checkedState(): GateState {
  const state = emptyState();
  state.editors[EDITOR.label] = {
    good: { version: "2.1.341" },
    remote: true,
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
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.342" });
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
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.342" });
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
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.343" });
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
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.342" });
  });

  test("7. an unpatched version from outside that fails goes back to the good one", async () => {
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
    expect(state.editors[EDITOR.label].good).toEqual({ version: "2.1.341" });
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
    expect(w.calls[1]).toBe("check vsix 2.1.342 remote=false");
    expect(state.editors[EDITOR.label].remote).toBe(false);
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
    const summary = await w.run(state);
    expect(w.calls).toEqual(["pin /ext/cc-2.1.341-darwin-arm64"]);
    expect(w.installed!.pinned).toBe(true);
    expect(w.logs).toContain("VS Code Insiders: pinned Claude Code 2.1.341");
    expect(w.notes).toEqual([]);
    expect(summary).toBe("VS Code Insiders: 2.1.341 pinned; 2.1.341 up to date");
  });

  test("a version going back to the good one isn't pinned: the good one comes from its VSIX, pinned", async () => {
    const w = new World();
    w.installed = { dir: "/ext/cc-2.1.342", version: "2.1.342", pinned: false, patched: false, remote: false };
    w.failing["2.1.342"] = ["status dots follow the session (smoke)"];
    await w.run(checkedState());
    expect(w.calls.filter((c) => c.startsWith("pin"))).toEqual([]);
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
