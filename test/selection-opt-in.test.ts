// The open file and the selected lines reach Claude only once the user attached them, per session:
// a dimmed chip in the footer attaches, the chip's × takes it back. Three things carry that: the
// statement in send() that puts the selection into a prompt and notes what it put there, every place
// the selection's text is written (a prompt, and since 2.1.352 a voice call), and the chip. A bundle
// where one of them can't be found, or where the text is written in a place nobody knows, must fail
// the verify line and stay as it was (a chip that attaches nothing, or a selection that goes along
// unasked, would be worse than neither). Synthetic snippets in the bundle's shape only, never
// extension code.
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
  // Nor do lines Claude Code holds as an attachment already.
  "2.1.352":
    `let p=r?.atPress?r.atPress.selection:this.sendableSelection;if(n&&(!qS(this.lastSentSelection,p)||${TAKEN_BACK}))` +
    "u=p&&this.withOutdatedChecked(p),this.lastSentSelection=u,this.onItsWay=void 0;",
};
type Version = keyof typeof SENDS;

/** What writes a prompt, `Pq`, and the selection's text in it. */
const WRITERS = {
  // One function writes both.
  prompt:
    'function Pq(e,t,n,o=()=>!1){let l=[];if(n)if(n.selectedText){let p=n.isOutdated?"Outdated. ":"";' +
    "l.push({text:`<ide_selection>${n.filePath}: ${n.selectedText}\\n${p}</ide_selection>`})}" +
    "else l.push({text:`<ide_opened_file>${n.filePath}</ide_opened_file>`});return l.push(...t,{text:e}),l}",
  // Since 2.1.352 the selection's text has a function of its own.
  apart:
    "function Tx(e){if(!e.selectedText)return`<ide_opened_file>${e.filePath}</ide_opened_file>`;" +
    'let t=e.isOutdated?"Outdated. ":"";return`<ide_selection>${e.filePath}: ${e.selectedText}\\n${t}</ide_selection>`}' +
    "function Bk(e){return{text:e}}" +
    "function Pq(e,t,n,o=()=>!1){let l=[];if(n)l.push(Bk(Tx(n)));return l.push(...t,Bk(e)),l}",
};

/** Since 2.1.352 a voice call gets the selection ahead of the prompt that is spoken next. */
const VOICE_CALL =
  "shareSelectionWithCall(){let e,t;this.follow(()=>{let n=this.voiceCall.value;" +
  `t=n.phase==="calling"&&(!qS(this.sentSelection.value,this.sendableSelection)||${TAKEN_BACK})?this.sendableSelection:void 0;` +
  "let o=t&&Tx(this.withOutdatedChecked(t));if(o===e?.text)return;" +
  'e=o===void 0?void 0:{id:"s1",text:o},this.told.push({op:"set_selection",selection:e})})}';

/** Since 2.1.352 a message can go along into a fork: the session's own selection with it. */
const FORK =
  "class Cx{open;constructor(e){this.open=e}async forkAndStay(o){let p=this.open(),s=(async()=>{" +
  'return await p.send(o.text,o.files,!0,{kind:"human"},{inlinePastes:o.pastes,atPress:{selection:o.selection,earlyUuid:"f1"}}),p.isStarted})();' +
  "return await s,p}}" +
  'function fk(e,t,n){return t.forkAndStay({text:n,files:[],pastes:[],selection:e.sendableSelection,mode:"default"})}';

interface Shape {
  /** send()'s part for the selection. */
  attach: string;
  writers: string;
  /** More members of the session. */
  members: string;
  /** More code after it all. */
  after: string;
}
const shapeOf = (version: Version): Shape =>
  version === "2.1.352"
    ? { attach: SENDS[version], writers: WRITERS.apart, members: VOICE_CALL, after: FORK }
    : { attach: SENDS[version], writers: WRITERS.prompt, members: "", after: "" };

/** What writes a prompt, the session, the footer and its selection chip. */
const bundle = ({ attach, writers, members, after }: Shape) =>
  'var Fc={footer:"footer_q1",divider:"divider_q1",selectionChip:"selectionChip_q1",footerButton:"footerButton_q1"};' +
  writers +
  "class Sn{context;prompts=[];told=[];takenBack;queuedWith={};selection=sg(void 0);dismissedSelection;waitingSend;" +
  'voiceCall=sg({phase:"idle"});sentSelection=sg(void 0);isStarted=!0;' +
  "get lastSentSelection(){return this.sentSelection.peek()}set lastSentSelection(e){this.sentSelection.value=e}" +
  "constructor(e){this.context=e}follow(e){ef(e)}" +
  "get attachedSelection(){let e=this.selection.value;return e?.selectedText&&this.context.currentSelection.value?.isSetAside?void 0:e}" +
  "get sendableSelection(){let e=this.attachedSelection;return e?.selectedText&&this.context.held?.includes(e.filePath)?void 0:e}" +
  "withOutdatedChecked(e){if(!e.isOutdated)return e;let t=this.context.currentSelection.value;return{...e,isOutdated:t?.isOutdated&&qS(t,e)}}" +
  "dismissSelection(){if(this.dismissedSelection=this.selection.value,this.selection.value=void 0,this.waitingSend)this.waitingSend.selection=void 0}" +
  "canTakeBack(e){return e!==void 0&&e===this.takenBack}" +
  `selectionForNextMessage(){let e=this.attachedSelection;return qS(this.lastSentSelection,e)&&!${TAKEN_BACK}?void 0:e}` +
  "hold(e,t){this.prompts.push(Pq(e,t,void 0,()=>!1))}" +
  `send(e,t,n,o,r){let u;${attach}let k=Pq(e,t,u,()=>this.isStarted);this.prompts.push(k)}${members}}` +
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
const FILE_TEXT = "<ide_opened_file>src/a.ts</ide_opened_file>";
const LINES_TEXT = "<ide_selection>src/b.ts: let b;\n</ide_selection>";

/** Signals as the webview's: an effect runs again once a signal it read changes. */
let running: (() => void) | undefined;
const signal = <T,>(value: T) => {
  const readers = new Set<() => void>();
  return {
    get value() {
      if (running) readers.add(running);
      return value;
    },
    set value(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const run of [...readers]) run();
    },
    peek: () => value,
  };
};
const effect = (fn: () => void) => {
  const run = () => {
    const outer = running;
    running = run;
    try {
      fn();
    } finally {
      running = outer;
    }
  };
  run();
};

/** Runs `code`: a new session whose editor shows `selection`, and its footer as the user sees it. */
function open(code: string, selection: Selection) {
  const editor = signal(selection as Selection & { isSetAside?: boolean });
  const env = {
    sg: signal,
    ef: effect,
    qS: (a?: Selection, b?: Selection) => a?.filePath === b?.filePath && a?.selectedText === b?.selectedText,
    mm: (fn: unknown) => fn, // memo
    uS: () => {}, // the signals hook
    jx: jsx,
    jz: jsx,
    Fi: "file-icon",
    Rb: "remove-button",
    Kt: undefined, // the new look's icons
  };
  const { Sn, Ft, Cp, fork } = evaluate(code + ";var fork=typeof fk===\"function\"&&((e,t)=>fk(e,new Cx(t),\"go on\"));", env, ["Sn", "Ft", "Cp", "fork"]);

  const view = (session: any) => {
    const footer = () =>
      elements(Ft({ session, currentSelection: session.selection.value, onRemoveSelection: () => session.dismissSelection() }));
    const dimmed = () => footer().find((el) => `${el.props.className}`.split(" ").includes("cce-sel-off"));
    const attached = () => footer().find((el) => el.type === Cp);
    /** The selection in the last prompt, as Claude reads it. */
    const sent = (): string | undefined => session.prompts.at(-1).map((c: { text: string }) => c.text).find((t: string) => t.startsWith("<ide_"));
    return {
      session,
      editor,
      sent,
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
      send: (include = true, options?: { atPress: { selection?: Selection } }): string | undefined => {
        session.send("hi", [], include, { kind: "human" }, options);
        return sent();
      },
      /** Starts a voice call; `heard()` is the selection the call has at the moment. */
      call: () => {
        session.shareSelectionWithCall();
        session.voiceCall.value = { phase: "calling" };
        return { heard: (): string | undefined => session.told.at(-1)?.selection?.text, told: session.told };
      },
      /** Forks the session with a message: the new session. */
      fork: async () => view(await fork(session, start)),
    };
  };
  const start = () => {
    const session = new Sn({ currentSelection: editor });
    session.selection.value = selection;
    return session;
  };
  return view(start());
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
  const patched = (version: Version, selection: Selection) => open(patch(bundle(shapeOf(version))).code, selection);

  for (const version of Object.keys(SENDS) as Version[]) {
    describe(`${version}'s send()`, () => {
      test("the harness sees the original attach the selection without being asked", () => {
        const ui = open(bundle(shapeOf(version)), FILE);
        expect(ui.chip()).toBe("attached");
        expect(ui.send()).toBe(FILE_TEXT);
      });

      test("patched, a new session attaches nothing and shows the chip dimmed", () => {
        const { code, passed } = patch(bundle(shapeOf(version)));
        expect(passed).toBe(true);
        const ui = open(code, FILE);
        expect(ui.chip()).toBe("dimmed");
        expect(ui.send()).toBeUndefined();
      });

      test("clicking the dimmed chip attaches, the chip's × stops it again without dismissing the selection", () => {
        const ui = patched(version, FILE);
        ui.clickDimmedChip();
        expect(ui.chip()).toBe("attached");
        expect(ui.send()).toBe(FILE_TEXT);
        ui.session.selection.value = LINES; // a new selection goes along by itself while it's on
        expect(ui.send()).toBe(LINES_TEXT);
        ui.clickRemove();
        expect(ui.chip()).toBe("dimmed");
        ui.session.selection.value = FILE;
        expect(ui.send()).toBeUndefined();
      });

      test("a selection goes along once, and one not attached yet doesn't count as sent", () => {
        const ui = patched(version, FILE);
        expect(ui.send()).toBeUndefined();
        ui.clickDimmedChip();
        expect(ui.send()).toBe(FILE_TEXT);
        expect(ui.send()).toBeUndefined();
      });

      test("a prompt sent without the selection (a held command) stays without it", () => {
        const ui = patched(version, FILE);
        ui.clickDimmedChip();
        expect(ui.send(false)).toBeUndefined();
      });

      test("lines that aren't attached don't count toward the next message", () => {
        const ui = patched(version, LINES);
        expect(ui.session.selectionForNextMessage()).toBeUndefined();
        ui.clickDimmedChip();
        expect(ui.session.selectionForNextMessage()).toEqual(LINES);
      });
    });
  }

  for (const version of ["2.1.337", "2.1.348", "2.1.352"] as const) {
    test(`${version}: a send that had to wait takes the selection it was pressed with, if attached`, () => {
      const ui = patched(version, FILE);
      expect(ui.send(true, { atPress: { selection: LINES } })).toBeUndefined();
      ui.clickDimmedChip();
      expect(ui.send(true, { atPress: { selection: LINES } })).toBe(LINES_TEXT);
    });
  }

  for (const version of ["2.1.348", "2.1.352"] as const) {
    test(`${version}: attached lines still follow the editor: edited ones are marked, set-aside ones stay out`, () => {
      const ui = patched(version, LINES);
      ui.clickDimmedChip();
      ui.session.selection.value = ui.editor.value = { ...LINES, isOutdated: true };
      expect(ui.send()).toBe("<ide_selection>src/b.ts: let b;\nOutdated. </ide_selection>");
      ui.session.selection.value = { ...LINES, selectedText: "let c;" };
      ui.editor.value = { ...FILE, isSetAside: true };
      expect(ui.send()).toBeUndefined();
    });
  }

  describe("2.1.352: a voice call", () => {
    test("the harness sees the original give the call the selection without being asked", () => {
      expect(open(bundle(shapeOf("2.1.352")), FILE).call().heard()).toBe(FILE_TEXT);
    });

    test("patched, a call gets nothing, whatever is selected meanwhile", () => {
      const ui = patched("2.1.352", FILE);
      const call = ui.call();
      ui.session.selection.value = LINES;
      expect(call.told).toEqual([]);
    });

    test("attaching gives the call the selection right away, the chip's × takes it back", () => {
      const ui = patched("2.1.352", FILE);
      const call = ui.call();
      ui.clickDimmedChip();
      expect(call.heard()).toBe(FILE_TEXT);
      ui.session.selection.value = LINES;
      expect(call.heard()).toBe(LINES_TEXT);
      ui.clickRemove();
      expect(call.told).toHaveLength(3);
      expect(call.heard()).toBeUndefined();
    });
  });

  describe("2.1.352: a fork that takes a message along", () => {
    test("the harness sees the original send the selection with it", async () => {
      expect((await open(bundle(shapeOf("2.1.352")), FILE).fork()).sent()).toBe(FILE_TEXT);
    });

    test("patched, the message goes without a selection that isn't attached, and the fork starts without it", async () => {
      const fork = await patched("2.1.352", FILE).fork();
      expect(fork.sent()).toBeUndefined();
      expect(fork.chip()).toBe("dimmed");
    });

    test("an attached one goes along, and stays attached in the fork", async () => {
      const ui = patched("2.1.352", FILE);
      ui.clickDimmedChip();
      const fork = await ui.fork();
      expect(fork.sent()).toBe(FILE_TEXT);
      expect(fork.chip()).toBe("attached");
    });

    test("a fork in another shape doesn't hold the rest up: its message goes without", async () => {
      const shape = shapeOf("2.1.352");
      const { code, passed } = patch(bundle({ ...shape, after: shape.after.replace("inlinePastes:o.pastes,", "") }));
      expect(passed).toBe(true);
      const ui = open(code, FILE);
      ui.clickDimmedChip();
      expect((await ui.fork()).sent()).toBeUndefined();
    });
  });

  test("a prompt that writes the selection in two branches is still covered", () => {
    const shape = shapeOf("2.1.352");
    const writers = shape.writers.replace("if(n)l.push(Bk(Tx(n)));", "if(n)if(t.length>0)l.push(Bk(Tx(n)));else l.push(Bk(Tx(n)));");
    expect(writers).not.toBe(shape.writers);
    const { code, passed } = patch(bundle({ ...shape, writers }));
    expect(passed).toBe(true);
    const ui = open(code, FILE);
    expect(ui.send()).toBeUndefined();
    ui.clickDimmedChip();
    expect(ui.send()).toBe(FILE_TEXT);
  });

  describe("what send() compares, and how, makes no difference", () => {
    const other = {
      "a value from somewhere else": SENDS["2.1.337"].replace("this.selection.value;", "this.recentSelection??this.selection.value;"),
      "a value that changes before the condition": SENDS["2.1.348"].replace(";if(", ";p=this.selection.value;if("),
      "a second condition that would attach it on its own": SENDS["2.1.337"].replace("(!qS(", "!qS(").replace(`${TAKEN_BACK}))`, `${TAKEN_BACK})`),
    };
    for (const [what, attach] of Object.entries(other)) {
      test(what, () => {
        expect(Object.values(SENDS)).not.toContain(attach);
        const { code, passed } = patch(bundle({ ...shapeOf("2.1.348"), attach }));
        expect(passed).toBe(true);
        const ui = open(code, FILE);
        ui.session.takenBack = ui.session.queuedWith.selection = "q1"; // its queued prompt was taken back
        expect(ui.send()).toBeUndefined();
        expect(ui.send(false)).toBeUndefined();
        ui.clickDimmedChip();
        expect(ui.send()).toBe(FILE_TEXT);
      });
    }
  });

  describe("a bundle the opt-in doesn't cover fails the line and stays as it was", () => {
    const shape = shapeOf("2.1.352");
    const refused: Record<string, Shape> = {
      "send() attaches the selection without a condition": { ...shape, attach: "u=this.selection.value;" },
      "a second place that attaches it": { ...shape, after: `class Sm{post(n,r){let u;${SENDS["2.1.352"]}return u}}` },
      "a prompt written outside send()": { ...shape, members: `post(e){return Pq(e,[],this.selection.value)}${VOICE_CALL}` },
      "the text written for something unknown": { ...shape, after: `${FORK}function nt(e){return{note:Tx(e.selection.value)}}` },
      "the text's function passed on": { ...shape, after: `${FORK}function al(e){return e.map(Tx)}` },
      "the text written in a second place": { ...shape, after: `${FORK}function tw(e){return\`<ide_selection>\${e.selectedText}</ide_selection>\`}` },
      "a voice call given the selection in another way": {
        ...shape,
        members: 'shareSelectionWithCall(){this.follow(()=>{this.told.push({op:"set_selection",selection:{id:"s1",text:Tx(this.sendableSelection)}})})}',
      },
      "text written for something other than a voice call, in the same way": {
        ...shape,
        after: `${FORK}function nb(e,t){let o=t&&Tx(t);e.push({op:"note",text:o})}function nc(e){nb(e.told,e.selection.value)}`,
      },
      "the selection's text gone": { ...shape, writers: shape.writers.replace("`<ide_selection>", "`<selection>") },
    };
    for (const [why, bad] of Object.entries(refused)) {
      test(why, () => {
        const original = bundle(bad);
        expect(original).not.toBe(bundle(shape));
        expect(patch(original)).toEqual({ code: original, passed: false });
      });
    }
  });
});
