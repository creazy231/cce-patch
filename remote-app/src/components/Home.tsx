// Home: the Mac, one Active list of every session that runs or waits for you (across all windows), then each
// open window (project) with the rest of its sessions. A green dot marks activity this phone hasn't shown yet,
// and the page warms up (the ember) while anything needs you.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Project, SessionSummary } from "../lib/protocol";
import type { ReadState } from "../lib/readstate";
import { branchLabel, folderLabel, relativeTime, shortEditor, type DotState } from "../state/format";
import { dotState, homeSections, tally as tallyOf, type ActiveRow, type WindowSection } from "../state/home";
import { waitingCount } from "../state/store";
import { Branch, Check, ChevronDown, ChevronRight, Ellipsis, Laptop, Plus, Sliders, Terminal } from "./icons";
import { ConnectionBanner, Sheet, StatusDot, memo, useApp, type SheetAction } from "./ui";
import { UsageCard } from "./UsageCard";

/** Remembered while a session is open, so coming back lands where the list was. */
let savedScroll = 0;

function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function Home() {
  const { state, store } = useApp();
  const now = useNow(30_000);
  const scroller = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [menu, setMenu] = useState<Project | null>(null);
  const [switching, setSwitching] = useState(false);
  const open = useMemo(() => (project: string, session: string) => store.openSession(project, session), [store]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = savedScroll;
    return () => {
      if (el) savedScroll = el.scrollTop;
    };
  }, []);

  useEffect(() => {
    const el = scroller.current;
    const heading = title.current;
    if (!el || !heading || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setScrolled(entry ? !entry.isIntersecting : false), {
      root: el,
      threshold: 0,
      rootMargin: "-8px 0px 0px 0px",
    });
    observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  const { projects, conn, macs, read } = state;
  const sections = useMemo(() => homeSections(projects), [projects]);
  const tally = useMemo(() => tallyOf(projects, read), [projects, read]);
  const waiting = waitingCount(projects);
  const mac = store.macName;
  const several = macs.length > 1;

  const macActions: SheetAction[] = [
    ...macs.map((m) => ({
      label: m.name,
      icon: <Laptop size={20} />,
      checked: m.id === state.macId,
      run: () => store.switchMac(m.id),
    })),
    { label: "Pair another Mac", icon: <Plus size={20} />, tone: "accent" as const, run: () => store.navigate({ name: "pair" }) },
  ];

  return (
    <div class={`screen home ${waiting > 0 ? "ember" : ""}`}>
      <header class={`topbar ${scrolled ? "scrolled" : ""}`}>
        <div class="topbar-status">
          <span class={`conn conn-${conn}`} aria-hidden="true" />
          <span>
            {conn === "open"
              ? "Connected"
              : conn === "unauthorized"
                ? "Not paired"
                : state.remoteOff
                  ? "Turned off"
                  : conn === "connecting"
                    ? "Connecting"
                    : "Offline"}
          </span>
        </div>
        <div class="topbar-title" aria-hidden={!scrolled}>
          {mac}
        </div>
        <button type="button" class="icon-btn" onClick={() => store.navigate({ name: "settings" })} aria-label="Settings">
          <Sliders size={22} />
        </button>
      </header>

      <div class="scroll" ref={scroller}>
        <div class="hero">
          <button
            type="button"
            class="hero-title-btn"
            onClick={() => setSwitching(true)}
            aria-label={several ? `${mac}, switch Mac` : `${mac}, Mac actions`}
          >
            <h1 class="large-title" ref={title}>
              {mac}
            </h1>
            <ChevronDown size={20} stroke={2.4} class="hero-chevron" />
          </button>
          <Summary tally={tally} projects={projects.length} conn={conn} onMarkAllRead={() => store.markAllRead()} />
        </div>

        {state.usage && <UsageCard usage={state.usage} macNow={store.macNow()} />}

        <ConnectionBanner />

        {projects.length === 0 ? (
          conn === "open" ? (
            <div class="empty">
              <div class="empty-mark" aria-hidden="true">
                <Terminal size={26} />
              </div>
              <h2>No windows open</h2>
              <p>
                Open a project in VS Code on {mac}, with the patched Claude Code. It shows up here by itself.
              </p>
            </div>
          ) : (
            <SkeletonProjects />
          )
        ) : (
          <>
            {sections.active.length > 0 && <ActiveSection rows={sections.active} now={now} read={read} onOpen={open} />}
            {sections.windows.map((section) => (
              <ProjectSection key={section.project.id} section={section} now={now} read={read} onMenu={setMenu} onOpen={open} />
            ))}
          </>
        )}
      </div>

      {menu && (
        <Sheet
          title={menu.name}
          subtitle={`${shortEditor(menu.editor)} · ${folderLabel(menu.folders)}`}
          onClose={() => setMenu(null)}
          actions={[
            { label: "New session", icon: <Plus size={20} />, tone: "accent", run: () => store.newSession(menu.id) },
            ...(menu.claudeOpen
              ? []
              : [{ label: "Open Claude Code", icon: <Terminal size={20} />, run: () => void store.openClaude(menu.id) }]),
          ]}
        />
      )}
      {switching && <Sheet title="Macs" onClose={() => setSwitching(false)} actions={macActions} />}
    </div>
  );
}

/** The counts under the title; while something is new, the button that marks it all read. */
function Summary(props: { tally: { waiting: number; running: number; new: number }; projects: number; conn: string; onMarkAllRead: () => void }) {
  const { tally, projects, conn } = props;
  if (projects === 0) return <p class="summary">{conn === "open" ? "Nothing open right now" : " "}</p>;
  const parts: Array<[DotState, string]> = [];
  if (tally.waiting) parts.push(["waiting", `${tally.waiting} need${tally.waiting === 1 ? "s" : ""} you`]);
  if (tally.running) parts.push(["running", `${tally.running} running`]);
  if (tally.new) parts.push(["new", `${tally.new} new`]);
  const counts = (
    <p class="summary">
      {parts.length === 0 ? (
        <span class="summary-part quiet">All quiet</span>
      ) : (
        parts.map(([state, text]) => (
          <span key={state} class={`summary-part s-${state}`}>
            <StatusDot state={state} label={false} />
            {text}
          </span>
        ))
      )}
      <span class="summary-part quiet">
        {projects} {projects === 1 ? "window" : "windows"}
      </span>
    </p>
  );
  if (tally.new === 0) return counts;
  return (
    <>
      {counts}
      <button type="button" class="summary-action" onClick={props.onMarkAllRead}>
        <Check size={15} stroke={2.6} />
        Mark all as read
      </button>
    </>
  );
}

function SkeletonProjects() {
  return (
    <div class="skeleton" aria-hidden="true">
      {[3, 2].map((rows, i) => (
        <div key={i} class="project">
          <div class="sk-line w40 tall" />
          <div class="sk-line w60" />
          <div class="group">
            {Array.from({ length: rows }, (_, r) => (
              <div key={r} class="row sk-row">
                <span class="sk-dot" />
                <div class="row-main">
                  <div class="sk-line w70" />
                  <div class="sk-line w40" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Every session that runs or waits for you, from all windows; each row names its window. */
const ActiveSection = memo(function ActiveSection(props: {
  rows: ActiveRow[];
  now: number;
  read: ReadState | null;
  onOpen: (project: string, session: string) => void;
}) {
  return (
    <section class="project active-list" aria-label="Active">
      <div class="project-head">
        <div class="project-text">
          <h2 class="project-name">Active</h2>
        </div>
      </div>
      <ul class="group" role="list">
        {props.rows.map(({ project, session }) => (
          <li key={`${project.id}|${session.id}`}>
            <SessionRow
              session={session}
              now={props.now}
              read={props.read}
              windowName={project.name}
              onOpen={() => props.onOpen(project.id, session.id)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
});

const ProjectSection = memo(function ProjectSection(props: {
  section: WindowSection;
  now: number;
  read: ReadState | null;
  onMenu: (project: Project) => void;
  onOpen: (project: string, session: string) => void;
}) {
  const { now, read } = props;
  const { project, sessions, allActive } = props.section;
  return (
    <section class="project" aria-label={project.name}>
      <div class="project-head">
        <div class="project-text">
          <h2 class="project-name">{project.name}</h2>
          <p class="project-meta">
            <span>{shortEditor(project.editor)}</span>
            <span class="sep" aria-hidden="true">
              ·
            </span>
            <span class="mono path">{folderLabel(project.folders)}</span>
          </p>
        </div>
        <button type="button" class="icon-btn subtle" onClick={() => props.onMenu(project)} aria-label={`Actions for ${project.name}`}>
          <Ellipsis size={22} />
        </button>
      </div>

      {!project.claudeOpen ? (
        <div class="group group-note">
          <p>Claude Code isn't open in this window.</p>
          <button type="button" class="pill-btn" onClick={() => props.onMenu(project)}>
            Open Claude Code
          </button>
        </div>
      ) : sessions.length === 0 && allActive ? (
        <div class="group group-note">
          <p>All active, see above.</p>
        </div>
      ) : sessions.length === 0 ? (
        <div class="group group-note">
          <p>No sessions yet.</p>
          <button type="button" class="pill-btn" onClick={() => props.onMenu(project)}>
            New session
          </button>
        </div>
      ) : (
        <ul class="group" role="list">
          {sessions.map((session) => (
            <li key={session.id}>
              <SessionRow session={session} now={now} read={read} onOpen={() => props.onOpen(project.id, session.id)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
});

function SessionRow(props: { session: SessionSummary; now: number; read: ReadState | null; windowName?: string; onOpen: () => void }) {
  const { session, now, read, windowName, onOpen } = props;
  const when = relativeTime(session.lastModified, now);
  const branch = branchLabel(session.gitBranch);
  const dot = dotState(session, read);
  const hasSub = Boolean(windowName || branch || session.worktree || session.pendingCount > 0);
  return (
    <button type="button" class="row" data-state={dot} onClick={onOpen}>
      <StatusDot state={dot} />
      <div class="row-main">
        <div class="row-top">
          <span class="row-title">{session.title || "Untitled"}</span>
          <time class="time">{when}</time>
        </div>
        {hasSub && (
          <div class="row-sub">
            {windowName && <span class="row-window">{windowName}</span>}
            {branch && (
              <span class="branch">
                <Branch size={13} stroke={2} />
                <span class="mono">{branch}</span>
              </span>
            )}
            {session.worktree && <span class="tag">worktree</span>}
            {session.pendingCount > 0 && (
              <span class="needs">{session.pendingCount > 1 ? `${session.pendingCount} prompts` : "Needs you"}</span>
            )}
          </div>
        )}
      </div>
      <ChevronRight size={16} stroke={2.2} class="row-chevron" />
    </button>
  );
}
