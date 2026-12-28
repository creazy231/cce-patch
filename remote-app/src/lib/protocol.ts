// The phone protocol (version 1): the shapes the bridge sends and receives over the WebSocket.
// The bridge lives in remote-bridge/ and is built separately; these types mirror its contract
// (docs/superpowers/specs/2026-11-19-phone-remote-design.md, "Bridge: phone protocol").

import type { PushPrefs, PushSetup } from "./push";

export const PROTOCOL_VERSION = 1;

// ---- projects and sessions ----------------------------------------------------------------------

export type SessionState = "waiting" | "running" | "unread" | "idle";

export interface SessionSummary {
  id: string;
  title: string;
  /** Epoch milliseconds. */
  lastModified: number;
  state: SessionState;
  live: boolean;
  gitBranch?: string;
  worktree?: string;
  /** How many prompts wait for an answer. */
  pendingCount: number;
}

/** One open editor window. */
export interface Project {
  id: string;
  name: string;
  folders: string[];
  editor: string;
  /** False when Claude Code isn't open in that window (no sessions then). */
  claudeOpen: boolean;
  sessions: SessionSummary[];
}

// ---- transcript entries -------------------------------------------------------------------------

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; text: string; isError?: boolean }
  | { type: "image"; omitted: true }
  | { type: "document"; title?: string };

export interface PhoneResult {
  subtype: string;
  isError: boolean;
  durationMs?: number;
  costUsd?: number;
  numTurns?: number;
}

/** One transcript entry, already trimmed by the bridge. */
export interface PhoneMessage {
  uuid: string;
  type: "user" | "assistant" | "result" | "system";
  ts?: string;
  content?: ContentBlock[];
  /** Only "compact_boundary" reaches the phone. */
  subtype?: string;
  /** The CLI's replay of a prompt (same uuid as the message that was sent). */
  isReplay?: boolean;
  /** The tool_use id of the Task/Agent call a subagent message belongs to. */
  parent?: string;
  result?: PhoneResult;
}

/** Live partial output. `text` only comes with `content_block_delta`. */
export interface StreamEvent {
  type: "message_start" | "content_block_start" | "content_block_delta" | "content_block_stop" | "message_stop";
  index?: number;
  text?: string;
}

// ---- prompts waiting for the user ---------------------------------------------------------------

export type PendingKind = "tool" | "question" | "plan" | "dialog";

export interface Pending {
  requestId: string;
  kind: PendingKind;
  toolName: string;
  /** question: `questions` (see Question); plan: `plan` (Markdown); tool: the tool's input. */
  input: Record<string, unknown>;
  suggestions?: unknown[];
  canAlwaysAllow: boolean;
  alwaysLabel?: string;
  reason?: string;
  createdAt: number;
  dialogKind?: string;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

/** An entry of `Pending.input.questions` for kind "question". */
export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

/** What the phone sends back with `answer`; the bridge builds the exact VS Code payload from it. */
export type Choice =
  | { kind: "allow" }
  | { kind: "allowAlways" }
  | { kind: "deny"; reason?: string }
  | { kind: "answers"; answers: Record<string, string> }
  | { kind: "approveAuto" }
  | { kind: "approveManual" }
  | { kind: "keepPlanning"; feedback?: string }
  | { kind: "cancel" };

// ---- slash commands -----------------------------------------------------------------------------

/**
 * One of a window's slash commands: the Claude Code commands VS Code's `/` menu lists for it. `name` is what goes
 * after the `/` (a plugin's command may be `plugin:name`, an MCP server's prompt `server:prompt (MCP)`).
 */
export interface SlashCommand {
  name: string;
  description?: string;
  /** What the command takes after its name, e.g. "[pr number]". */
  argumentHint?: string;
  aliases?: string[];
  /** The plugin it comes from. */
  plugin?: string;
}

// ---- frames -------------------------------------------------------------------------------------

export interface ImageUpload {
  mediaType: string;
  /** Base64, without a data: prefix. */
  data: string;
}

/** Phone to Mac. */
export type ClientMsg =
  | { t: "pair"; code: string; device: string }
  | { t: "hello"; v: number; deviceId: string; token: string }
  | { t: "sub"; project: string; session: string }
  | { t: "unsub"; project: string; session: string }
  | { t: "send"; id: string; project: string; session: string | null; text: string; images?: ImageUpload[] }
  | { t: "answer"; id: string; project: string; session: string; requestId: string; choice: Choice }
  | { t: "interrupt"; id: string; project: string; session: string }
  | { t: "open"; id: string; project: string; session: string }
  | { t: "openClaude"; id: string; project: string }
  | { t: "push_set"; id: string; subscription: PushSetup["subscription"]; vapid: PushSetup["vapid"]; subject: string; prefs: PushPrefs }
  | { t: "push_clear"; id: string }
  | { t: "push_test"; id: string }
  | { t: "visibility"; visible: boolean }
  | { t: "usage_refresh" }
  | { t: "commands"; id: string; project: string }
  | { t: "ping" };

/** The answer to `send`, `answer`, `interrupt`, `open`, `openClaude`, `commands` and the push requests. */
export interface Ack {
  t: "ack";
  id: string;
  ok: boolean;
  error?: string;
  /** push_test: the push service's HTTP status, when the Mac got one. */
  status?: number;
  /** push_test: why a status-0 failure happened (refused, too_large, invalid, network, timeout, aborted). */
  reason?: string;
  /** send: the session the message went to (the new one for a new session). */
  session?: string;
  /** send: the uuid of the user message the bridge injected; the CLI replays it with `isReplay`. */
  uuid?: string;
  /** commands: the window's slash commands (an older Mac answers `unknown_type` instead). */
  commands?: SlashCommand[];
}

export interface PairedFrame {
  t: "paired";
  deviceId: string;
  token: string;
  mac: { name: string };
}

export interface WelcomeFrame {
  t: "welcome";
  v: number;
  mac: { name: string };
  /** This Mac holds a push subscription for this phone. */
  push?: boolean;
  /** The Mac's clock (epoch ms) when it sent the welcome; an older Mac leaves it out. */
  now?: number;
}

/** One limit of Claude Code's usage meter on the Mac. */
export interface UsageLimit {
  /** The share used, in percent (42.5); it may pass 100. */
  percent: number;
  /** When the limit resets, epoch ms. */
  resetsAt?: number;
}

/**
 * Claude Code's usage meter on the Mac (the 5-hour and weekly limits of the account it is logged in to).
 * `none`: Claude Code has the meter but no numbers yet; `unsupported`: no window's Claude Code has it.
 */
export interface UsageFrame {
  t: "usage";
  state: "ok" | "none" | "unsupported";
  fiveHour?: UsageLimit;
  week?: UsageLimit;
  /** When the Mac got these numbers, epoch ms (the Mac's clock). */
  at?: number;
  /** The email of the Claude account Claude Code on the Mac is signed in to: whose limits these are. */
  account?: string;
}

export interface ProjectsFrame {
  t: "projects";
  projects: Project[];
}

export interface SnapshotFrame {
  t: "snapshot";
  project: string;
  session: string;
  messages: PhoneMessage[];
  pending: Pending[];
  state: SessionState;
  live: boolean;
  /** How many older messages were cut off. */
  truncatedBefore: number;
  /** The message Claude Code suggests next, when there is one (see SuggestionFrame). */
  suggestion?: string;
}

export interface MessageFrame {
  t: "msg";
  project: string;
  session: string;
  message: PhoneMessage;
}

export interface StreamFrame {
  t: "stream";
  project: string;
  session: string;
  event: StreamEvent;
}

/** The full list of open prompts of a session, sent whenever it changes. */
export interface PendingFrame {
  t: "pending";
  project: string;
  session: string;
  pending: Pending[];
}

/**
 * The message Claude Code suggests next, sent right after the turn it came with: VS Code shows it in the empty message
 * box. Null once it is over (the session's next turn started, or its Claude process is gone).
 */
export interface SuggestionFrame {
  t: "suggestion";
  project: string;
  session: string;
  suggestion: string | null;
}

/**
 * Before the welcome: bad_code, server_error (pairing); unsupported_version, bad_token, bad_origin (hello).
 * After it: revoked, disabled, too_many_connections, too_many_subscriptions, snapshot_failed, bad_request.
 * `message` is the Mac's own text for it.
 */
export interface ErrorFrame {
  t: "error";
  code: string;
  message: string;
  /** snapshot_failed: the session it is about. */
  project?: string;
  session?: string;
}

export interface PongFrame {
  t: "pong";
}

/** Mac to phone. */
export type ServerMsg =
  | PairedFrame
  | WelcomeFrame
  | ProjectsFrame
  | SnapshotFrame
  | MessageFrame
  | StreamFrame
  | PendingFrame
  | SuggestionFrame
  | UsageFrame
  | Ack
  | ErrorFrame
  | PongFrame;
