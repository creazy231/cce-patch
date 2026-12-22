// Claude Code's new look (newLook.css, `<body data-look="new">`): the docked sessions panel, the status
// dots and the resize handle follow the new look's own design there, and the default look keeps the VS
// Code look in index.css. Synthetic class names only, never extension code.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { patchOne } from "../patch.ts";

// The sessions list's CSS module and the dropdown's, as the bundle has them (minus `skip`).
const LIST_CLASSES = ["root", "segmented", "tab", "tabActive", "tabIcon", "searchRow", "searchIcon", "searchInput", "content", "sessionsList",
  "sessionItem", "active", "sessionName", "actionButton", "actionIcon", "groupHeader", "groupChevron", "groupName", "groupCount", "dropTarget"];
const modules = (skip: string[] = []) =>
  `var L={${LIST_CLASSES.filter((c) => !skip.includes(c)).map((c) => `${c}:"${c}_q1"`).join(",")}},D={overlay:"overlay_q1",dropdown:"dropdown_q1"};`;
const ORIGINAL_CSS = ".dropdown_q1{position:fixed;width:400px}.overlay_q1{position:fixed;inset:0}";

let dir = "";
let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cce-new-look-"));
  mkdirSync(join(dir, "webview"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "2.1.347" }));
  writeFileSync(join(dir, "extension.js"), "var x=1;");
  writeFileSync(join(dir, "webview", "index.js"), modules());
  writeFileSync(join(dir, "webview", "index.css"), ORIGINAL_CSS);
  writeFileSync(join(dir, "webview", "newLook.css"), ORIGINAL_CSS);
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

/** What the patch added to each stylesheet (the dropdown rule it rewrites in place left out). */
function patched(remote = false) {
  const report = patchOne(dir, "synthetic", false, remote);
  const added = (name: string) => readFileSync(join(dir, "webview", name), "utf8").split("\n").slice(1).join("\n");
  return { report, checks: new Map(report.checks), oldLook: added("index.css"), newLook: added("newLook.css") };
}

/** The rules of `css` as [selector, declarations], comments left out. */
function rules(css: string): [string, string][] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
}

describe("the default look (index.css)", () => {
  test("keeps the VS Code look, and nothing of the new look's", () => {
    const { oldLook } = patched(true);
    expect(oldLook).toContain(".dropdown_q1 .sessionItem_q1{height:28px;");
    expect(oldLook).toContain("var(--vscode-list-inactiveSelectionBackground");
    expect(oldLook).toContain("var(--vscode-badge-background)");
    expect(oldLook).not.toContain("[data-look=new]");
    expect(oldLook).not.toContain("--app-hairline");
  });
});

describe("the new look (newLook.css)", () => {
  test("the panel keeps the new look's card look: none of the VS Code look's list rules", () => {
    const { newLook } = patched();
    for (const token of ["--vscode-list-inactiveSelectionBackground", "--vscode-badge-background", "--vscode-input-background", "--vscode-descriptionForeground"]) {
      expect(newLook).not.toContain(token);
    }
    expect(newLook).not.toContain(".dropdown_q1 .sessionItem_q1{");
    expect(newLook).not.toContain(".groupHeader_q1~.sessionItem_q1");
    expect(newLook).not.toContain(".tab_q1.tabActive_q1{");
  });

  test("the card is docked: in place, no float, the new look's hairline as the divider, the panel's width", () => {
    const { newLook } = patched();
    const panel = rules(newLook).find(([selector]) => selector === ".dropdown_q1".repeat(4));
    expect(panel).toBeDefined();
    const declarations = panel![1];
    expect(declarations).toContain("inset:auto !important");
    expect(declarations).toContain("border-left:1px solid var(--app-hairline)");
    expect(declarations).toContain("background:var(--app-primary-background)");
    expect(declarations).toContain("box-shadow:none");
    expect(declarations).toContain("animation:none");
    expect(declarations).toContain("width:var(--cce-sessions-w,");
    expect(newLook).toContain(`${".dropdown_q1".repeat(4)} .content_q1{max-height:none}`);
  });

  test("the tabs and the search field are stacked rows at every width", () => {
    const { newLook } = patched();
    expect(newLook).toContain(".dropdown_q1.dropdown_q1 .root_q1>.segmented_q1,.dropdown_q1.dropdown_q1 .root_q1>.searchRow_q1{grid-column:1/-1}");
    expect(newLook).toContain(".dropdown_q1.dropdown_q1 .root_q1>.searchRow_q1{--indent:8px}");
  });

  test("the status dot sits on the left of the panel's rows, in their gutter, as the Sessions view has its own", () => {
    const { newLook } = patched();
    // The rows make room for the mark: the dot lines up with the group chevrons, the names with the group names.
    expect(newLook).toContain(".dropdown_q1.dropdown_q1 .content_q1 .sessionItem_q1{padding-left:calc(var(--mark,14px) + 14px)}");
    // The dot's own margins put it in that room, before the name (it's the row's first child).
    expect(newLook).toContain("[data-look=new] .cce-status-dot{width:var(--dot,8px);height:var(--dot,8px);margin-inline:calc((var(--mark,14px) + var(--dot,8px))/-2 - 6px) calc((var(--mark,14px) - var(--dot,8px))/2 - 2px);");
    // Not at the row's end, where the card puts its own.
    expect(newLook).not.toMatch(/cce-status-dot\{order:/);
  });

  test("the status dots take the new look's marks: working dots, the waiting halo, the unread colour, and gray once seen", () => {
    const { newLook, oldLook } = patched();
    const dot = (status: string) => rules(newLook).find(([selector]) => selector === `[data-look=new] .cce-status-dot[data-status="${status}"]`)?.[1] ?? "";
    expect(dot("running")).toContain("mask:var(--app-working-dots-mask)");
    expect(dot("running")).toContain("background:var(--app-working-mark)");
    expect(dot("waiting")).toContain("box-shadow:0 0 0 2.5px");
    expect(dot("waiting")).toContain("var(--dot-waiting");
    expect(dot("done")).toContain("background:var(--app-spinner-foreground)");
    // A seen (inactive) session keeps the default look's gray dot, where the new look itself shows none:
    // one rule for it, the default look's, neither hidden nor recoloured.
    const seen = rules(newLook).filter(([selector]) => selector.endsWith('.cce-status-dot[data-status="seen"]')).map(([, declarations]) => declarations);
    expect(seen).toEqual(["background:#6B7280"]);
    // A session that's done or waiting gets the strong ink on its name, as the new look's own dots do.
    expect(newLook).toContain(`[data-look=new] .cce-status-dot:is([data-status="done"],[data-status="waiting"])~.sessionName_q1{color:var(--app-ink-strong)}`);
    // The default look keeps its colours.
    expect(oldLook).toContain('.cce-status-dot[data-status="done"]{background:#22C55E}');
    expect(oldLook).not.toContain("--app-working-mark");
  });

  test("the note under the archived sessions (2.1.354+) starts where the names do; a version without it passes too", () => {
    const { newLook: without, checks: before } = patched();
    expect(without).not.toContain("retentionNote");
    expect(before.get("panel look (newLook.css)")).toBe(true);
    writeFileSync(join(dir, "webview", "index.js"), modules().replace("var L={", 'var L={retentionNote:"retentionNote_q1",'));
    rmSync(join(dir, "webview", "index.js.bak"), { force: true });
    const { newLook, oldLook, checks } = patched();
    const paddingLeft = (selector: string) => rules(newLook).find(([own]) => own === selector)?.[1];
    expect(paddingLeft(".dropdown_q1.dropdown_q1 .retentionNote_q1")).toBe("padding-left:calc(var(--mark,14px) + 14px)");
    expect(paddingLeft(".dropdown_q1.dropdown_q1 .retentionNote_q1")).toBe(paddingLeft(".dropdown_q1.dropdown_q1 .content_q1 .sessionItem_q1")!);
    expect(oldLook).not.toContain("retentionNote"); // upstream indents it there already
    expect(checks.get("panel look (newLook.css)")).toBe(true);
  });

  test("the resize handle is styled in both looks", () => {
    const { newLook, oldLook } = patched();
    for (const css of [newLook, oldLook]) {
      expect(css).toContain(".cce-sash::before{");
      expect(css).toContain("html.cce-resizing,html.cce-resizing *{");
    }
  });

  test("every rule the patch adds to newLook.css for its own sections is closed", () => {
    const { newLook } = patched(true);
    expect(newLook.split("{").length).toBe(newLook.split("}").length);
  });
});

describe("verify lines", () => {
  test("all the classes there: the new look's lines pass", () => {
    const { checks } = patched();
    expect(checks.get("new look card → panel (newLook.css)")).toBe(true);
    expect(checks.get("panel look (newLook.css)")).toBe(true);
  });

  test("from 2.1.340 on, a class the new look's panel rules name that's gone fails its line", () => {
    for (const cls of ["segmented", "searchRow", "content", "sessionItem", "sessionName"]) {
      writeFileSync(join(dir, "webview", "index.js"), modules([cls]));
      rmSync(join(dir, "webview", "index.js.bak"), { force: true });
      expect([cls, patched().checks.get("panel look (newLook.css)")]).toEqual([cls, false]);
    }
  });

  test("the new look doesn't style group headers: a missing groupName fails the default look's line only", () => {
    writeFileSync(join(dir, "webview", "index.js"), modules(["groupName"]));
    const { checks } = patched();
    expect(checks.get("panel look (index.css)")).toBe(false);
    expect(checks.get("panel look (newLook.css)")).toBe(true);
    expect(checks.get("new look card → panel (newLook.css)")).toBe(true);
  });

  test("without the list's content class the card can't be docked: its line fails", () => {
    writeFileSync(join(dir, "webview", "index.js"), modules(["content"]));
    expect(patched().checks.get("new look card → panel (newLook.css)")).toBe(false);
  });
});
