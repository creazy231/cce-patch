import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { GatedEditor } from "../lib/editors.ts";
import { releasePins } from "../lib/release.ts";
import { emptyState, loadState, saveState } from "../lib/state.ts";

let root = "";
const saved = process.env.CCE_PATCH_HOME;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cce-release-"));
  process.env.CCE_PATCH_HOME = join(root, "home");
});
afterEach(() => {
  if (saved === undefined) delete process.env.CCE_PATCH_HOME;
  else process.env.CCE_PATCH_HOME = saved;
  rmSync(root, { recursive: true, force: true });
});

function editor(folder: string, pinned: boolean): GatedEditor {
  const extDir = join(root, "ext");
  const dir = join(extDir, folder);
  mkdirSync(join(dir, "webview"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: folder.match(/\d+\.\d+\.\d+/)![0] }));
  writeFileSync(join(dir, "extension.js"), "x");
  writeFileSync(join(dir, "webview", "index.js"), "x");
  writeFileSync(join(extDir, "extensions.json"), JSON.stringify([{ identifier: { id: "anthropic.claude-code" }, relativeLocation: folder, metadata: { pinned } }]));
  return { key: "insiders", label: "VS Code Insiders", extDir, cliArgs: [] };
}
const pinnedNow = (e: GatedEditor) => JSON.parse(readFileSync(join(e.extDir, "extensions.json"), "utf8"))[0].metadata.pinned;

describe("releasePins", () => {
  test("takes off the pin the gate set, and forgets it", () => {
    const e = editor("anthropic.claude-code-2.1.341-darwin-arm64", true);
    const state = emptyState();
    state.editors[e.label] = { pinnedDir: join(e.extDir, "anthropic.claude-code-2.1.341-darwin-arm64") };
    saveState(state);
    expect(releasePins([e])).toEqual(["VS Code Insiders: Claude Code 2.1.341"]);
    expect(pinnedNow(e)).toBe(false);
    expect(loadState().editors[e.label].pinnedDir).toBeUndefined();
  });

  test("a pin someone else set stays (another folder than the gate pinned)", () => {
    const e = editor("anthropic.claude-code-2.1.340-darwin-arm64", true);
    const state = emptyState();
    state.editors[e.label] = { pinnedDir: join(e.extDir, "anthropic.claude-code-2.1.341-darwin-arm64") };
    saveState(state);
    expect(releasePins([e])).toEqual([]);
    expect(pinnedNow(e)).toBe(true);
  });

  test("a pin on the good version in a folder a stopped run didn't write down is the gate's: taken off", () => {
    const e = editor("anthropic.claude-code-2.1.341", true);
    const state = emptyState();
    state.editors[e.label] = { good: { version: "2.1.341" }, pinnedDir: join(e.extDir, "anthropic.claude-code-2.1.341-darwin-arm64") };
    saveState(state);
    expect(releasePins([e])).toEqual(["VS Code Insiders: Claude Code 2.1.341"]);
    expect(pinnedNow(e)).toBe(false);
  });

  test("an older version someone pinned stays", () => {
    const e = editor("anthropic.claude-code-2.1.340-darwin-arm64", true);
    const state = emptyState();
    state.editors[e.label] = { good: { version: "2.1.341" }, pinnedDir: join(e.extDir, "anthropic.claude-code-2.1.341-darwin-arm64") };
    saveState(state);
    expect(releasePins([e])).toEqual([]);
    expect(pinnedNow(e)).toBe(true);
  });

  test("a gate that never ran: nothing is read or written", () => {
    const e = editor("anthropic.claude-code-2.1.341-darwin-arm64", true);
    expect(releasePins([e])).toEqual([]);
    expect(pinnedNow(e)).toBe(true);
  });
});
