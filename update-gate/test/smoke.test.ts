import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findBrowser, findSmokeNames, hostClass, judge, panelClass, smokeTest, type PageReport } from "../lib/smoke.ts";
import { ROWS } from "../../test/fixtures/rows.ts";

const SESSION = "class up{busy=J(!1);static fromServer(e,t,n,o=new up(t,n,!0)){return o}}";
const ROOTS = 'Pve.createRoot(A1t()).render(d(f3,{children:d(App,{sessions:f})}));';

describe("findSmokeNames", () => {
  for (const [version, row] of Object.entries(ROWS)) {
    test(`finds the row and its JSX call, the signal, the session class and React DOM (${version})`, () => {
      expect(findSmokeNames(`${SESSION}${row}${ROOTS}`)).toEqual({ row: "Rw", signal: "J", session: "up", react: "Pve", jsx: "J$" });
    });
  }

  test("React DOM in the classic mount", () => {
    expect(findSmokeNames(`${SESSION}${ROWS["2.1.220"]}X.createRoot(document.querySelector("#root")).render(R.createElement(App,{sessions:S}));`)?.react).toBe("X");
  });

  test("undefined when a piece is missing", () => {
    expect(findSmokeNames(`${ROWS["2.1.341"]}${ROOTS}`)).toBeUndefined(); // no session class
    expect(findSmokeNames(`${SESSION}${ROOTS}`)).toBeUndefined(); // no row
    expect(findSmokeNames(`${SESSION}${ROWS["2.1.341"]}`)).toBeUndefined(); // no root
  });
});

describe("panelClass", () => {
  test("the sessions dropdown's class from its CSS module", () => {
    expect(panelClass('var Q={overlay:"overlay_ab12",dropdown:"dropdown_ab12"};')).toBe("dropdown_ab12");
    expect(panelClass("var Q={};")).toBeUndefined();
  });
});

describe("hostClass", () => {
  test("is the app layout's body, found as the patch finds it", () => {
    expect(hostClass('var L={root:"root_a1",editorMode:"editorMode_a1",body:"body_a1",content:"content_a1",sessionBody:"sessionBody_a1"};')).toBe("body_a1");
    expect(hostClass('var L={root:"root_a1",body:"body_a1"};')).toBeUndefined();
  });
});

describe("judge", () => {
  const page = (over: Partial<PageReport> = {}): PageReport => ({
    started: true, host: true, errors: [], sash: true, docked: true, rowLayout: true, connectionTab: true,
    row: { rendered: true, steps: [["idle, not viewed", "seen", true]] }, ...over,
  });
  const orig = page({ sash: false, docked: false, connectionTab: false, row: { rendered: true, steps: [] } });

  test("a patched page like the original's, with the panel and dots: no findings", () => {
    expect(judge(orig, page(), "default", true)).toEqual({ failed: [], warnings: [] });
  });

  test("a webview that no longer starts", () => {
    expect(judge(orig, page({ started: false }), "default", false).failed).toEqual(["webview starts (smoke)"]);
  });

  test("new errors fail, the original's own errors don't", () => {
    const o = page({ errors: ["old"] , sash: false });
    const r = judge(o, page({ errors: ["old", "TypeError: x is undefined"] }), "default", false);
    expect(r.failed).toEqual(["no new errors in the webview (smoke)"]);
    expect(r.warnings).toEqual(["new error in the patched webview: TypeError: x is undefined"]);
    expect(judge(o, page({ errors: ["old"] }), "default", false).failed).toEqual([]);
  });

  test("an original that doesn't start makes the boot part inconclusive", () => {
    const r = judge(page({ started: false }), page({ started: false }), "default", false);
    expect(r.failed).toEqual([]);
    expect(r.warnings[0]).toContain("inconclusive");
  });

  test("the panel must be there and docked, also with the new look", () => {
    expect(judge(orig, page({ sash: false }), "default", false).failed).toEqual(["panel docked in the chat (smoke)"]);
    expect(judge(orig, page({ docked: false }), "new", false).failed).toEqual(["panel docked in the chat with the new look (smoke)"]);
    expect(judge(orig, page({ rowLayout: false }), "default", false).failed).toEqual(["panel docked in the chat (smoke)"]);
  });

  test("an original that doesn't render the chat's layout makes the panel part inconclusive (the stub no longer fits)", () => {
    const noChat = page({ host: false, sash: false, docked: false, connectionTab: false });
    const r = judge(noChat, page({ sash: false, connectionTab: false }), "default", true);
    expect(r.failed).toEqual([]);
    expect(r.warnings).toContain("panel test inconclusive: the original didn't render the chat's layout");
    expect(judge(noChat, page({ started: false }), "default", true).failed).toEqual(["webview starts (smoke)"]);
  });

  test("the Connection tab, only with the remote", () => {
    expect(judge(orig, page({ connectionTab: false }), "default", true).failed).toEqual(["Connection tab shown (smoke)"]);
    expect(judge(orig, page({ connectionTab: false }), "default", false).failed).toEqual([]);
  });

  test("the dots must follow the session; a row the original can't render only warns", () => {
    const wrong = page({ row: { rendered: true, steps: [["idle, not viewed", "seen", true], ["busy", "seen", false]] } });
    const r = judge(orig, wrong, "default", false);
    expect(r.failed).toEqual(["status dots follow the session (smoke)"]);
    expect(r.warnings).toEqual(["status dot at busy: seen"]);
    const noRow = page({ row: { rendered: false, error: "TypeError: fromServer" } });
    expect(judge(noRow, wrong, "default", false)).toEqual({ failed: [], warnings: ["row test skipped: TypeError: fromServer"] });
    expect(judge(page({ row: undefined }), wrong, "default", false).warnings).toEqual(["row test skipped: names not found in the bundle"]);
    expect(judge(orig, page({ row: { rendered: false, error: "boom" } }), "default", false).failed).toEqual(["status dots follow the session (smoke)"]);
  });

  test("the new look checks the panel only", () => {
    expect(judge(orig, page({ connectionTab: false, row: undefined }), "new", true)).toEqual({ failed: [], warnings: [] });
  });
});

// The browser plumbing, on a synthetic webview: no extension code.
describe.skipIf(!findBrowser())("smokeTest in a real headless browser", () => {
  let sandbox = "";
  const START = "window.CLAUDE_PANEL_STARTED=true;document.querySelector('#root').innerHTML='<div class=\"body_x\"><div class=\"content_x\">chat</div></div>';";
  const MODULE = 'var Q={overlay:"overlay_ab12",dropdown:"dropdown_ab12"},L={root:"root_x",editorMode:"editorMode_x",body:"body_x",content:"content_x",sessionBody:"sessionBody_x"};';
  const PANEL =
    "document.querySelector('#root').innerHTML='<div class=\"body_x\" style=\"display:flex;flex-direction:row\"><div class=\"content_x\">chat</div><div class=\"cce-sash\"></div><div class=\"dropdown_ab12\"><button>Local</button><button>Connection</button></div></div>';";
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "cce-smoke-"));
    mkdirSync(join(sandbox, "webview"));
    writeFileSync(join(sandbox, "webview", "index.js.bak"), `${MODULE}${START}`);
    writeFileSync(join(sandbox, "webview", "index.css.bak"), "");
    writeFileSync(join(sandbox, "webview", "index.css"), ".dropdown_ab12{position:relative}");
  });
  afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

  test("passes a docked panel, row test skipped for want of names", async () => {
    writeFileSync(join(sandbox, "webview", "index.js"), `${MODULE}${START}${PANEL}`);
    const result = await smokeTest(sandbox, true);
    expect(result.ran).toBe(true);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual(["row test skipped: names not found in the bundle"]);
  }, 60_000);

  test("fails a patched webview that throws and shows no panel", async () => {
    writeFileSync(join(sandbox, "webview", "index.js"), `${MODULE}${START}throw new Error("patched code broke");`);
    const result = await smokeTest(sandbox, false);
    expect(result.failed).toEqual(["no new errors in the webview (smoke)", "panel docked in the chat (smoke)"]);
    expect(result.warnings).toContain("new error in the patched webview: Uncaught Error: patched code broke");
  }, 60_000);

  test("an original that never shows the chat's layout leaves the panel part inconclusive", async () => {
    const loading = "window.CLAUDE_PANEL_STARTED=true;document.querySelector('#root').innerHTML='<div class=\"spinner_x\"></div>';";
    writeFileSync(join(sandbox, "webview", "index.js.bak"), `${MODULE}${loading}`);
    writeFileSync(join(sandbox, "webview", "index.js"), `${MODULE}${loading}`);
    const result = await smokeTest(sandbox, true);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toContain("panel test inconclusive: the original didn't render the chat's layout");
  }, 60_000);

  test("fails a patched webview that hangs, and still ends", async () => {
    writeFileSync(join(sandbox, "webview", "index.js"), `${MODULE}${START}${PANEL}for(;;){}`);
    const result = await smokeTest(sandbox, false, { commandTimeoutMs: 2000 });
    expect(result.failed).toContain("webview starts (smoke)");
    expect(result.warnings.some((w) => w.includes("stopped answering"))).toBe(true);
  }, 60_000);
});
