import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { zip } from "../../claude-commit/install.ts";
import type { PatchReport } from "../../patch.ts";
import { checkSource, isComplete, isPatched, outputHashes } from "../lib/check.ts";

const EXT_JS = 'class P{run(){let A=[];if(this.options.effort)A.push("--effort",this.options.effort);return A}}';
let root = "";
let logSpy: ReturnType<typeof spyOn>;
const savedHome = process.env.CCE_PATCH_HOME;

function extension(dir: string, files: Record<string, string> = {}): string {
  mkdirSync(join(dir, "webview"), { recursive: true });
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "9.9.9" }),
    "extension.js": EXT_JS,
    "webview/index.js": "var x=1;",
    "webview/index.css": ".a{color:red}",
    ...files,
  };
  for (const [name, text] of Object.entries(all)) writeFileSync(join(dir, name), text);
  return dir;
}

const report = (failed: string[]): PatchReport => ({ ok: true, checks: failed.map((f) => [f, false]), failed });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cce-check-"));
  process.env.CCE_PATCH_HOME = join(root, "home");
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  if (savedHome === undefined) delete process.env.CCE_PATCH_HOME;
  else process.env.CCE_PATCH_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

describe("checkSource", () => {
  test("patches copies of the originals (.bak where there is one) and never writes the source", async () => {
    const src = extension(join(root, "ext"), { "extension.js.bak": EXT_JS, "extension.js": "patched-before" });
    const before = outputHashes(src);
    const result = await checkSource({ dir: src }, false, null);
    expect(outputHashes(src)).toEqual(before);
    expect(existsSync(join(src, "webview", "index.js.bak"))).toBe(false);
    expect(result.version).toBe("9.9.9");
    expect(result.failed).toContain("effort picker defaults to max"); // the real patchOne ran
    expect(result.failed).not.toContain("CLI runs at effort max"); // …on the .bak, not on "patched-before"
    expect(result.ok).toBe(false);
    expect(Object.keys(result.outputs).sort()).toEqual(["extension.js", "webview/index.css", "webview/index.js"]);
    expect(readdirSync(process.env.CCE_PATCH_HOME!)).toEqual([]); // sandbox removed
  });

  test("the smoke test's failures count, a smoke test that couldn't run only warns", async () => {
    const src = extension(join(root, "ext"));
    const failing = await checkSource({ dir: src }, false, async () => ({ ran: true, failed: ["status dots follow the session (smoke)"], warnings: [] }), () => report([]));
    expect(failing).toMatchObject({ ok: false, failed: ["status dots follow the session (smoke)"] });
    const skipped = await checkSource({ dir: src }, false, async () => ({ ran: false, failed: [], warnings: ["smoke test skipped: no browser found"] }), () => report([]));
    expect(skipped).toMatchObject({ ok: true, failed: [], warnings: ["smoke test skipped: no browser found"] });
  });

  test("a patched bundle that doesn't parse fails", async () => {
    const src = extension(join(root, "ext"));
    const breaks = (dir: string) => {
      writeFileSync(join(dir, "webview", "index.js"), "let a = ;");
      return report([]);
    };
    const result = await checkSource({ dir: src }, false, null, breaks);
    expect(result.failed).toEqual(["patched webview/index.js parses"]);
  });

  test("a patcher that throws fails the check (it doesn't come back as an error every run)", async () => {
    const src = extension(join(root, "ext"));
    const result = await checkSource({ dir: src }, false, null, () => {
      throw new TypeError("Cannot read properties of undefined (reading '3')");
    });
    expect(result).toMatchObject({ ok: false, version: "9.9.9", failed: ["patcher threw: TypeError: Cannot read properties of undefined (reading '3')"] });
    expect(readdirSync(process.env.CCE_PATCH_HOME!)).toEqual([]);
  });

  test("a smoke failure counts when a second run sees it too; one that doesn't is a warning", async () => {
    const src = extension(join(root, "ext"));
    const runs = (...results: string[][]) => {
      let n = 0;
      return async () => ({ ran: true, failed: results[Math.min(n++, results.length - 1)], warnings: [] });
    };
    const flaky = await checkSource({ dir: src }, false, runs(["panel docked in the chat (smoke)"], []), () => report([]));
    expect(flaky.ok).toBe(true);
    expect(flaky.warnings).toEqual(["smoke: failed in one of two runs: panel docked in the chat (smoke)"]);
    const real = await checkSource({ dir: src }, false, runs(["status dots follow the session (smoke)", "panel docked in the chat (smoke)"], ["status dots follow the session (smoke)"]), () => report([]));
    expect(real).toMatchObject({ ok: false, failed: ["status dots follow the session (smoke)"] });
    expect(real.warnings).toEqual(["smoke: failed in one of two runs: panel docked in the chat (smoke)"]);
  });

  test("a second smoke run that can't run keeps the first run's failures", async () => {
    const src = extension(join(root, "ext"));
    let n = 0;
    const result = await checkSource({ dir: src }, false, async () => {
      if (n++ > 0) throw new Error("browser crashed");
      return { ran: true, failed: ["webview starts (smoke)"], warnings: [] };
    }, () => report([]));
    expect(result).toMatchObject({ ok: false, failed: ["webview starts (smoke)"], retry: true });
    expect(result.warnings).toEqual(["smoke test's second run: browser crashed"]);
    // A verify line that failed too settles it: no retry.
    n = 0;
    const settled = await checkSource({ dir: src }, false, async () => {
      if (n++ > 0) throw new Error("browser crashed");
      return { ran: true, failed: ["webview starts (smoke)"], warnings: [] };
    }, () => report(["status dot injected"]));
    expect(settled.ok).toBe(false);
    expect(settled.retry).toBeUndefined();
  });

  test("a smoke test that hangs is cut off: a warning", async () => {
    const src = extension(join(root, "ext"));
    const result = await checkSource({ dir: src }, false, () => new Promise(() => {}), () => report([]), 50);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(["smoke test skipped: timed out after 0 s"]);
  });

  test("a smoke test that throws is a warning, not a pass of a broken check", async () => {
    const src = extension(join(root, "ext"));
    const result = await checkSource({ dir: src }, false, async () => { throw new Error("browser crashed"); }, () => report([]));
    expect(result.ok).toBe(true);
    expect(result.warnings[0]).toContain("browser crashed");
  });

  test("from a VSIX it takes only extension.js, package.json and webview/", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const vsix = join(root, "x.vsix");
    writeFileSync(vsix, zip([
      ["extension/package.json", enc(JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "2.1.342" }))],
      ["extension/extension.js", enc(EXT_JS)],
      ["extension/webview/index.js", enc("var x=1;")],
      ["extension/webview/index.css", enc(".a{}")],
      ["extension/resources/native-binary/claude", enc("binary")],
      ["extension.vsixmanifest", enc("<x/>")],
    ]));
    let seen: string[] = [];
    const result = await checkSource({ vsix }, false, null, (dir) => {
      seen = readdirSync(dir).sort();
      return report([]);
    });
    expect(seen).toEqual(["extension.js", "package.json", "webview"]);
    expect(result).toMatchObject({ ok: true, version: "2.1.342" });
  });
});

describe("isPatched / isComplete", () => {
  test("patched means a .bak that differs from the file", () => {
    const dir = extension(join(root, "ext"));
    expect(isPatched(dir)).toBe(false);
    writeFileSync(join(dir, "webview", "index.js.bak"), "var x=1;");
    expect(isPatched(dir)).toBe(false); // reverted: the file is the original again
    writeFileSync(join(dir, "webview", "index.js"), "var x=2;");
    expect(isPatched(dir)).toBe(true);
  });

  test("complete means package.json, extension.js and webview/index.js are there", () => {
    const dir = extension(join(root, "ext"));
    expect(isComplete(dir)).toBe(true);
    rmSync(join(dir, "webview", "index.js"));
    expect(isComplete(dir)).toBe(false);
    expect(isComplete(join(root, "nope"))).toBe(false);
  });
});

describe("outputHashes", () => {
  test("covers the patched files and the bridge copy", () => {
    const dir = extension(join(root, "ext"), { "webview/newLook.css": ".b{}" });
    mkdirSync(join(dir, "cce-remote", "lib"), { recursive: true });
    writeFileSync(join(dir, "cce-remote", "bridge.js"), "1");
    writeFileSync(join(dir, "cce-remote", "lib", "hub.js"), "2");
    writeFileSync(join(dir, "extension.js.bak"), "orig");
    expect(Object.keys(outputHashes(dir)).sort()).toEqual([
      "cce-remote/bridge.js",
      "cce-remote/lib/hub.js",
      "extension.js",
      "webview/index.css",
      "webview/index.js",
      "webview/newLook.css",
    ]);
  });
});
