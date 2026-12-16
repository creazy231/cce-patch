// The open file and the selected lines go into a prompt only once the user attached them, per
// session: a dimmed chip in the footer attaches, the chip's × takes it back. That rests on the
// condition under which send() attaches the selection, which has had four shapes so far; one that
// isn't among them must fail the verify line and leave the bundle alone (a chip that attaches
// nothing, or a gate without a chip, would be worse than neither). Synthetic snippets in the
// bundle's shape only, never extension code.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { patchOne } from "../patch.ts";
import { elements, evaluate, jsx } from "../remote-bridge/test/fixtures/bundles.ts";

const LINE = "current file/selection not attached by default";

const TAKEN_BACK = "this.canTakeBack(this.queuedWith.selection)";

/** How send() puts the selection into the prompt, `u`, by the version that brought the shape. */
const SENDS = {
  "2.1.280": "if(n&&!qS(this.lastSentSelection,this.selection.value))u=this.selection.value,this.lastSentSelection=u;",
  // A selection whose queued prompt was taken back goes in again.
  "2.1.334": `if(n&&(!qS(this.lastSentSelection,this.selection.value)||${TAKEN_BACK}))u=this.selection.value,this.lastSentSelection=u;`,
  // The selection as it was at the press of the send key, when the send had to wait.
  "2.1.337": `let p=r?.atPress?r.atPress.selection:this.selection.value;if(n&&(!qS(this.lastSentSelection,p)||${TAKEN_BACK}))u=p,this.lastSentSelection=u;`,
  // Lines set aside don't count (text was then selected in a document of Claude Code's own, in front
  // of the file), and lines edited since are marked as such.
  "2.1.348":
    `let p=r?.atPress?r.atPress.selection:this.attachedSelection;if(n&&(!qS(this.lastSentSelection,p)||${TAKEN_BACK})){` +
    "if(u=p,p?.isOutdated){let w=this.context.currentSelection.value;u={...p,isOutdated:w?.isOutdated&&qS(w,p)}}this.lastSentSelection=u}",
};

/** The session, the footer and its selection chip around `attach`, send()'s part for the selection. */
const bundle = (attach: string, after = "") =>
  'var Fc={footer:"footer_q1",divider:"divider_q1",selectionChip:"selectionChip_q1",footerButton:"footerButton_q1"};' +
  "class Sn{context;prompts=[];takenBack;lastSentSelection;queuedWith={};selection=sg(void 0);dismissedSelection;waitingSend;" +
  "constructor(e){this.context=e}" +
  "get attachedSelection(){let e=this.selection.value;return e?.selectedText&&this.context.currentSelection.value?.isSetAside?void 0:e}" +
  "dismissSelection(){this.dismissedSelection=this.selection.value,this.selection.value=void 0}" +
  "canTakeBack(e){return e!==void 0&&e===this.takenBack}" +
  `send(e,n,r){let u;${attach}this.prompts.push({text:e,selection:u})}}` +
  "function Lb(e){return e.selectedText?`Lines of ${e.filePath}`:e.filePath}" +
  "var Ft=mm(function({session:t,currentSelection:i,onRemoveSelection:p}){uS();return jz(\"div\",{className:Fc.footer,children:[" +
  'i&&jx("div",{className:Fc.divider}),i&&jx(Cp,{currentSelection:i,onRemove:p}),jx("div",{children:"mode"})]})});' +
  'function Cp({currentSelection:e,onRemove:t}){let n=Lb(e);return jz("span",{className:Fc.selectionChip,children:[' +
  'jz("span",{className:Fc.footerButton,children:[Kt&&e.selectedText?Kt.icon("Lines"):jx(Fi,{}),jx("span",{children:n})]}),' +
  'jx(Rb,{onClick:t,ariaLabel:"Remove from message"})]})}' +
  after;

interface Selection {
  filePath: string;
  selectedText?: string;
  isOutdated?: boolean;
}
const FILE: Selection = { filePath: "src/a.ts" };
const LINES: Selection = { filePath: "src/b.ts", selectedText: "let b;" };

/** Runs `code`: a new session whose editor shows `selection`, and its footer as the user sees it. */
function open(code: string, selection: Selection) {
  const editor = { value: selection as Selection & { isSetAside?: boolean } };
  const env = {
    sg: (value: unknown) => ({ value }), // signal
    qS: (a?: Selection, b?: Selection) => a?.filePath === b?.filePath && a?.selectedText === b?.selectedText,
    mm: (fn: unknown) => fn, // memo
    uS: () => {}, // the signals hook
    jx: jsx,
    jz: jsx,
    Fi: "file-icon",
    Rb: "remove-button",
    Kt: undefined, // the new look's icons
  };
  const { Sn, Ft, Cp } = evaluate(code, env, ["Sn", "Ft", "Cp"]);
  const session = new Sn({ currentSelection: editor });
  session.selection.value = selection;

  const footer = () =>
    elements(Ft({ session, currentSelection: session.selection.value, onRemoveSelection: () => session.dismissSelection() }));
  const dimmed = () => footer().find((el) => `${el.props.className}`.split(" ").includes("cce-sel-off"));
  const attached = () => footer().find((el) => el.type === Cp);
  return {
    session,
    editor,
    /** The chip in the footer: attached, dimmed (not attached) or none. */
    chip: () => (attached() ? "attached" : dimmed() ? "dimmed" : "none"),
    clickDimmedChip: () => {
      expect(dimmed()).toBeDefined();
      dimmed()!.props.onClick();
    },
    clickRemove: () => {
      expect(attached()).toBeDefined();
      elements(Cp(attached()!.props)).find((el) => el.type === "remove-button")!.props.onClick();
    },
    /** Sends a prompt and returns the selection that went with it. */
    send: (include = true, options?: { atPress: { selection?: Selection } }): Selection | undefined => {
      session.send("hi", include, options);
      return session.prompts.at(-1).selection;
    },
  };
}

describe("the open file and selected lines are attached on request only (2.1.280+)", () => {
  let dir = "";
  let logSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cce-selection-"));
    mkdirSync(join(dir, "webview"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "9.9.9" }));
    writeFileSync(join(dir, "extension.js"), 'class P{run(){let A=[];if(this.options.effort)A.push("--effort",this.options.effort);return A}}');
    writeFileSync(join(dir, "webview", "index.css"), ".a{color:red}");
    writeFileSync(join(dir, "webview", "newLook.css"), ".a{color:red}");
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Patches `code` as the webview bundle: the patched bundle, and whether the verify line passed. */
  const patch = (code: string) => {
    writeFileSync(join(dir, "webview", "index.js"), code);
    const checks = new Map(patchOne(dir, "synthetic", false, false).checks);
    return { code: readFileSync(join(dir, "webview", "index.js"), "utf8"), passed: checks.get(LINE) };
  };

  for (const [version, attach] of Object.entries(SENDS)) {
    describe(`${version}'s send()`, () => {
      test("the harness sees the original attach the selection without being asked", () => {
        const ui = open(bundle(attach), FILE);
        expect(ui.chip()).toBe("attached");
        expect(ui.send()).toEqual(FILE);
      });

      test("patched, a new session attaches nothing and shows the chip dimmed", () => {
        const { code, passed } = patch(bundle(attach));
        expect(passed).toBe(true);
        const ui = open(code, FILE);
        expect(ui.chip()).toBe("dimmed");
        expect(ui.send()).toBeUndefined();
      });

      test("clicking the dimmed chip attaches, the chip's × stops it again without dismissing the selection", () => {
        const ui = open(patch(bundle(attach)).code, FILE);
        ui.clickDimmedChip();
        expect(ui.chip()).toBe("attached");
        expect(ui.send()).toEqual(FILE);
        ui.session.selection.value = LINES; // a new selection goes along by itself while it's on
        expect(ui.send()).toEqual(LINES);
        ui.clickRemove();
        expect(ui.chip()).toBe("dimmed");
        ui.session.selection.value = FILE;
        expect(ui.send()).toBeUndefined();
      });

      test("a prompt sent without the selection (a held command) stays without it", () => {
        const ui = open(patch(bundle(attach)).code, FILE);
        ui.clickDimmedChip();
        expect(ui.send(false)).toBeUndefined();
      });
    });
  }

  for (const version of ["2.1.337", "2.1.348"] as const) {
    test(`${version}: a send that had to wait takes the selection it was pressed with, if attached`, () => {
      const ui = open(patch(bundle(SENDS[version])).code, FILE);
      expect(ui.send(true, { atPress: { selection: LINES } })).toBeUndefined();
      ui.clickDimmedChip();
      expect(ui.send(true, { atPress: { selection: LINES } })).toEqual(LINES);
    });
  }

  test("2.1.348: attached lines still follow the editor: edited ones are marked, set-aside ones stay out", () => {
    const ui = open(patch(bundle(SENDS["2.1.348"])).code, LINES);
    ui.clickDimmedChip();
    ui.session.selection.value = ui.editor.value = { ...LINES, isOutdated: true };
    expect(ui.send()).toEqual({ ...LINES, isOutdated: true });
    ui.session.selection.value = { ...LINES, selectedText: "let c;" };
    ui.editor.value = { ...FILE, isSetAside: true };
    expect(ui.send()).toBeUndefined();
  });

  describe("a send() in another shape fails the line and leaves the bundle alone", () => {
    const refused = {
      "the compared value comes from somewhere else": SENDS["2.1.337"].replace("this.selection.value;", "this.recentSelection;"),
      "the compared value isn't the one at the press": SENDS["2.1.337"].replace("r.atPress.selection", "r.other.selection"),
      "the compared value changes before the condition": SENDS["2.1.348"].replace(";if(", ";p=this.selection.value;if("),
      "the second condition would attach it on its own": SENDS["2.1.337"].replace("(!qS(", "!qS(").replace(`${TAKEN_BACK}))`, `${TAKEN_BACK})`),
      "no condition at all": "u=this.selection.value;",
    };
    for (const [why, attach] of Object.entries(refused)) {
      test(why, () => {
        const original = bundle(attach);
        expect(Object.values(SENDS)).not.toContain(attach);
        expect(patch(original)).toEqual({ code: original, passed: false });
      });
    }

    test("a second place that attaches it", () => {
      const original = bundle(SENDS["2.1.348"], `class Sm{post(n,r){let u;${SENDS["2.1.348"]}return u}}`);
      expect(patch(original)).toEqual({ code: original, passed: false });
    });
  });
});
