import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { h, render } from "preact";
import type { Project, SessionSummary } from "../src/lib/protocol";
import type { ReadState } from "../src/lib/readstate";
import type { AppState, Store } from "../src/state/store";

// The home screen rendered by Preact into a jsdom document, on a fake store (Preact creates elements through the
// global document).
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const g = globalThis as Record<string, unknown>;
const previous = { window: g.window, document: g.document };
let Home: typeof import("../src/components/Home").Home;
let AppContext: typeof import("../src/components/ui").AppContext;

beforeAll(async () => {
  g.window = dom.window;
  g.document = dom.window.document;
  ({ Home } = await import("../src/components/Home"));
  ({ AppContext } = await import("../src/components/ui"));
});

afterAll(() => {
  g.window = previous.window;
  g.document = previous.document;
  dom.window.close();
});

const session = (id: string, lastModified: number, state: SessionSummary["state"] = "idle"): SessionSummary => ({
  id,
  title: `Session ${id}`,
  lastModified,
  state,
  live: true,
  pendingCount: 0,
});

const windowWith = (...sessions: SessionSummary[]): Project[] => [
  { id: "w1", name: "acme", folders: ["~/acme"], editor: "Visual Studio Code", claudeOpen: true, sessions },
];

let box: Element | null = null;
let marked = 0;

afterEach(() => {
  if (box) render(null, box); // stops the home screen's clock
  box = null;
  marked = 0;
});

/** The home screen for `projects` as this phone has read them. */
function home(projects: Project[], read: ReadState | null): Element {
  const store = {
    macName: "example-mac",
    macNow: () => 100_000,
    markAllRead: () => marked++,
  } as unknown as Store;
  const mac = { id: "a", name: "example-mac", url: "https://example-mac.example:47821", deviceId: "d", token: "t" };
  const state = { projects, conn: "open", macs: [mac], macId: "a", read, usage: null, remoteOff: false, refusal: null } as unknown as AppState;
  box = dom.window.document.createElement("div");
  render(h(AppContext.Provider, { value: { store, state } }, h(Home, {})), box);
  return box;
}

const markAllButton = (screen: Element) =>
  [...screen.querySelectorAll("button")].find((button) => button.textContent?.includes("Mark all as read")) as HTMLButtonElement | undefined;

describe("Home: mark all as read", () => {
  test("shows while a session is new, and a tap marks them all read", () => {
    const screen = home(windowWith(session("s1", 60_000), session("s2", 40_000)), { baseline: 50_000, seen: {} });
    expect(screen.querySelector(".summary")?.textContent).toContain("1 new");
    const button = markAllButton(screen);
    expect(button).toBeDefined();
    button!.click();
    expect(marked).toBe(1);
  });

  test("isn't there while nothing is new", () => {
    const screen = home(windowWith(session("s1", 40_000)), { baseline: 50_000, seen: {} });
    expect(screen.querySelector(".summary")?.textContent).toContain("All quiet");
    expect(markAllButton(screen)).toBeUndefined();
  });

  test("isn't there for sessions that run or wait (they aren't new), nor without a read state", () => {
    const active = windowWith(session("s1", 60_000, "running"), session("s2", 60_000, "waiting"));
    const screen = home(active, { baseline: 50_000, seen: {} });
    expect(screen.querySelector(".summary")?.textContent).toContain("1 running");
    expect(markAllButton(screen)).toBeUndefined();
    render(null, box!);
    expect(markAllButton(home(windowWith(session("s1", 60_000)), null))).toBeUndefined();
  });
});
