import { describe, expect, test } from "bun:test";
import { patchSessionStatusDots } from "../patch.ts";
import { type El, elements, evaluate, jsx } from "../remote-bridge/test/fixtures/bundles.ts";
import { ROWS, ROW_220, ROW_341 } from "./fixtures/rows.ts";

const quiet = () => {};
const signal = <T>(value: T) => ({ value });

/** A session as the row reads it: signals for what the status looks at, idle by default. */
function session(over: Record<string, unknown> = {}) {
  return {
    sessionId: signal("s-1"),
    title: signal("Fix the build"),
    busy: signal(false),
    permissionRequests: signal([] as unknown[]),
    backgroundTaskIds: signal(new Set<string>()),
    isRemote: signal(false),
    ...over,
  };
}

/** Patches `code` and returns its row, run with a fake React and a fresh `window`. */
function patchedRow(code: string) {
  const result = patchSessionStatusDots(code, quiet);
  const window: Record<string, unknown> = {};
  const env = {
    fR: (fn: unknown) => fn, // forwardRef: the row is called directly
    Mm: (fn: unknown) => fn, // memo
    uS: () => {}, // the signals hook
    uR: (current: unknown) => ({ current }),
    uT: (value: unknown) => [value, () => {}],
    J$: jsx,
    j$: jsx,
    Kw: function Kw() {},
    Ww: () => false,
    Xq: undefined,
    Zd: String,
    window,
  };
  const { Rw } = evaluate(result.patched, env, ["Rw"]);
  const render = (props: Record<string, unknown>): El => Rw({ id: "row-1", isActive: false, ...props }, null);
  return { result, render };
}

const dotOf = (button: El) => elements(button.props.children).find((el) => el.props.className === "cce-status-dot");

describe("patchSessionStatusDots", () => {
  for (const [version, code] of Object.entries(ROWS)) {
    test(`${version}: the dot is the row button's first child, with the session's status`, () => {
      const { result, render } = patchedRow(code);
      expect(result.count).toBe(2);
      const running = render({ session: session({ busy: signal(true) }) });
      expect(running.type).toBe("button");
      expect(running.props.children[0]).toMatchObject({ type: "span", props: { className: "cce-status-dot", "data-status": "running" } });
      expect(dotOf(render({ session: session({ permissionRequests: signal([{ id: "p" }]) }) }))?.props["data-status"]).toBe("waiting");
      expect(dotOf(render({ session: session(), isActive: true }))?.props["data-status"]).toBe("seen");
    });
  }

  test("a session that worked and stopped while another one is viewed is done", () => {
    const { render } = patchedRow(ROW_341);
    const s = session({ busy: signal(true) });
    expect(dotOf(render({ session: s }))?.props["data-status"]).toBe("running");
    s.busy.value = false;
    expect(dotOf(render({ session: s }))?.props["data-status"]).toBe("done");
    expect(dotOf(render({ session: s, isActive: true }))?.props["data-status"]).toBe("seen");
  });

  test("2.1.341's children sit over 600 characters after the button's className", () => {
    const className = ROW_341.indexOf("className:`${Qs.sessionItem}");
    expect(ROW_341.indexOf(",children:[", className) - className).toBeGreaterThan(600);
  });

  test("only the button's own children take the dot, not children nested in another prop", () => {
    const code = ROW_341.replace(`title:e.remote?`, `tip:{children:[j$("span",{children:"tip"})]},title:e.remote?`);
    const { result, render } = patchedRow(code);
    expect(result.count).toBe(2);
    const button = render({ session: session() });
    expect(button.props.children[0].props.className).toBe("cce-status-dot");
    expect(elements(button.props.tip.children).some((el) => el.props.className === "cce-status-dot")).toBe(false);
  });

  test("classic createElement form: the dot goes right after the button's props", () => {
    const code =
      `var Qs={sessionItem:"sessionItem_Tq83Lm",active:"active_Tq83Lm",sessionName:"sessionName_Tq83Lm"};` +
      `var Rw=Pr.forwardRef(function({session:e,isActive:a,onClick:c,onMouseMove:m},f){uS();` +
      `return Ve.default.createElement("button",{ref:f,className:\`\${Qs.sessionItem} \${a?Qs.active:""}\`,onClick:c,` +
      `onMouseMove:m},Ve.default.createElement("span",{className:Qs.sessionName},e.title.value))});`;
    const result = patchSessionStatusDots(code, quiet);
    expect(result.count).toBe(2);
    const createElement = (type: unknown, props: Record<string, unknown>, ...children: unknown[]) =>
      jsx(type, { ...props, children });
    const env = { Pr: { forwardRef: (fn: unknown) => fn }, Ve: { default: { createElement } }, uS: () => {}, window: {} };
    const { Rw } = evaluate(result.patched, env, ["Rw"]);
    const button: El = Rw({ session: session({ busy: signal(true) }), isActive: false }, null);
    expect(button.props.children[0]).toMatchObject({ type: "span", props: { className: "cce-status-dot", "data-status": "running" } });
    expect(button.props.children[1].props.className).toBe("sessionName_Tq83Lm");
  });

  test("without a children array to put the dot in, the row is left as it was", () => {
    const code = ROW_220.replace(/children:\[r\?[^]*?\]\}\)\}\);$/, `children:j$("span",{className:Qs.sessionName,children:e.title.value})})});`);
    expect(code).not.toBe(ROW_220);
    const result = patchSessionStatusDots(code, quiet);
    expect(result).toEqual({ patched: code, count: 0 });
  });
});
