import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { RemoteError, type ClientEvents, type ClientState } from "../src/lib/client";
import { saveMacs, selectMac, type Mac } from "../src/lib/macs";
import type { Ack, ImageUpload, Pending, PhoneMessage, Project, SessionSummary, UsageFrame } from "../src/lib/protocol";
import { isNew, loadReadState } from "../src/lib/readstate";
import { ensureVapidKeys, setBadgeCount, type PushEnv, type PushPrefs, type PushSetup } from "../src/lib/push";
import { buildTranscript } from "../src/lib/transcript";
import type { Source } from "../src/state/source";
import { Store } from "../src/state/store";

// ---- a fake browser (history, location, window events) ----

type Listener = (event: { state: unknown }) => void;
const saved: Record<string, unknown> = {};
const GLOBALS = ["window", "history", "location", "document", "localStorage"] as const;
let fireDocument: (type: string) => void = () => {};

class MemoryStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

function installBrowser() {
  const listeners = new Map<string, Set<Listener>>();
  const stack: unknown[] = [null];
  let index = 0;
  const fire = (type: string, event: { state: unknown }) => listeners.get(type)?.forEach((l) => l(event));
  const g = globalThis as Record<string, unknown>;
  for (const key of GLOBALS) saved[key] = g[key];
  g.window = {
    addEventListener: (type: string, l: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(l);
    },
    removeEventListener: (type: string, l: Listener) => listeners.get(type)?.delete(l),
    matchMedia: () => ({ matches: false }),
  };
  g.history = {
    get state() {
      return stack[index];
    },
    pushState(state: unknown) {
      stack.splice(index + 1);
      stack.push(state);
      index++;
    },
    replaceState(state: unknown) {
      stack[index] = state;
    },
    back() {
      this.go(-1);
    },
    go(delta: number) {
      index = Math.max(0, Math.min(stack.length - 1, index + delta));
      queueMicrotask(() => fire("popstate", { state: stack[index] }));
    },
  };
  g.location = { pathname: "/", search: "", hash: "" };
  const documentListeners = new Map<string, Set<Listener>>();
  fireDocument = (type: string) => documentListeners.get(type)?.forEach((l) => l({ state: null }));
  g.document = {
    title: "",
    visibilityState: "hidden",
    addEventListener: (type: string, l: Listener) => {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type)!.add(l);
    },
    removeEventListener: (type: string, l: Listener) => documentListeners.get(type)?.delete(l),
  };
  g.localStorage = new MemoryStorage();
}

function restoreBrowser() {
  const g = globalThis as Record<string, unknown>;
  for (const key of GLOBALS) g[key] = saved[key];
}

// ---- a fake Mac ----

interface Call {
  method: string;
  args: unknown[];
  resolve?: (ack: Ack) => void;
  reject?: (error: Error) => void;
}

class FakeSource implements Source {
  state: ClientState = "offline";
  projects: Project[] = [];
  macName = "example-mac";
  calls: Call[] = [];
  private listeners = new Map<string, Set<(payload: never) => void>>();

  on<K extends keyof ClientEvents>(event: K, listener: (payload: ClientEvents[K]) => void): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as (payload: never) => void);
    return () => this.listeners.get(event)?.delete(listener as (payload: never) => void);
  }
  emit<K extends keyof ClientEvents>(event: K, payload: ClientEvents[K]): void {
    this.listeners.get(event)?.forEach((l) => (l as (p: ClientEvents[K]) => void)(payload));
  }
  connect() {
    this.calls.push({ method: "connect", args: [] });
    this.state = "open";
    this.emit("state", "open");
  }
  close() {
    this.calls.push({ method: "close", args: [] });
  }
  subscribe(...args: unknown[]) {
    this.calls.push({ method: "subscribe", args });
  }
  unsubscribe() {
    this.calls.push({ method: "unsubscribe", args: [] });
  }
  private deferred(method: string, args: unknown[]): Promise<Ack> {
    return new Promise((resolve, reject) => this.calls.push({ method, args, resolve, reject }));
  }
  send(...args: unknown[]) {
    return this.deferred("send", args);
  }
  answer(...args: unknown[]) {
    return this.deferred("answer", args);
  }
  interrupt(...args: unknown[]) {
    return this.deferred("interrupt", args);
  }
  open(...args: unknown[]) {
    return this.deferred("open", args);
  }
  openClaude(...args: unknown[]) {
    return this.deferred("openClaude", args);
  }
  commands(...args: unknown[]) {
    return this.deferred("commands", args);
  }
  pushSet(...args: unknown[]) {
    return this.deferred("pushSet", args);
  }
  pushClear(...args: unknown[]) {
    return this.deferred("pushClear", args);
  }
  pushTest(...args: unknown[]) {
    return this.deferred("pushTest", args);
  }
  usageRefresh() {
    this.calls.push({ method: "usageRefresh", args: [] });
  }

  count(method: string) {
    return this.calls.filter((c) => c.method === method).length;
  }
  last(method: string): Call {
    const call = [...this.calls].reverse().find((c) => c.method === method);
    if (!call) throw new Error(`no ${method} call`);
    return call;
  }
}

// ---- fixtures ----

const PROJECT = "p1";
const SESSION = "s1";
const ack = (extra: Partial<Ack> = {}): Ack => ({ t: "ack", id: "r", ok: true, ...extra });
const said = (uuid: string, text: string): PhoneMessage => ({ uuid, type: "user", content: [{ type: "text", text }] });
const prompt = (requestId: string): Pending => ({
  requestId,
  kind: "tool",
  toolName: "Bash",
  input: { command: "npm test" },
  canAlwaysAllow: false,
  createdAt: 1,
});

let fake: FakeSource;
let store: Store;

function snapshot(messages: PhoneMessage[], pending: Pending[] = [], session = SESSION) {
  fake.emit("snapshot", { t: "snapshot", project: PROJECT, session, messages, pending, state: "idle", live: true, truncatedBefore: 0 });
}

beforeEach(() => {
  installBrowser();
  fake = new FakeSource();
  store = new Store({ demo: true, createSource: () => fake });
  store.start();
  store.openSession(PROJECT, SESSION);
  snapshot([said("m1", "first")]);
});

afterEach(() => {
  store.stop();
  restoreBrowser();
});

const view = () => {
  const v = store.state.view;
  if (!v) throw new Error("no view");
  return v;
};

// ---- tests ----

describe("opening a session", () => {
  test("subscribes, and the snapshot fills the view", () => {
    expect(fake.last("subscribe").args).toEqual([PROJECT, SESSION]);
    expect(view().loaded).toBe(true);
    expect(view().messages.map((m) => m.uuid)).toEqual(["m1"]);
  });

  test("frames of another session leave the view alone", () => {
    fake.emit("msg", { t: "msg", project: PROJECT, session: "other", message: said("x", "not here") });
    snapshot([said("y", "nor this")], [], "other");
    expect(view().messages.map((m) => m.uuid)).toEqual(["m1"]);
  });

  test("going back unsubscribes and drops the view", async () => {
    store.back();
    await Promise.resolve();
    expect(store.state.route).toEqual({ name: "home" });
    expect(store.state.view).toBeNull();
    expect(fake.count("unsubscribe")).toBe(1);
  });
});

describe("sending", () => {
  test("shows the message at once, takes the ack's uuid, and the replay replaces it", async () => {
    const sending = store.send("hello", []);
    const local = view().messages.at(-1)!;
    expect(local).toMatchObject({ type: "user", local: "sending" });
    expect(view().outgoing[local.uuid]?.status).toBe("sending");
    expect(fake.last("send").args).toEqual([PROJECT, SESSION, "hello", []]);

    fake.last("send").resolve!(ack({ uuid: "u-1" }));
    await sending;
    expect(view().messages.at(-1)!.uuid).toBe("u-1");
    expect(view().outgoing["u-1"]?.status).toBe("sent");

    fake.emit("msg", { t: "msg", project: PROJECT, session: SESSION, message: { ...said("u-1", "hello"), isReplay: true } });
    expect(view().messages.filter((m) => m.uuid === "u-1")).toHaveLength(1);
    expect(view().messages.some((m) => m.local)).toBe(false);
    expect(view().outgoing).toEqual({});
    const users = buildTranscript(view().messages).filter((item) => item.kind === "user");
    expect(users).toHaveLength(2);
    expect(users.every((item) => item.kind === "user" && item.status === undefined)).toBe(true);
  });

  test("a replay that beats the ack is not shown twice", async () => {
    const sending = store.send("quick", []);
    fake.emit("msg", { t: "msg", project: PROJECT, session: SESSION, message: { ...said("u-2", "quick"), isReplay: true } });
    fake.last("send").resolve!(ack({ uuid: "u-2" }));
    await sending;
    expect(view().messages.filter((m) => m.uuid === "u-2")).toHaveLength(1);
    expect(view().messages.some((m) => m.local)).toBe(false);
    expect(view().outgoing).toEqual({});
  });

  test("a timed-out send is marked failed with its code and is never resent by itself", async () => {
    const photo: ImageUpload = { mediaType: "image/jpeg", data: "AAAA" };
    const sending = store.send("deploy it", [photo]);
    fake.last("send").reject!(new RemoteError("timeout"));
    await sending;
    const failed = view().messages.at(-1)!;
    expect(failed.local).toBe("failed");
    expect(view().outgoing[failed.uuid]).toMatchObject({ status: "failed", error: "timeout", text: "deploy it" });
    expect(fake.count("send")).toBe(1);

    // "Send again" is the person's call: exactly one more send, same text and photo.
    store.retry(failed.uuid);
    expect(fake.count("send")).toBe(2);
    expect(fake.last("send").args).toEqual([PROJECT, SESSION, "deploy it", [photo]]);
    expect(view().messages.filter((m) => m.local)).toHaveLength(1);
    expect(view().messages.at(-1)!.local).toBe("sending");
  });

  test("not_connected is kept as the reason, and Discard removes the message", async () => {
    const sending = store.send("offline?", []);
    fake.last("send").reject!(new RemoteError("not_connected"));
    await sending;
    const failed = view().messages.at(-1)!;
    expect(view().outgoing[failed.uuid]?.error).toBe("not_connected");
    store.discard(failed.uuid);
    expect(view().messages.some((m) => m.local)).toBe(false);
    expect(view().outgoing).toEqual({});
  });

  test("a new snapshot keeps the messages the Mac hasn't confirmed yet", () => {
    void store.send("still on its way", []);
    snapshot([said("m1", "first"), said("m2", "second")]);
    expect(view().messages.map((m) => m.local ?? "real")).toEqual(["real", "real", "sending"]);
  });

  test("a new session gets its id from the ack and turns into that session's view", async () => {
    fake.emit("projects", [{ id: PROJECT, name: "acme-api", folders: [], editor: "Visual Studio Code", claudeOpen: true, sessions: [] }]);
    store.newSession(PROJECT);
    expect(store.state.route).toEqual({ name: "new", project: PROJECT });
    const key = view().key;
    const sending = store.send("start something", []);
    expect(fake.last("send").args).toEqual([PROJECT, null, "start something", []]);
    fake.last("send").resolve!(ack({ session: "s9", uuid: "u-9" }));
    await sending;
    expect(store.state.route).toEqual({ name: "session", project: PROJECT, session: "s9" });
    expect(view().key).toBe(key);
    expect(view().session).toBe("s9");
    expect(fake.last("subscribe").args).toEqual([PROJECT, "s9"]);
    expect(view().messages.at(-1)).toMatchObject({ uuid: "u-9", local: "sending" });
  });

  test("an ack that arrives after leaving the session changes nothing", async () => {
    const sending = store.send("bye", []);
    store.back();
    await Promise.resolve();
    fake.last("send").resolve!(ack({ uuid: "u-3" }));
    await sending;
    expect(store.state.view).toBeNull();
  });
});

describe("the message Claude Code suggests next", () => {
  const suggest = (suggestion: string | null, session = SESSION) => fake.emit("suggestion", { t: "suggestion", project: PROJECT, session, suggestion });
  const open = (suggestion?: string) =>
    fake.emit("snapshot", { t: "snapshot", project: PROJECT, session: SESSION, messages: [said("m1", "first")], pending: [], state: "idle", live: true, truncatedBefore: 0, suggestion });

  test("comes with the snapshot, and a snapshot without one (an older Mac's too) has none", () => {
    expect(view().suggestion).toBeNull();
    open("run the tests");
    expect(view().suggestion).toBe("run the tests");
    open();
    expect(view().suggestion).toBeNull();
    open({ text: "run the tests" } as unknown as string);
    expect(view().suggestion).toBeNull();
  });

  test("arrives while the session is on screen, and is taken back; another session's leaves the view alone", () => {
    suggest("run the tests");
    expect(view().suggestion).toBe("run the tests");
    suggest("commit this", "other");
    suggest(null, "other");
    expect(view().suggestion).toBe("run the tests");
    suggest(null);
    expect(view().suggestion).toBeNull();
  });

  test("is over as soon as a message goes out, before the Mac says so", () => {
    suggest("run the tests");
    void store.send("do something else", []);
    expect(view().suggestion).toBeNull();
  });
});

describe("answering", () => {
  beforeEach(() => {
    snapshot([said("m1", "first")], [prompt("a"), prompt("b"), prompt("c")]);
  });

  test("an accepted answer takes the prompt away; a second tap meanwhile sends nothing", async () => {
    const answering = store.answer(prompt("a"), { kind: "allow" });
    void store.answer(prompt("a"), { kind: "allow" });
    expect(fake.count("answer")).toBe(1);
    expect(view().answering.a).toBe("allow");
    fake.last("answer").resolve!(ack());
    await answering;
    expect(view().pending.map((p) => p.requestId)).toEqual(["b", "c"]);
    expect(view().answering).toEqual({});
  });

  test("not_pending (answered in VS Code) takes it away too, with a notice", async () => {
    const answering = store.answer(prompt("b"), { kind: "deny" });
    fake.last("answer").reject!(new RemoteError("not_pending"));
    await answering;
    expect(view().pending.map((p) => p.requestId)).toEqual(["a", "c"]);
    expect(store.state.toasts.at(-1)?.text).toContain("already answered");
  });

  test("other errors stay on the card and the prompt stays", async () => {
    const answering = store.answer(prompt("c"), { kind: "allow" });
    fake.last("answer").reject!(new RemoteError("timeout"));
    await answering;
    expect(view().pending.map((p) => p.requestId)).toEqual(["a", "b", "c"]);
    expect(view().answerErrors.c).toBe("timeout");
    expect(view().answering).toEqual({});
  });

  test("the Mac's pending list replaces the local one", () => {
    fake.emit("pending", { t: "pending", project: PROJECT, session: SESSION, pending: [prompt("c")] });
    expect(view().pending.map((p) => p.requestId)).toEqual(["c"]);
  });
});

describe("starting a new session", () => {
  const listed = (...ids: string[]): Project[] => [
    {
      id: PROJECT,
      name: "acme-api",
      folders: ["~/code/acme-api"],
      editor: "Visual Studio Code",
      claudeOpen: true,
      sessions: ids.map((id, i) => ({ id, title: id, lastModified: 1000 + i, state: "idle" as const, live: true, pendingCount: 0 })),
    },
  ];

  beforeEach(() => {
    fake.emit("projects", listed(SESSION));
    store.newSession(PROJECT);
  });

  test("a second message waits for the first one's ack: one session, not two", async () => {
    void store.send("first", []);
    void store.send("second", []);
    expect(fake.count("send")).toBe(1);
    expect(view().starting?.status).toBe("sending");
    fake.last("send").resolve!(ack({ session: "s-new", uuid: "u-a" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.state.route).toEqual({ name: "session", project: PROJECT, session: "s-new" });
    expect(view().starting).toBeUndefined();
  });

  test("an ack without the session's id waits for it in the project list, then switches to it", async () => {
    const sending = store.send("first", []);
    fake.last("send").resolve!(ack({ uuid: "u-a" }));
    await sending;
    expect(view().starting?.status).toBe("started");
    expect(store.state.route).toEqual({ name: "new", project: PROJECT });
    void store.send("held", []);
    expect(fake.count("send")).toBe(1);

    // An update that only touches a known session changes nothing.
    fake.emit("projects", listed(SESSION));
    expect(store.state.route.name).toBe("new");

    fake.emit("projects", listed(SESSION, "s-fresh"));
    expect(store.state.route).toEqual({ name: "session", project: PROJECT, session: "s-fresh" });
    expect(view().session).toBe("s-fresh");
    expect(view().starting).toBeUndefined();
    expect(fake.last("subscribe").args).toEqual([PROJECT, "s-fresh"]);
  });

  test("text typed while it starts moves to the new session's draft", async () => {
    const sending = store.send("first", []);
    store.setDraft(`${PROJECT}/new`, "and then this");
    fake.last("send").resolve!(ack({ session: "s9", uuid: "u-9" }));
    await sending;
    expect(store.draft(`${PROJECT}/s9`)).toBe("and then this");
    expect(store.draft(`${PROJECT}/new`)).toBe("");
  });

  test("a first message that timed out still switches when its session shows up, and its doubtful copy goes", async () => {
    const sending = store.send("first", []);
    fake.last("send").reject!(new RemoteError("timeout"));
    await sending;
    expect(view().starting?.status).toBe("unconfirmed");
    expect(view().messages.at(-1)?.local).toBe("failed");
    fake.emit("projects", listed(SESSION, "s-late"));
    expect(view().session).toBe("s-late");
    expect(view().messages.some((m) => m.local)).toBe(false);
    expect(view().outgoing).toEqual({});
  });

  test("after an unconfirmed start, sending again is the person's call and goes out", async () => {
    const sending = store.send("first", []);
    fake.last("send").reject!(new RemoteError("connection_lost"));
    await sending;
    const failed = view().messages.at(-1)!;
    store.retry(failed.uuid);
    expect(fake.count("send")).toBe(2);
    expect(fake.last("send").args).toEqual([PROJECT, null, "first", []]);
    expect(view().starting?.status).toBe("sending");
  });

  test("a first message whose connection closed before the ack is unconfirmed too: the session may have started", async () => {
    const sending = store.send("first", []);
    fake.last("send").reject!(new RemoteError("closed"));
    await sending;
    expect(view().starting?.status).toBe("unconfirmed");
    fake.emit("projects", listed(SESSION, "s-late"));
    expect(view().session).toBe("s-late");
    expect(view().outgoing).toEqual({});
  });

  test("not_connected started nothing: the screen takes a message again", async () => {
    const sending = store.send("first", []);
    fake.last("send").reject!(new RemoteError("not_connected"));
    await sending;
    expect(view().starting).toBeUndefined();
    void store.send("again", []);
    expect(fake.count("send")).toBe(2);
  });

  test("without the project in the list (not loaded yet) nothing is sent", () => {
    fake.emit("projects", []);
    void store.send("first", []);
    expect(fake.count("send")).toBe(0);
  });
});

describe("sends that end out of sight", () => {
  test("a send that fails after leaving the session says so", async () => {
    const sending = store.send("important", []);
    store.back();
    await Promise.resolve();
    fake.last("send").reject!(new RemoteError("timeout"));
    await sending;
    expect(store.state.toasts.at(-1)?.text).toContain("didn't confirm");
  });

  test("an ack without a uuid: the replay with the same text replaces the local copy", async () => {
    const sending = store.send("no uuid", []);
    fake.last("send").resolve!(ack({}));
    await sending;
    fake.emit("msg", { t: "msg", project: PROJECT, session: SESSION, message: { ...said("u-real", "no uuid"), isReplay: true } });
    const users = buildTranscript(view().messages).filter((item) => item.kind === "user");
    expect(users.map((u) => u.id)).toEqual(["m1", "u-real"]);
    expect(view().outgoing).toEqual({});
  });
});

describe("remote access turned off on the Mac", () => {
  const disabled = () => fake.emit("error", { t: "error", code: "disabled", message: "Remote access was turned off on the Mac" });

  test("an error 'disabled' marks the Mac as turned off while the app retries, until it is connected again", () => {
    expect(store.state.remoteOff).toBe(false);
    disabled();
    fake.emit("state", "offline");
    expect(store.state.remoteOff).toBe(true);
    fake.emit("state", "connecting"); // the retries fail while it is off
    fake.emit("state", "offline");
    expect(store.state.remoteOff).toBe(true);
    fake.emit("state", "open"); // turned on again
    expect(store.state.remoteOff).toBe(false);
  });

  test("the banner says it, so no error toast", () => {
    const before = store.state.toasts.length;
    disabled();
    expect(store.state.toasts.length).toBe(before);
  });

  test("other errors stay toasts and do not mark the Mac as turned off", () => {
    fake.emit("error", { t: "error", code: "weird", message: "" });
    expect(store.state.remoteOff).toBe(false);
    expect(store.state.toasts.at(-1)?.text).toBe("Something went wrong on example-mac (weird).");
  });
});

describe("errors from the Mac", () => {
  const error = (code: string, extra: Record<string, string> = {}) => fake.emit("error", { t: "error", code, message: "The Mac's words.", ...extra });

  test("after the welcome: a code this app knows gets its copy, another one the Mac's own words", () => {
    error("too_many_connections");
    expect(store.state.toasts.at(-1)?.text).toBe(
      "example-mac closed this connection: this phone had too many open. Close CCE Remote in other tabs.",
    );
    error("something_new");
    expect(store.state.toasts.at(-1)?.text).toBe("The Mac's words.");
    expect(store.state.refusal).toBeNull();
  });

  test("a refusal of this phone (the client is 'unauthorized' first) is no toast: the banner says why", () => {
    const before = store.state.toasts.length;
    fake.emit("state", "unauthorized");
    error("revoked");
    expect(store.state.toasts.length).toBe(before);
    expect(store.state.conn).toBe("unauthorized");
    expect(store.state.refusal?.code).toBe("revoked");
  });

  test("an error before the welcome is no toast: the banner shows it while the retries get it again, until connected", () => {
    const before = store.state.toasts.length;
    fake.emit("state", "connecting");
    error("unsupported_version");
    fake.emit("state", "offline");
    expect(store.state.refusal).toEqual({ code: "unsupported_version", message: "The Mac's words." });
    fake.emit("state", "connecting"); // the retry: the reason stays up while it runs
    expect(store.state.refusal?.code).toBe("unsupported_version");
    error("unsupported_version");
    fake.emit("state", "offline");
    expect(store.state.refusal?.code).toBe("unsupported_version");
    expect(store.state.toasts.length).toBe(before);
    fake.emit("state", "connecting");
    fake.emit("state", "open"); // the Mac was updated
    expect(store.state.refusal).toBeNull();
  });

  test("an attempt that ends without a word from the Mac (the network) clears the last attempt's reason", () => {
    fake.emit("state", "connecting");
    error("unsupported_version");
    fake.emit("state", "offline");
    fake.emit("state", "connecting");
    fake.emit("state", "offline");
    expect(store.state.refusal).toBeNull();
  });

  test("snapshot_failed toasts for the session on screen only", () => {
    const before = store.state.toasts.length;
    error("snapshot_failed", { project: PROJECT, session: "another-session" });
    expect(store.state.toasts.length).toBe(before);
    error("snapshot_failed", { project: PROJECT, session: SESSION });
    expect(store.state.toasts.at(-1)?.text).toBe("Couldn't load this session from example-mac. Open it again to retry.");
  });
});

describe("stopping a turn", () => {
  test("a stop that wasn't confirmed says so, not that it failed", async () => {
    const stopping = store.interrupt();
    fake.last("interrupt").reject!(new RemoteError("timeout"));
    await stopping;
    expect(store.state.toasts.at(-1)?.text).toBe("The stop wasn't confirmed. example-mac took too long to answer.");
  });

  test("a stop the Mac refused says why", async () => {
    const stopping = store.interrupt();
    fake.last("interrupt").reject!(new RemoteError("not_running"));
    await stopping;
    expect(store.state.toasts.at(-1)?.text).toBe("Couldn't stop: Claude Code isn't running this session right now.");
  });
});

// ---- notifications -------------------------------------------------------------------------------

class FakePushCache {
  data = new Map<string, string>();
  async match(request: string) {
    const body = this.data.get(request);
    return body === undefined ? undefined : new Response(body);
  }
  async put(request: string, response: Response) {
    this.data.set(request, await response.text());
  }
}

class FakePushCaches {
  private readonly caches = new Map<string, FakePushCache>();
  async open(name: string) {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakePushCache();
      this.caches.set(name, cache);
    }
    return cache;
  }
  map(name: string): Record<string, number> {
    const body = this.caches.get(name)?.data.get("/badge.json");
    return body ? JSON.parse(body) : {};
  }
}

class FakePushSubscription {
  endpoint = "https://push.example/abc";
  unsubscribed = false;
  constructor(private readonly key: Uint8Array | null = null) {}
  get options() {
    return { applicationServerKey: this.key };
  }
  toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: "BAbc-_", auth: "Zm9v-_" } };
  }
  async unsubscribe() {
    this.unsubscribed = true;
    return true;
  }
}

interface FakePushOptions {
  on?: boolean;
  permission?: string;
  subscription?: boolean;
  prefs?: PushPrefs;
  /** A service worker that never becomes ready. */
  readyHangs?: boolean;
  readyTimeoutMs?: number;
}

/** Browser push APIs and storage for the store; real crypto, fake service worker and cache storage. */
function fakePushEnv(options: FakePushOptions = {}) {
  const storage = new MemoryStorage();
  if (options.on) storage.setItem("cce-remote:push", "1");
  if (options.prefs) storage.setItem("cce-remote:push-prefs", JSON.stringify(options.prefs));
  let subscription: FakePushSubscription | null = options.subscription ? new FakePushSubscription(null) : null;
  const pushManager = {
    async getSubscription() {
      return subscription;
    },
    async subscribe(init: { applicationServerKey: Uint8Array }) {
      subscription = new FakePushSubscription(init.applicationServerKey);
      return subscription;
    },
  };
  const registration = { pushManager };
  const caches = new FakePushCaches();
  const badges: number[] = [];
  let cleared = 0;
  const env: PushEnv = {
    navigator: {
      serviceWorker: { ready: options.readyHangs ? new Promise<never>(() => {}) : Promise.resolve(registration) },
      setAppBadge: async (count: number) => {
        badges.push(count);
      },
      clearAppBadge: async () => {
        cleared++;
      },
    } as PushEnv["navigator"],
    Notification: {
      permission: options.permission ?? "granted",
      requestPermission: async () => options.permission ?? "granted",
    },
    crypto: globalThis.crypto as PushEnv["crypto"],
    storage,
    origin: "https://app.example",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
    maxTouchPoints: 5,
    standalone: () => true,
    pushManager: true,
    readyTimeoutMs: options.readyTimeoutMs,
    caches: caches as unknown as PushEnv["caches"],
  };
  return { env, storage, caches, badges, cleared: () => cleared, subscription: () => subscription };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A fresh store with notifications on the given fake phone, its keys already made. */
async function pushStore(options: FakePushOptions = {}) {
  const push = fakePushEnv(options);
  await ensureVapidKeys(push.env);
  store.stop();
  store = new Store({ demo: true, createSource: () => fake, pushEnv: push.env });
  store.start();
  return push;
}

const welcome = (push = false) => fake.emit("welcome", { t: "welcome", v: 1, mac: { name: "example-mac" }, push });

const MAC_A: Mac = { id: "a", name: "Mac A", url: "https://a.example:47821", deviceId: "devA", token: "t1" };
const MAC_B: Mac = { id: "b", name: "Mac B", url: "https://b.example:47821", deviceId: "devB", token: "t2" };

function linkedStore() {
  saveMacs([MAC_A, MAC_B], localStorage);
  selectMac(MAC_A.id, localStorage);
  store.stop();
  history.replaceState(null, "", "/");
  store = new Store({ demo: false, createSource: () => fake, pushEnv: fakePushEnv().env });
  store.start();
}

/** A non-demo store with one paired Mac and its badge cache. */
async function linkedPushStore() {
  const push = fakePushEnv();
  await ensureVapidKeys(push.env);
  saveMacs([MAC_A], localStorage);
  selectMac(MAC_A.id, localStorage);
  store.stop();
  history.replaceState(null, "", "/");
  store = new Store({ demo: false, createSource: () => fake, pushEnv: push.env });
  store.start();
  return push;
}

const waitingProjects = (): Project[] => [
  {
    id: PROJECT,
    name: "acme-api",
    folders: [],
    editor: "Visual Studio Code",
    claudeOpen: true,
    sessions: [
      { id: "s1", title: "one", lastModified: 1, state: "waiting", live: true, pendingCount: 1 },
      { id: "s2", title: "two", lastModified: 2, state: "waiting", live: true, pendingCount: 1 },
    ],
  },
];

describe("notifications", () => {
  test("while on, every welcome sends push_set", async () => {
    await pushStore({ on: true, subscription: true });
    welcome();
    await flush();

    const call = fake.last("pushSet");
    const setup = call.args[0] as PushSetup;
    expect(setup.subscription).toEqual({ endpoint: "https://push.example/abc", keys: { p256dh: "BAbc-_", auth: "Zm9v-_" } });
    expect(setup.vapid.publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(setup.subject).toBe("https://app.example");
    expect(setup.prefs).toEqual({ waiting: true, done: true, onlyAway: true, details: true });

    call.resolve!(ack());
    await flush();
    expect(store.state.push.mac).toBe("on");
  });

  test("a vanished subscription turns notifications off", async () => {
    const push = await pushStore({ on: true, subscription: false });
    welcome();
    await flush();

    expect(store.state.push.on).toBe(false);
    expect(store.state.toasts.at(-1)?.text).toBe("Notifications were turned off on this iPhone");
    expect(fake.count("pushClear")).toBe(1);
    expect(push.storage.getItem("cce-remote:push")).toBeNull();
  });

  test("a Mac that still holds the subscription is cleared when notifications are off", async () => {
    await linkedPushStore();
    welcome(true);
    await flush();

    expect(fake.count("pushClear")).toBe(1);
  });

  test("a Mac without a subscription is left alone when notifications are off", async () => {
    await linkedPushStore();
    welcome(false);
    await flush();

    expect(fake.count("pushClear")).toBe(0);
  });

  test("an old Mac shows unsupported", async () => {
    await pushStore({ on: true, subscription: true });
    welcome();
    await flush();
    fake.last("pushSet").reject!(new RemoteError("unknown_type"));
    await flush();
    expect(store.state.push.mac).toBe("unsupported");
  });

  test("turning on subscribes and sends push_set", async () => {
    const push = await pushStore({ on: false, subscription: false });
    const enabling = store.enablePush();
    await flush();

    const setup = fake.last("pushSet").args[0] as PushSetup;
    expect(setup.subscription.endpoint).toBe("https://push.example/abc");
    expect(setup.subject).toBe("https://app.example");
    expect(store.state.push.on).toBe(true);
    expect(push.storage.getItem("cce-remote:push")).toBe("1");

    fake.last("pushSet").resolve!(ack());
    await enabling;
    expect(store.state.push.mac).toBe("on");
  });

  test("turning off unsubscribes and sends push_clear", async () => {
    const push = await pushStore({ on: true, subscription: true });
    const subscription = push.subscription()!;
    await store.disablePush();

    expect(subscription.unsubscribed).toBe(true);
    expect(store.state.push.on).toBe(false);
    expect(push.storage.getItem("cce-remote:push")).toBeNull();
    expect(fake.count("pushClear")).toBe(1);
  });

  test("a pref change is saved and sent", async () => {
    const push = await pushStore({ on: true, subscription: true });
    const saving = store.setPushPref("done", false);
    await flush();

    expect(JSON.parse(push.storage.getItem("cce-remote:push-prefs")!).done).toBe(false);
    expect((fake.last("pushSet").args[0] as PushSetup).prefs.done).toBe(false);
    fake.last("pushSet").resolve!(ack());
    await saving;
  });

  test("a timing-out currentSetup keeps notifications on", async () => {
    await pushStore({ on: true, subscription: true, readyHangs: true, readyTimeoutMs: 20 });
    welcome();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(store.state.push.on).toBe(true);
    expect(store.state.push.mac).toBe("unknown");
  });

  test("enablePush ends not busy when the service worker never becomes ready", async () => {
    await pushStore({ subscription: false, readyHangs: true, readyTimeoutMs: 20 });
    const enabling = store.enablePush();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await enabling;
    expect(store.state.push.busy).toBe(false);
    expect(store.state.push.on).toBe(false);
  });

  test("a pref change whose setup read times out stays saved here", async () => {
    const push = await pushStore({ on: true, subscription: true, readyHangs: true, readyTimeoutMs: 20 });
    await store.setPushPref("done", false);

    expect(store.state.push.prefs.done).toBe(false);
    expect(JSON.parse(push.storage.getItem("cce-remote:push-prefs")!).done).toBe(false);
    expect(fake.count("pushSet")).toBe(0);
  });

  test("a push_off test push re-sends the setup and retries", async () => {
    await pushStore({ on: true, subscription: true });
    const sending = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_off"));
    await flush();

    expect(fake.count("pushSet")).toBe(1);
    expect((fake.last("pushSet").args[0] as PushSetup).subscription.endpoint).toBe("https://push.example/abc");
    fake.last("pushSet").resolve!(ack());
    await flush();

    expect(fake.count("pushTest")).toBe(2);
    fake.last("pushTest").resolve!(ack({ status: 201 }));
    await sending;
    expect(store.state.toasts.at(-1)).toMatchObject({ text: "Test notification sent.", tone: "success" });
  });

  test("a push_off that stays off says to turn notifications off and on again", async () => {
    await pushStore({ on: true, subscription: true });
    const sending = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_off"));
    await flush();
    fake.last("pushSet").resolve!(ack());
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_off"));
    await sending;

    expect(store.state.toasts.at(-1)?.text).toBe(
      "example-mac doesn't have this iPhone's notification setup yet. Turn notifications off and on again.",
    );
  });

  test("an old Mac's unknown_type says its patch is too old", async () => {
    await pushStore({ on: true, subscription: true });
    const sending = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("unknown_type"));
    await sending;

    expect(store.state.push.mac).toBe("unsupported");
    expect(store.state.toasts.at(-1)?.text).toBe("example-mac's patch is too old for notifications. Update the patch on the Mac.");
  });

  test("a test push says how it went", async () => {
    await pushStore({ on: true, subscription: true });

    const sending = store.testPush();
    await flush();
    fake.last("pushTest").resolve!(ack({ status: 201 }));
    await sending;
    expect(store.state.toasts.at(-1)).toMatchObject({ text: "Test notification sent.", tone: "success" });

    const failing = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_failed", "push_failed", 500));
    await failing;
    expect(store.state.toasts.at(-1)?.text).toContain("500");

    const gone = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_gone"));
    await gone;
    expect(store.state.push.on).toBe(false);
    expect(store.state.toasts.at(-1)?.text).toBe("Notifications were turned off on this iPhone");
  });

  test("a test that couldn't reach the push service says why", async () => {
    await pushStore({ on: true, subscription: true });
    const sending = store.testPush();
    await flush();
    fake.last("pushTest").reject!(new RemoteError("push_failed", "push_failed", 0, "timeout"));
    await sending;
    expect(store.state.toasts.at(-1)).toMatchObject({ text: "Couldn't reach the push service (timeout).", tone: "error" });
  });

  test("a link opens the session on its Mac", () => {
    linkedStore();
    expect(store.state.macId).toBe("a");
    store.openFromLink({ mac: "devB", project: "p2", session: "s2" });
    expect(store.state.macId).toBe("b");
    expect(store.state.route).toEqual({ name: "session", project: "p2", session: "s2" });
    expect(fake.last("subscribe").args).toEqual(["p2", "s2"]);
  });

  test("a link for an unknown Mac is ignored", () => {
    linkedStore();
    const before = fake.count("subscribe");
    store.openFromLink({ mac: "nope", project: "p2", session: "s2" });
    expect(store.state.route).toEqual({ name: "home" });
    expect(store.state.macId).toBe("a");
    expect(fake.count("subscribe")).toBe(before);
  });

  test("refreshPushSupport follows the permission when it changes", async () => {
    const push = await pushStore({ on: true, subscription: true, permission: "denied" });
    expect(store.state.push.support).toBe("denied");
    push.env.Notification!.permission = "default";
    store.refreshPushSupport();
    expect(store.state.push.support).toBe("ok");
  });

  test("becoming visible refreshes the support", async () => {
    const push = await pushStore({ on: true, subscription: true, permission: "denied" });
    push.env.Notification!.permission = "default";
    (globalThis.document as unknown as { visibilityState: string }).visibilityState = "visible";
    fireDocument("visibilitychange");
    expect(store.state.push.support).toBe("ok");
  });

  test("projects update the badge", async () => {
    const push = fakePushEnv();
    store.stop();
    store = new Store({ demo: true, createSource: () => fake, pushEnv: push.env });
    store.start();
    fake.emit("projects", [
      {
        id: PROJECT,
        name: "acme-api",
        folders: [],
        editor: "Visual Studio Code",
        claudeOpen: true,
        sessions: [
          { id: "s1", title: "one", lastModified: 1, state: "waiting", live: true, pendingCount: 1 },
          { id: "s2", title: "two", lastModified: 2, state: "waiting", live: true, pendingCount: 1 },
          { id: "s3", title: "three", lastModified: 3, state: "running", live: true, pendingCount: 0 },
        ],
      },
    ]);
    await flush();

    expect(push.badges).toEqual([2]);
    expect(push.caches.map("cce-badge")).toEqual({ "demo-mac": 2 });
    expect(document.title).toBe("(2) CCE Remote");
  });
});

describe("the badge when Macs go away", () => {
  test("removing a Mac clears its badge entry", async () => {
    const push = await linkedPushStore();
    fake.emit("projects", waitingProjects());
    await flush();
    expect(push.caches.map("cce-badge")).toEqual({ devA: 2 });

    store.removeMac(MAC_A.id);
    await flush();
    expect(push.caches.map("cce-badge")).toEqual({});
  });

  test("with no Mac selected, no badge is written for the empty key", async () => {
    const push = await linkedPushStore();
    await setBadgeCount("", 5, push.env); // an entry left from before this fix
    const cleared = push.cleared();

    store.removeMac(MAC_A.id);
    await flush();
    expect(push.caches.map("cce-badge")).toEqual({ "": 5 });
    expect(push.cleared()).toBe(cleared);
  });
});

// ---- what is new on this phone (read state, in the Mac's clock) ----

describe("new on this phone", () => {
  let phoneNow = 0;
  const projectsWith = (lastModified: number, state: SessionSummary["state"] = "idle"): Project[] => [
    {
      id: PROJECT,
      name: "acme",
      folders: ["~/acme"],
      editor: "Visual Studio Code",
      claudeOpen: true,
      sessions: [{ id: SESSION, title: "Fix it", lastModified, state, live: true, pendingCount: 0 }],
    },
  ];
  const visible = (on: boolean) => {
    (document as unknown as { visibilityState: string }).visibilityState = on ? "visible" : "hidden";
    fireDocument("visibilitychange");
  };
  const s1 = () => store.state.projects[0]!.sessions[0]!;
  const welcomeAt = (now: number) => fake.emit("welcome", { t: "welcome", v: 1, mac: { name: "example-mac" }, now });

  /** A store with Macs A (selected) and B, on the phone clock `phoneNow`. */
  function readStore() {
    saveMacs([MAC_A, MAC_B], localStorage);
    selectMac(MAC_A.id, localStorage);
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: false, createSource: () => fake, pushEnv: fakePushEnv().env, now: () => phoneNow });
    store.start();
  }

  test("the first projects set the baseline: nothing is new", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    expect(store.state.read?.baseline).toBe(50_000);
    expect(isNew(s1(), store.state.read)).toBe(false);
  });

  test("activity after the baseline makes a session new; viewing it clears it", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    fake.emit("projects", projectsWith(60_000));
    expect(isNew(s1(), store.state.read)).toBe(true);
    visible(true);
    phoneNow = 61_000;
    store.openSession(PROJECT, SESSION);
    snapshot([said("m1", "first")]);
    fake.emit("projects", projectsWith(60_500));
    expect(isNew(s1(), store.state.read)).toBe(false);
    phoneNow = 62_000;
    store.navigate({ name: "home" });
    expect(store.state.read?.seen[SESSION]).toBe(61_000); // up to the last frame it showed
    fake.emit("projects", projectsWith(63_000));
    expect(isNew(s1(), store.state.read)).toBe(false);
    fake.emit("projects", projectsWith(63_001));
    expect(isNew(s1(), store.state.read)).toBe(true);
  });

  test("seen follows the frames shown, and stops when the session stops showing", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    visible(true);
    store.openSession(PROJECT, SESSION);
    snapshot([said("m1", "first")]);
    expect(store.state.read?.seen[SESSION]).toBe(50_000);
    phoneNow = 70_000;
    fake.emit("msg", { t: "msg", project: PROJECT, session: SESSION, message: said("m2", "on screen") });
    expect(store.state.read?.seen[SESSION]).toBe(70_000);
    phoneNow = 72_000;
    visible(false);
    expect(store.state.read?.seen[SESSION]).toBe(70_000);
    phoneNow = 75_000;
    fake.emit("msg", { t: "msg", project: PROJECT, session: SESSION, message: said("m3", "while hidden") });
    expect(store.state.read?.seen[SESSION]).toBe(70_000);
    phoneNow = 76_000;
    visible(true); // m3 is on screen now
    expect(store.state.read?.seen[SESSION]).toBe(75_000);
    phoneNow = 80_000;
    fake.emit("state", "offline");
    expect(store.state.read?.seen[SESSION]).toBe(75_000);
  });

  test("coming back to a session screen marks it only up to the last frame it showed", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    visible(true);
    store.openSession(PROJECT, SESSION);
    snapshot([said("m1", "first")]);
    visible(false); // the phone is locked; Claude replies meanwhile, but nothing reaches the suspended app
    phoneNow = 600_000;
    visible(true); // back in front: the old socket still looks open
    expect(store.state.read?.seen[SESSION]).toBe(50_000);
    store.navigate({ name: "home" }); // straight on, e.g. a notification's link
    expect(store.state.read?.seen[SESSION]).toBe(50_000);
    fake.emit("projects", projectsWith(300_000)); // the Mac's list shows the reply
    expect(isNew(s1(), store.state.read)).toBe(true);
  });

  test("an older Mac (no clock in the welcome): a phone clock behind it doesn't make a read session new", () => {
    phoneNow = 50_000;
    readStore();
    fake.emit("welcome", { t: "welcome", v: 1, mac: { name: "example-mac" } });
    fake.emit("projects", projectsWith(49_000));
    visible(true);
    store.openSession(PROJECT, SESSION);
    snapshot([said("m1", "first")]);
    fake.emit("projects", projectsWith(350_000)); // the Mac's clock runs 5 min ahead of this phone's
    phoneNow = 51_000;
    store.navigate({ name: "home" });
    expect(isNew(s1(), store.state.read)).toBe(false);
  });

  test("a phone clock that runs ahead", () => {
    phoneNow = 1_600_000;
    readStore();
    welcomeAt(1_000_000);
    fake.emit("projects", projectsWith(900_000));
    expect(store.state.read?.baseline).toBe(1_000_000);
    expect(store.macNow()).toBe(1_000_000);
    fake.emit("projects", projectsWith(1_060_000));
    expect(isNew(s1(), store.state.read)).toBe(true);
  });

  test("each Mac has its own read state", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    expect(store.state.read?.baseline).toBe(50_000);
    phoneNow = 90_000;
    store.switchMac(MAC_B.id);
    expect(store.state.read).toBeNull();
    welcomeAt(90_000);
    fake.emit("projects", projectsWith(89_000));
    expect(store.state.read?.baseline).toBe(90_000);
    store.switchMac(MAC_A.id);
    expect(store.state.read?.baseline).toBe(50_000);
    store.removeMac(MAC_A.id);
    expect(localStorage.getItem("cce-remote:read:a")).toBeNull();
    expect(localStorage.getItem("cce-remote:read:b")).not.toBeNull();
  });

  test("mark all as read: nothing is new, it is kept for this Mac, and later activity is new again", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    phoneNow = 61_000;
    fake.emit("projects", projectsWith(60_000));
    expect(isNew(s1(), store.state.read)).toBe(true);
    phoneNow = 62_000;
    store.markAllRead();
    expect(isNew(s1(), store.state.read)).toBe(false);
    expect(loadReadState(MAC_A.id, localStorage)).toEqual(store.state.read);
    expect(store.state.read?.baseline).toBe(61_000); // up to the last frame: the list on screen
    fake.emit("projects", projectsWith(63_000));
    expect(isNew(s1(), store.state.read)).toBe(false);
    fake.emit("projects", projectsWith(63_001));
    expect(isNew(s1(), store.state.read)).toBe(true);
  });

  test("mark all as read covers every window", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    const session = (id: string, lastModified: number): SessionSummary => ({ id, title: id, lastModified, state: "idle", live: true, pendingCount: 0 });
    const windows = (lastModified: number): Project[] => [
      { id: "w1", name: "acme", folders: ["~/acme"], editor: "Visual Studio Code", claudeOpen: true, sessions: [session("a1", lastModified), session("a2", lastModified - 1)] },
      { id: "w2", name: "kit", folders: ["~/kit"], editor: "Cursor", claudeOpen: true, sessions: [session("b1", lastModified)] },
    ];
    fake.emit("projects", windows(49_000));
    phoneNow = 70_000;
    fake.emit("projects", windows(69_000));
    const newOnes = () => store.state.projects.flatMap((p) => p.sessions).filter((s) => isNew(s, store.state.read));
    expect(newOnes()).toHaveLength(3);
    store.markAllRead();
    expect(newOnes()).toHaveLength(0);
  });

  test("mark all as read covers what reached this phone, not what happened while it was away", () => {
    phoneNow = 50_000;
    readStore();
    welcomeAt(50_000);
    fake.emit("projects", projectsWith(49_000));
    phoneNow = 61_000;
    fake.emit("projects", projectsWith(60_000));
    visible(false); // the phone is locked; Claude finishes meanwhile, but nothing reaches the suspended app
    phoneNow = 600_000;
    visible(true); // back in front: the old socket still looks open
    store.markAllRead(); // on the list from before the lock
    expect(isNew(s1(), store.state.read)).toBe(false);
    fake.emit("projects", projectsWith(300_000)); // the Mac's list shows what happened meanwhile
    expect(isNew(s1(), store.state.read)).toBe(true);
  });

  test("mark all as read does nothing before the first list", () => {
    phoneNow = 50_000;
    readStore();
    store.markAllRead();
    expect(store.state.read).toBeNull();
    expect(localStorage.getItem("cce-remote:read:a")).toBeNull();
  });

  test("the demo keeps read state in memory only", () => {
    fake.emit("projects", projectsWith(49_000));
    expect(store.state.read).not.toBeNull();
    store.markAllRead();
    const keys = [...(localStorage as unknown as { data: Map<string, string> }).data.keys()];
    expect(keys.filter((key) => key.startsWith("cce-remote:read:"))).toEqual([]);
  });
});

// ---- Claude Code's usage meter on the Mac ----

describe("usage", () => {
  let phoneNow = 0;
  const frame: UsageFrame = { t: "usage", state: "ok", fiveHour: { percent: 42 }, at: 1 };
  /** Sets the page's visibility; `fire` also sends the event. */
  const visible = (on: boolean, fire = true) => {
    (document as unknown as { visibilityState: string }).visibilityState = on ? "visible" : "hidden";
    if (fire) fireDocument("visibilitychange");
  };
  const asked = () => fake.count("usageRefresh");

  function usageStore() {
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: true, createSource: () => fake, now: () => phoneNow });
    store.start();
  }

  test("a usage frame becomes state.usage, and a reconnect keeps it", () => {
    usageStore();
    fake.emit("usage", frame);
    expect(store.state.usage).toEqual(frame);
    fake.emit("state", "offline");
    expect(store.state.usage).toEqual(frame);
  });

  test("usage_refresh goes out after every welcome while the page is in front", () => {
    phoneNow = 0;
    usageStore();
    visible(true, false);
    welcome();
    welcome();
    expect(asked()).toBe(2);
    visible(false, false);
    welcome();
    expect(asked()).toBe(2);
  });

  test("every 5 minutes while open and visible, never while hidden", () => {
    phoneNow = 0;
    usageStore();
    visible(true, false);
    welcome();
    expect(asked()).toBe(1);
    phoneNow = 299_999;
    store.usageTick();
    expect(asked()).toBe(1);
    phoneNow = 300_000;
    store.usageTick();
    expect(asked()).toBe(2);
    visible(false);
    phoneNow = 900_000;
    store.usageTick();
    expect(asked()).toBe(2);
  });

  test("becoming visible sends one after 60 s, not before", () => {
    phoneNow = 0;
    usageStore();
    visible(true, false);
    welcome();
    visible(false);
    phoneNow = 59_999;
    visible(true);
    expect(asked()).toBe(1);
    visible(false);
    phoneNow = 60_000;
    visible(true);
    expect(asked()).toBe(2);
  });

  test("switching Macs clears the card", () => {
    saveMacs([MAC_A, MAC_B], localStorage);
    selectMac(MAC_A.id, localStorage);
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: false, createSource: () => fake, pushEnv: fakePushEnv().env, now: () => phoneNow });
    store.start();
    fake.emit("usage", frame);
    expect(store.state.usage).toEqual(frame);
    store.switchMac(MAC_B.id);
    expect(store.state.usage).toBeNull();
  });

  test("no usage frame: no card, no toast", async () => {
    usageStore();
    visible(true, false);
    welcome();
    await flush();
    expect(store.state.usage).toBeNull();
    expect(store.state.toasts).toEqual([]);
  });
});

describe("slash commands", () => {
  let phoneNow = 1_000_000;
  /** A store with this test's clock, connected, on the home screen. */
  function commandsStore() {
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: true, createSource: () => fake, now: () => phoneNow });
    store.start();
  }
  const calls = () => fake.calls.filter((c) => c.method === "commands");

  test("the first load asks the Mac and keeps the list", async () => {
    commandsStore();
    store.loadCommands("p1");
    expect(store.state.commands.p1).toEqual({ status: "loading", list: [], at: 0 });
    expect(calls().map((c) => c.args)).toEqual([["p1"]]);
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    expect(store.state.commands.p1).toEqual({ status: "ready", list: [{ name: "a" }], at: phoneNow });
  });

  test("a fresh list is not asked again; an old one is, and stays on screen meanwhile", async () => {
    commandsStore();
    store.loadCommands("p1");
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    const at = phoneNow;
    phoneNow += 59_999;
    store.loadCommands("p1");
    expect(calls()).toHaveLength(1);
    phoneNow += 2;
    store.loadCommands("p1");
    expect(calls()).toHaveLength(2);
    expect(store.state.commands.p1).toEqual({ status: "ready", list: [{ name: "a" }], at });
  });

  test("an empty list is asked for again at the next look, showing it loads", async () => {
    commandsStore();
    store.loadCommands("p1");
    fake.last("commands").resolve!(ack({ commands: [] }));
    await flush();
    expect(store.state.commands.p1).toEqual({ status: "ready", list: [], at: phoneNow });
    store.loadCommands("p1"); // within 60 s: a window that had none (no Claude Code open yet) may have some now
    expect(calls()).toHaveLength(2);
    expect(store.state.commands.p1).toEqual({ status: "loading", list: [], at: 0 });
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    expect(store.state.commands.p1?.list).toEqual([{ name: "a" }]);
  });

  test("one request at a time", () => {
    commandsStore();
    store.loadCommands("p1");
    store.loadCommands("p1");
    expect(calls()).toHaveLength(1);
  });

  test("a failure without a list: failed; with one: the list stays", async () => {
    commandsStore();
    store.loadCommands("p1");
    fake.last("commands").reject!(new RemoteError("timeout"));
    await flush();
    expect(store.state.commands.p1).toEqual({ status: "failed", list: [], at: 0 });
    store.loadCommands("p1"); // a failed load is tried again
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    const at = phoneNow;
    phoneNow += 61_000;
    store.loadCommands("p1");
    fake.last("commands").reject!(new RemoteError("timeout"));
    await flush();
    expect(store.state.commands.p1).toEqual({ status: "ready", list: [{ name: "a" }], at });
  });

  test.each(["unknown_type", "unknown_method"])("an old Mac (%s): unsupported, and not asked again until the next welcome", async (code) => {
    commandsStore();
    store.loadCommands("p1");
    fake.last("commands").reject!(new RemoteError(code));
    await flush();
    expect(store.state.commands.p1).toEqual({ status: "unsupported", list: [], at: 0 });
    store.loadCommands("p1");
    expect(calls()).toHaveLength(1);
    fake.emit("welcome", { t: "welcome", v: 1, mac: { name: "example-mac" } });
    store.loadCommands("p1");
    expect(calls()).toHaveLength(2);
  });

  test("a reconnect makes every list stale", async () => {
    commandsStore();
    store.loadCommands("p1");
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    fake.emit("welcome", { t: "welcome", v: 1, mac: { name: "example-mac" } });
    store.loadCommands("p1");
    expect(calls()).toHaveLength(2);
    expect(store.state.commands.p1?.list).toEqual([{ name: "a" }]);
  });

  test("switching Macs forgets the lists, and a late answer from the old one is dropped", async () => {
    saveMacs([MAC_A, MAC_B], localStorage);
    selectMac(MAC_A.id, localStorage);
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: false, createSource: () => fake, pushEnv: fakePushEnv().env, now: () => phoneNow });
    store.start();
    store.loadCommands("p1");
    fake.last("commands").resolve!(ack({ commands: [{ name: "a" }] }));
    await flush();
    store.loadCommands("p2");
    const late = fake.last("commands");
    store.switchMac(MAC_B.id);
    expect(store.state.commands).toEqual({});
    late.resolve!(ack({ commands: [{ name: "from Mac A" }] }));
    await flush();
    expect(store.state.commands).toEqual({});
  });

  test("not connected: nothing is asked", () => {
    commandsStore();
    fake.emit("state", "offline");
    store.loadCommands("p1");
    expect(calls()).toHaveLength(0);
    expect(store.state.commands.p1).toBeUndefined();
  });
});

describe("following /clear", () => {
  let phoneNow = 1_000_000;
  const summary = (id: string, lastModified = 1): SessionSummary => ({ id, title: id, lastModified, state: "idle", live: true, pendingCount: 0 });
  const listing = (...ids: string[]) =>
    fake.emit("projects", [{ id: PROJECT, name: "p", folders: [], editor: "VS Code", claudeOpen: true, sessions: ids.map((id, i) => summary(id, i + 1)) }]);
  /** A store with this test's clock, on s1 of p1, which lists only s1. */
  function onS1() {
    store.stop();
    history.replaceState(null, "", "/");
    store = new Store({ demo: true, createSource: () => fake, now: () => phoneNow });
    store.start();
    listing(SESSION);
    store.openSession(PROJECT, SESSION);
    snapshot([said("m1", "first")]);
  }
  async function sendAndAck(text: string) {
    const sending = store.send(text, []);
    fake.last("send").resolve!(ack({ session: SESSION, uuid: `u-${text}` }));
    await sending;
  }

  test("after /clear the screen moves to the session Claude Code started", async () => {
    onS1();
    await sendAndAck("/clear");
    listing(SESSION, "s9");
    expect(view().session).toBe("s9");
    expect(store.state.route).toEqual({ name: "session", project: PROJECT, session: "s9" });
    expect(store.state.toasts.map((t) => t.text)).toContain("Continuing in the new session");
  });

  test.each(["/reset", "/new", " /clear "])("%p too", async (text) => {
    onS1();
    await sendAndAck(text);
    listing(SESSION, "s9");
    expect(view().session).toBe("s9");
  });

  test.each(["/clear now", "clear", "/compact"])("%p: no follow, a new session changes nothing", async (text) => {
    onS1();
    await sendAndAck(text);
    listing(SESSION, "s9");
    expect(view().session).toBe(SESSION);
  });

  test("a session listed before the ack still counts", async () => {
    onS1();
    const sending = store.send("/clear", []);
    listing(SESSION, "s9");
    fake.last("send").resolve!(ack({ session: SESSION, uuid: "u-1" }));
    await sending;
    expect(view().session).toBe("s9");
  });

  test("no new session within 30 s: nothing happens", async () => {
    onS1();
    await sendAndAck("/clear");
    phoneNow += 30_001;
    listing(SESSION, "s9");
    expect(view().session).toBe(SESSION);
  });

  test("leaving the screen ends the watch", async () => {
    onS1();
    await sendAndAck("/clear");
    store.navigate({ name: "home" });
    listing(SESSION, "s9");
    expect(store.state.route).toEqual({ name: "home" });
  });

  test("a /clear that failed starts no watch", async () => {
    onS1();
    const sending = store.send("/clear", []);
    fake.last("send").reject!(new RemoteError("not_running_in_vscode"));
    await sending;
    listing(SESSION, "s9");
    expect(view().session).toBe(SESSION);
  });
});
