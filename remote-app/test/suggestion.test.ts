import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { h, options, render } from "preact";
import type { AppState, Store } from "../src/state/store";

// The message field with the message Claude Code suggests next, rendered by Preact into a jsdom document (see
// slash-commands.test.ts).
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const g = globalThis as Record<string, unknown>;
const previous = { window: g.window, document: g.document, raf: options.requestAnimationFrame };
let Composer: typeof import("../src/components/Composer").Composer;
let AppContext: typeof import("../src/components/ui").AppContext;

beforeAll(async () => {
  g.window = dom.window;
  g.document = dom.window.document;
  options.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  ({ Composer } = await import("../src/components/Composer"));
  ({ AppContext } = await import("../src/components/ui"));
});

afterAll(() => {
  g.window = previous.window;
  g.document = previous.document;
  options.requestAnimationFrame = previous.raf;
  dom.window.close();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The message field on a phone (no precise pointer), with what it sent and kept as a draft. */
function mount(suggestion: string | null, draft = "") {
  const box = dom.window.document.createElement("div");
  dom.window.document.body.replaceChildren(box);
  const sent: string[] = [];
  const drafts: string[] = [];
  const store = { draft: () => draft, setDraft: (_key: string, text: string) => drafts.push(text), toast: () => {}, loadCommands: () => {} } as unknown as Store;
  const state = { commands: {}, conn: "open" } as unknown as AppState;
  const show = (next: string | null) =>
    render(
      h(
        AppContext.Provider,
        { value: { store, state } },
        h(Composer, {
          project: "p1",
          draftKey: "p1/s1",
          running: false,
          ready: true,
          placeholder: "Message Claude",
          suggestion: next,
          onSend: (text: string) => {
            sent.push(text);
            return true;
          },
          onStop: () => {},
        }),
      ),
      box,
    );
  show(suggestion);
  const area = box.querySelector("textarea") as HTMLTextAreaElement;
  const send = box.querySelector('[aria-label="Send"]') as HTMLButtonElement;
  return {
    area,
    send,
    sent,
    drafts,
    show,
    /** The suggestion as the field shows it; null when it doesn't. */
    shown: () => box.querySelector(".suggestion")?.textContent ?? null,
    async type(value: string) {
      area.value = value;
      area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await tick();
    },
    /**
     * Presses Enter on the iPhone's keyboard, which has Shift on in an empty field (it capitalises the first letter)
     * and says so (seen on iOS 18.3). False when the field took the key (no line break).
     */
    async enter() {
      const more = area.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", shiftKey: area.value === "", bubbles: true, cancelable: true }));
      await tick();
      return more;
    },
  };
}

describe("Composer: the message Claude Code suggests next", () => {
  test("Enter on the phone's keyboard puts it in the field, and Send sends it", async () => {
    const field = mount("run the tests");
    expect(field.shown()).toBe("run the tests");
    expect(field.send.disabled).toBe(true);
    field.area.focus();

    expect(await field.enter()).toBe(false);
    expect(field.area.value).toBe("run the tests");
    expect(field.area.selectionStart).toBe("run the tests".length);
    expect(dom.window.document.activeElement).toBe(field.area); // the keyboard stays up
    expect(field.shown()).toBeNull();
    expect(field.drafts).toEqual(["run the tests"]);
    expect(field.sent).toEqual([]); // sending is the person's tap

    expect(field.send.disabled).toBe(false);
    field.send.click();
    await tick();
    expect(field.sent).toEqual(["run the tests"]);
  });

  test("it only shows in an empty field: typed text hides it and keeps Enter's line break, and clearing brings it back", async () => {
    const field = mount("run the tests");
    await field.type("wait");
    expect(field.shown()).toBeNull();
    expect(await field.enter()).toBe(true);
    expect(field.area.value).toBe("wait");
    await field.type("");
    expect(field.shown()).toBe("run the tests");
  });

  test("a draft comes first", () => {
    expect(mount("run the tests", "half a thought").shown()).toBeNull();
  });

  test("it makes way for dictation, and is back when nothing was said", async () => {
    let end: (() => void) | null = null;
    class SilentRecognition {
      onend: (() => void) | null = null;
      start() {
        end = () => this.onend?.();
      }
      stop() {}
      abort() {}
    }
    const before = g.webkitSpeechRecognition;
    g.webkitSpeechRecognition = SilentRecognition;
    try {
      const field = mount("run the tests");
      (field.area.parentElement!.querySelector('[aria-label="Dictate"]') as HTMLElement).click();
      await tick();
      expect(field.area.placeholder).toBe("Listening…");
      expect(field.shown()).toBeNull();
      expect(await field.enter()).toBe(true);
      expect(field.area.value).toBe("");
      end!();
      await tick();
      expect(field.shown()).toBe("run the tests");
    } finally {
      g.webkitSpeechRecognition = before;
    }
  });

  test("without one the field is as before: its placeholder, and Enter breaks the line", async () => {
    const field = mount(null);
    expect(field.shown()).toBeNull();
    expect(field.area.placeholder).toBe("Message Claude");
    expect(await field.enter()).toBe(true);
    expect(field.area.value).toBe("");
  });

  test("it follows the session: one that arrives shows, one that is over goes", () => {
    const field = mount(null);
    field.show("run the tests");
    expect(field.shown()).toBe("run the tests");
    field.show(null);
    expect(field.shown()).toBeNull();
    expect(field.area.placeholder).toBe("Message Claude");
  });

  test("a screen reader hears it once, as the field's placeholder", () => {
    const field = mount("run the tests");
    expect(field.area.placeholder).toBe("run the tests");
    expect(field.area.parentElement!.querySelector(".suggestion")!.getAttribute("aria-hidden")).toBe("true");
  });
});
