import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gatedEditors, installed, installVsix, markObsolete, pinInstalled, reinstate, unobsolete, unpinInstalled, waitComplete, type GatedEditor } from "../lib/editors.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cce-editors-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function claudeFolder(extDir: string, name: string, version: string): string {
  const dir = join(extDir, name);
  mkdirSync(join(dir, "webview"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version }));
  writeFileSync(join(dir, "extension.js"), "x");
  writeFileSync(join(dir, "webview", "index.js"), "x");
  return dir;
}

describe("gatedEditors", () => {
  test("VS Code Insiders and VS Code, where the app and its CLI are", () => {
    const apps = join(root, "Applications");
    const app = join(apps, "Visual Studio Code - Insiders.app", "Contents", "Resources", "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    writeFileSync(join(app, "bin", "code"), "#!/bin/sh\n");
    writeFileSync(join(app, "product.json"), JSON.stringify({ version: "1.151.0-insider" }));
    mkdirSync(join(apps, "Visual Studio Code.app"), { recursive: true }); // no CLI: not gated
    expect(gatedEditors(join(root, "home"), [apps])).toEqual([
      { key: "insiders", label: "VS Code Insiders", extDir: join(root, "home", ".vscode-insiders", "extensions"), cli: join(app, "bin", "code"), cliArgs: [], appVersion: "1.151.0-insider" },
    ]);
  });
});

describe("installed", () => {
  test("the folder extensions.json names, its version, pin, patch and remote", () => {
    const extDir = join(root, "ext");
    claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    const dir = claudeFolder(extDir, "anthropic.claude-code-2.1.340", "2.1.340");
    const entry = { identifier: { id: "anthropic.claude-code" }, version: "2.1.340", relativeLocation: "anthropic.claude-code-2.1.340", metadata: { pinned: true, source: "vsix" } };
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([entry]));
    const editor: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir, cliArgs: [] };
    expect(installed(editor)).toEqual({ dir, version: "2.1.340", pinned: true, patched: false, remote: false, entry });
    writeFileSync(join(dir, "webview", "index.js.bak"), "original");
    mkdirSync(join(dir, "cce-remote"));
    expect(installed(editor)).toMatchObject({ patched: true, remote: true });
  });

  test("a gallery install isn't pinned; no Claude Code is undefined", () => {
    const extDir = join(root, "ext");
    claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([
      { identifier: { id: "anthropic.claude-code" }, version: "2.1.341", relativeLocation: "anthropic.claude-code-2.1.341-darwin-arm64", metadata: { pinned: false, source: "gallery" } },
    ]));
    expect(installed({ key: "insiders", label: "x", extDir, cliArgs: [] })?.pinned).toBe(false);
    expect(installed({ key: "insiders", label: "x", extDir: join(root, "none"), cliArgs: [] })).toBeUndefined();
  });
});

describe("pinInstalled", () => {
  test("sets the pin on the folder's own entry and keeps everything else, folder included", () => {
    const extDir = join(root, "ext");
    const dir = claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    const other = { identifier: { id: "ms-python.python" }, version: "2025.1.0", relativeLocation: "ms-python.python-2025.1.0", metadata: { source: "gallery" } };
    const claude = {
      identifier: { id: "anthropic.claude-code", uuid: "u-1" },
      version: "2.1.341",
      location: { $mid: 1, path: dir, scheme: "file" },
      relativeLocation: "anthropic.claude-code-2.1.341-darwin-arm64",
      metadata: { id: "u-1", publisherId: "p-1", targetPlatform: "darwin-arm64", source: "gallery", pinned: false, updated: true },
    };
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([other, claude]));
    const editor: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir, cliArgs: [] };

    expect(pinInstalled(editor, dir)).toBe(true);
    const after = JSON.parse(readFileSync(join(extDir, "extensions.json"), "utf8"));
    expect(after).toEqual([other, { ...claude, metadata: { ...claude.metadata, pinned: true } }]);
    expect(installed(editor)?.pinned).toBe(true);
    expect(readFileSync(join(dir, "extension.js"), "utf8")).toBe("x");
    expect(pinInstalled(editor, dir)).toBe(false); // already pinned: the file isn't written again
  });

  test("no entry for the folder, or no readable extensions.json: nothing is written", () => {
    const extDir = join(root, "ext");
    const dir = claudeFolder(extDir, "anthropic.claude-code-2.1.341", "2.1.341");
    const editor: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir, cliArgs: [] };
    expect(pinInstalled(editor, dir)).toBe(false);
    writeFileSync(join(extDir, "extensions.json"), "[{broken");
    expect(pinInstalled(editor, dir)).toBe(false);
    expect(readFileSync(join(extDir, "extensions.json"), "utf8")).toBe("[{broken");
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([{ identifier: { id: "anthropic.claude-code" }, relativeLocation: "anthropic.claude-code-2.1.340" }]));
    expect(pinInstalled(editor, dir)).toBe(false);
  });
});

describe("unpinInstalled", () => {
  test("takes the pin off the folder's entry, and only where there is one", () => {
    const extDir = join(root, "ext");
    const dir = claudeFolder(extDir, "anthropic.claude-code-2.1.341", "2.1.341");
    const claude = { identifier: { id: "anthropic.claude-code" }, version: "2.1.341", relativeLocation: "anthropic.claude-code-2.1.341", metadata: { source: "vsix", pinned: true } };
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([claude]));
    const editor: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir, cliArgs: [] };
    expect(unpinInstalled(editor, dir)).toBe(true);
    expect(JSON.parse(readFileSync(join(extDir, "extensions.json"), "utf8"))).toEqual([{ ...claude, metadata: { source: "vsix", pinned: false } }]);
    expect(unpinInstalled(editor, dir)).toBe(false);
  });
});

describe("reinstate", () => {
  const editor = () => ({ key: "insiders", label: "VS Code Insiders", extDir: join(root, "ext"), cliArgs: [] }) as GatedEditor;
  const claudeEntry = (version: string, folder: string, extra: Record<string, unknown> = {}) => ({
    identifier: { id: "anthropic.claude-code", uuid: "u-1" },
    version,
    location: { $mid: 1, path: join(root, "ext", folder), scheme: "file" },
    relativeLocation: folder,
    metadata: { source: "gallery", targetPlatform: "darwin-arm64", ...extra },
  });

  test("puts the good version's saved entry back, pinned, in place of the one VS Code installed; its folder is kept, the others go", () => {
    const extDir = join(root, "ext");
    const good = claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    claudeFolder(extDir, "anthropic.claude-code-2.1.342-darwin-arm64", "2.1.342");
    const saved = claudeEntry("2.1.341", "anthropic.claude-code-2.1.341-darwin-arm64");
    const other = { identifier: { id: "ms-python.python" }, version: "2025.1.0", relativeLocation: "ms-python.python-2025.1.0" };
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([other, claudeEntry("2.1.342", "anthropic.claude-code-2.1.342-darwin-arm64", { updated: true })]));
    writeFileSync(join(extDir, ".obsolete"), JSON.stringify({ "anthropic.claude-code-2.1.341-darwin-arm64": true, "vivswan.litellm-1.0.1": true }));

    expect(reinstate(editor(), good, saved)).toBe(true);
    expect(JSON.parse(readFileSync(join(extDir, "extensions.json"), "utf8"))).toEqual([other, { ...saved, metadata: { ...saved.metadata, pinned: true } }]);
    expect(JSON.parse(readFileSync(join(extDir, ".obsolete"), "utf8"))).toEqual({ "vivswan.litellm-1.0.1": true, "anthropic.claude-code-2.1.342-darwin-arm64": true });
    expect(installed(editor())).toMatchObject({ dir: good, version: "2.1.341", pinned: true });
  });

  test("a folder that's gone or incomplete, or an entry for another folder: nothing is written", () => {
    const extDir = join(root, "ext");
    claudeFolder(extDir, "anthropic.claude-code-2.1.342-darwin-arm64", "2.1.342");
    const now = JSON.stringify([claudeEntry("2.1.342", "anthropic.claude-code-2.1.342-darwin-arm64")]);
    writeFileSync(join(extDir, "extensions.json"), now);
    const gone = join(extDir, "anthropic.claude-code-2.1.341-darwin-arm64");
    expect(reinstate(editor(), gone, claudeEntry("2.1.341", "anthropic.claude-code-2.1.341-darwin-arm64"))).toBe(false);
    mkdirSync(join(gone, "webview"), { recursive: true }); // no package.json, no extension.js
    expect(reinstate(editor(), gone, claudeEntry("2.1.341", "anthropic.claude-code-2.1.341-darwin-arm64"))).toBe(false);
    const good = claudeFolder(extDir, "anthropic.claude-code-2.1.340", "2.1.340");
    expect(reinstate(editor(), good, claudeEntry("2.1.341", "anthropic.claude-code-2.1.341-darwin-arm64"))).toBe(false);
    expect(reinstate(editor(), good, { identifier: { id: "someone.else" }, relativeLocation: "anthropic.claude-code-2.1.340" })).toBe(false);
    expect(readFileSync(join(extDir, "extensions.json"), "utf8")).toBe(now);
  });
});

describe("installVsix", () => {
  const editor: GatedEditor = { key: "insiders", label: "VS Code Insiders", extDir: "/ext", cli: "/Apps/code", cliArgs: ["--extensions-dir", "/iso"] };
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["VSCODE_IPC_HOOK_CLI", "ELECTRON_RUN_AS_NODE"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("runs the editor's CLI with --force and a clean environment", () => {
    process.env.VSCODE_IPC_HOOK_CLI = "/tmp/vscode-ipc.sock";
    process.env.ELECTRON_RUN_AS_NODE = "1";
    const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    installVsix(editor, "/vsix/cc.vsix", (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env });
      return { status: 0, stdout: "Extension 'cc.vsix' was successfully installed.\n", stderr: "" };
    });
    expect(calls[0].cmd).toBe("/Apps/code");
    expect(calls[0].args).toEqual(["--extensions-dir", "/iso", "--install-extension", "/vsix/cc.vsix", "--force"]);
    expect(Object.keys(calls[0].env).sort()).toEqual(["HOME", "LANG", "PATH", "USER"]);
    expect(calls[0].env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
  });

  test("a failing CLI throws with its last words", () => {
    expect(() => installVsix(editor, "/vsix/cc.vsix", () => ({ status: 1, stdout: "", stderr: "Failed Installing Extensions: cc.vsix\n" }))).toThrow("Failed Installing Extensions");
    expect(() => installVsix({ ...editor, cli: undefined }, "/vsix/cc.vsix")).toThrow("command-line tool");
  });
});

describe("unobsolete", () => {
  test("takes the folder off .obsolete and keeps the rest; false when it wasn't there", () => {
    const extDir = join(root, "ext");
    const dir = claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    writeFileSync(join(extDir, ".obsolete"), JSON.stringify({ "vivswan.litellm-1.0.1": true, "anthropic.claude-code-2.1.341-darwin-arm64": true }));
    expect(unobsolete(extDir, dir)).toBe(true);
    expect(JSON.parse(readFileSync(join(extDir, ".obsolete"), "utf8"))).toEqual({ "vivswan.litellm-1.0.1": true });
    expect(unobsolete(extDir, dir)).toBe(false);
  });
});

describe("markObsolete", () => {
  test("marks the other Claude Code folders and keeps VS Code's own entries", () => {
    const extDir = join(root, "ext");
    claudeFolder(extDir, "anthropic.claude-code-2.1.341-darwin-arm64", "2.1.341");
    claudeFolder(extDir, "anthropic.claude-code-2.1.340-darwin-arm64", "2.1.340");
    const keep = claudeFolder(extDir, "anthropic.claude-code-2.1.342", "2.1.342");
    mkdirSync(join(extDir, "other.ext-1.0.0"));
    mkdirSync(join(extDir, "anthropic.claude-code-insiders-1.0.0")); // another extension, though its name starts the same
    writeFileSync(join(extDir, ".obsolete"), JSON.stringify({ "vivswan.litellm-1.0.1": true, "anthropic.claude-code-2.1.340-darwin-arm64": true }));
    markObsolete(extDir, keep);
    expect(JSON.parse(readFileSync(join(extDir, ".obsolete"), "utf8"))).toEqual({
      "vivswan.litellm-1.0.1": true,
      "anthropic.claude-code-2.1.340-darwin-arm64": true,
      "anthropic.claude-code-2.1.341-darwin-arm64": true,
    });
  });
});

describe("waitComplete", () => {
  test("waits for VS Code to finish the folder, and gives up after the timeout", async () => {
    const dir = join(root, "ext", "anthropic.claude-code-2.1.342");
    let sleeps = 0;
    expect(await waitComplete(dir, 6000, async () => { sleeps++; })).toBe(false);
    expect(sleeps).toBe(3);
    let calls = 0;
    const done = await waitComplete(dir, 60_000, async () => {
      if (++calls === 2) claudeFolder(join(root, "ext"), "anthropic.claude-code-2.1.342", "2.1.342");
    });
    expect(done).toBe(true);
    expect(calls).toBe(2);
  });
});
