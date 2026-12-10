// Which Claude Code folder an editor runs: the one its extensions.json names, not the newest.
// A VSIX install (the update gate's, or a rollback) leaves the other versions' folders on disk.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { activeExtensionDir, compareVersions, isClaudeCodeFolder } from "../patch.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function extensionsDir(folders: string[], json?: unknown, obsolete?: Record<string, boolean>): string {
  const dir = mkdtempSync(join(tmpdir(), "cce-active-"));
  dirs.push(dir);
  for (const f of folders) mkdirSync(join(dir, f));
  if (json !== undefined) writeFileSync(join(dir, "extensions.json"), JSON.stringify(json));
  if (obsolete) writeFileSync(join(dir, ".obsolete"), JSON.stringify(obsolete));
  return dir;
}

const entry = (version: string, relativeLocation: string, id = "anthropic.claude-code") => ({
  identifier: { id },
  version,
  relativeLocation,
  location: { $mid: 1, path: `/elsewhere/${relativeLocation}`, scheme: "file" },
});

describe("activeExtensionDir", () => {
  test("picks the folder extensions.json names, not the newest", () => {
    const dir = extensionsDir(
      ["anthropic.claude-code-2.1.341-darwin-arm64", "anthropic.claude-code-2.1.340"],
      [entry("1.0.2", "cce-patch.claude-commit-message-1.0.2", "cce-patch.claude-commit-message"), entry("2.1.340", "anthropic.claude-code-2.1.340")],
    );
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.340"));
  });

  test("matches the extension id in any case", () => {
    const dir = extensionsDir(["anthropic.claude-code-2.1.341", "anthropic.claude-code-2.1.340"], [entry("2.1.340", "anthropic.claude-code-2.1.340", "Anthropic.claude-code")]);
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.340"));
  });

  test("uses location.path's folder name when relativeLocation is missing", () => {
    const dir = extensionsDir(["anthropic.claude-code-2.1.341", "anthropic.claude-code-2.1.340"], [
      { identifier: { id: "anthropic.claude-code" }, version: "2.1.340", location: { path: "/x/anthropic.claude-code-2.1.340" } },
    ]);
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.340"));
  });

  test("skips .obsolete folders when there is no extensions.json", () => {
    const dir = extensionsDir(["anthropic.claude-code-2.1.341-darwin-arm64", "anthropic.claude-code-2.1.340-darwin-arm64"], undefined, {
      "anthropic.claude-code-2.1.341-darwin-arm64": true,
    });
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.340-darwin-arm64"));
  });

  test("falls back to the newest folder", () => {
    const dir = extensionsDir(["anthropic.claude-code-2.1.9", "anthropic.claude-code-2.1.341-darwin-arm64", "anthropic.claude-code-2.1.40"]);
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.341-darwin-arm64"));
  });

  test("ignores an extensions.json entry whose folder is gone, and a broken extensions.json", () => {
    const gone = extensionsDir(["anthropic.claude-code-2.1.340"], [entry("2.1.341", "anthropic.claude-code-2.1.341")]);
    expect(activeExtensionDir(gone)).toBe(join(gone, "anthropic.claude-code-2.1.340"));
    const broken = extensionsDir(["anthropic.claude-code-2.1.340"]);
    writeFileSync(join(broken, "extensions.json"), "{not json");
    expect(activeExtensionDir(broken)).toBe(join(broken, "anthropic.claude-code-2.1.340"));
  });

  test("an extensions.json without Claude Code means it was uninstalled, though its folder is still there", () => {
    // VS Code removes the entry and lists the folder in .obsolete; it deletes the folder at its next start.
    const dir = extensionsDir(["anthropic.claude-code-2.1.341-darwin-arm64"], [entry("1.0.2", "cce-patch.claude-commit-message-1.0.2", "cce-patch.claude-commit-message")], {
      "anthropic.claude-code-2.1.341-darwin-arm64": true,
    });
    expect(activeExtensionDir(dir)).toBeUndefined();
    const unlisted = extensionsDir(["anthropic.claude-code-2.1.341-darwin-arm64"], []);
    expect(activeExtensionDir(unlisted)).toBeUndefined();
  });

  test("never falls back to a folder .obsolete lists", () => {
    const dir = extensionsDir(["anthropic.claude-code-2.1.341-darwin-arm64"], undefined, { "anthropic.claude-code-2.1.341-darwin-arm64": true });
    expect(activeExtensionDir(dir)).toBeUndefined();
    const gone = extensionsDir(["anthropic.claude-code-2.1.340"], [entry("2.1.341", "anthropic.claude-code-2.1.341")], { "anthropic.claude-code-2.1.340": true });
    expect(activeExtensionDir(gone)).toBeUndefined();
  });

  test("folders of other extensions whose name starts the same don't count", () => {
    const dir = extensionsDir(["anthropic.claude-code-insiders-9.9.9", "anthropic.claude-code-2.1.340"]);
    expect(activeExtensionDir(dir)).toBe(join(dir, "anthropic.claude-code-2.1.340"));
  });

  test("no Claude Code folder, no folder at all", () => {
    expect(activeExtensionDir(extensionsDir(["other.ext-1.0.0"]))).toBeUndefined();
    expect(activeExtensionDir(join(tmpdir(), "cce-no-such-dir-xyz"))).toBeUndefined();
  });
});

describe("isClaudeCodeFolder", () => {
  test("Claude Code's folders, with or without a platform, and nothing else", () => {
    expect(isClaudeCodeFolder("anthropic.claude-code-2.1.341-darwin-arm64")).toBe(true);
    expect(isClaudeCodeFolder("anthropic.claude-code-2.1.341")).toBe(true);
    expect(isClaudeCodeFolder("anthropic.claude-code-2.1.341-linux-x64")).toBe(true);
    expect(isClaudeCodeFolder("anthropic.claude-code-insiders-9.9.9")).toBe(false);
    expect(isClaudeCodeFolder("anthropic.claude-code")).toBe(false);
    expect(isClaudeCodeFolder("extensions.json")).toBe(false);
    expect(isClaudeCodeFolder("anthropic.claude-code-2.1.341.vsix")).toBe(false);
  });
});

describe("compareVersions", () => {
  test("numeric, and folder names work too", () => {
    expect(compareVersions("2.1.341", "2.1.340")).toBeGreaterThan(0);
    expect(compareVersions("2.1.340", "2.1.340")).toBe(0);
    expect(compareVersions("anthropic.claude-code-2.1.9", "anthropic.claude-code-2.1.10-darwin-arm64")).toBeLessThan(0);
    expect(compareVersions("3.0.0", "2.99.99")).toBeGreaterThan(0);
  });
});
