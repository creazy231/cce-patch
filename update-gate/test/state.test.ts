import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { acquireLock, emptyState, gateHome, loadState, lockFile, pruneVsix, saveState, stateFile, vsixDir } from "../lib/state.ts";

let home = "";
const saved = process.env.CCE_PATCH_HOME;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cce-gate-home-"));
  process.env.CCE_PATCH_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CCE_PATCH_HOME;
  else process.env.CCE_PATCH_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("state", () => {
  test("lives under CCE_PATCH_HOME and round-trips", () => {
    expect(gateHome()).toBe(home);
    expect(stateFile()).toBe(join(home, "update-gate.json"));
    const state = emptyState();
    state.editors["VS Code Insiders"] = { good: { version: "2.1.341", dir: "/ext/cc-2.1.341", entry: { identifier: { id: "anthropic.claude-code" } } }, remote: true, pinnedDir: "/ext/cc-2.1.341" };
    state.failingSince = "2026-12-10T17:00:00.000Z";
    state.notified["ready:2.1.341"] = "2026-12-10T18:00:00.000Z";
    saveState(state);
    expect(loadState()).toEqual(state);
    expect(readdirSync(home).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  test("a missing or broken state file reads as an empty state", () => {
    expect(loadState()).toEqual(emptyState());
    writeFileSync(stateFile(), "{broken");
    expect(loadState()).toEqual(emptyState());
    writeFileSync(stateFile(), JSON.stringify({ editors: 5 }));
    expect(loadState()).toEqual(emptyState());
  });
});

describe("lock", () => {
  test("only one holder at a time", () => {
    const release = acquireLock();
    expect(release).toBeFunction();
    expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
    expect(acquireLock({ pid: process.pid + 1 })).toBeUndefined();
    release!();
    expect(existsSync(lockFile())).toBe(false);
    const again = acquireLock();
    expect(again).toBeFunction();
    again!();
  });

  test("a dead holder's lock is taken over", () => {
    writeFileSync(lockFile(), "999999");
    const release = acquireLock();
    expect(release).toBeFunction();
    release!();
  });

  test("a lock older than any run is taken over, though its pid lives (reused by another program)", () => {
    writeFileSync(lockFile(), String(process.pid));
    expect(acquireLock({ pid: process.pid + 1 })).toBeUndefined();
    const old = new Date(Date.now() - 3 * 3600_000);
    utimesSync(lockFile(), old, old);
    const release = acquireLock({ pid: process.pid + 1 });
    expect(release).toBeFunction();
    expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid + 1));
    release!();
  });
});

describe("pruneVsix", () => {
  test("keeps the named versions and the newest, removes the rest and leftovers", () => {
    mkdirSync(vsixDir(), { recursive: true });
    for (const v of ["2.1.338", "2.1.339", "2.1.340", "2.1.341", "2.1.342", "2.1.9"]) writeFileSync(join(vsixDir(), `anthropic.claude-code-${v}-darwin-arm64.vsix`), "x");
    writeFileSync(join(vsixDir(), "anthropic.claude-code-2.1.343-darwin-arm64.vsix.part"), "x");
    pruneVsix(["2.1.338"], 2);
    expect(readdirSync(vsixDir()).sort()).toEqual([
      "anthropic.claude-code-2.1.338-darwin-arm64.vsix",
      "anthropic.claude-code-2.1.341-darwin-arm64.vsix",
      "anthropic.claude-code-2.1.342-darwin-arm64.vsix",
    ]);
  });

  test("no folder, nothing to do", () => {
    expect(() => pruneVsix([], 2)).not.toThrow();
  });
});
