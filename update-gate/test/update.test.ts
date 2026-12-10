// The command line, run as the LaunchAgent and a person would, in an empty home.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SCRIPT = join(import.meta.dir, "..", "update.ts");
let home = "";
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "cce-update-"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: home, CCE_PATCH_HOME: join(home, ".cce-patch") },
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("update.ts", () => {
  test("without a command, or an unknown one, it shows how to use it", () => {
    for (const args of [[], ["frobnicate"]]) {
      const r = cli(...args);
      expect(r.status).toBe(1);
      expect(r.out).toContain("Usage: bun run update-gate/update.ts");
    }
  });

  test("status in a home without anything: no agent, no runs", () => {
    const r = cli("status");
    expect(r.status).toBe(0);
    expect(r.out).toContain("LaunchAgent: not installed");
    expect(r.out).toContain("Last run: never");
  });

  test("check of a folder that isn't Claude Code fails with a reason", () => {
    const r = cli("check", "--dir", join(home, "nothing-here"));
    expect(r.status).toBe(1);
    expect(r.out).toContain("incomplete");
  });

  test("check --dir needs a folder", () => {
    const r = cli("check", "--dir");
    expect(r.status).toBe(1);
    expect(r.out).toContain("Usage:");
  });
});
