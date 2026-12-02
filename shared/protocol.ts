import type { PdfIndex } from './pdfSelect';
// Messages exchanged between the browser extension, cp2-bridge (runs next to the browser)
// and cp2 (runs next to your files). Bridge <-> cp2 travels over VS Code commands, so
// everything here must be plain JSON.

import type { ContestRef, ProblemRef, Site } from './problemId';

export const DEFAULT_BRIDGE_PORT = 27122;
/**
 * 2: toolbar popup actions (`action` / `ack` with a result) and `welcome`; `hello` names the browser; `focus` says when
 * the browser was last used. Older peers keep working: the bridge still takes `icon` from a v1 browser extension, and
 * cp2 still takes `icon` events from a v1 bridge.
 */
export const PROTOCOL_VERSION = 2;

export interface SampleTest {
  input: string;
  output: string;
}

export interface ProblemData {
  ref: ProblemRef;
  /** Display name, e.g. "D2. Restricted Sorting (Hard)" or "C - 2^a b^2". */
  name: string;
  timeLimitMs?: number;
  memoryLimitMb?: number;
  interactive?: boolean;
  tests: SampleTest[];
  /** The statement is a PDF: samples are extracted from it when importing. */
  pdfUrl?: string;
  /** File I/O problems (AIO style): the names the judge reads / writes. */
  ioFiles?: { input: string; output: string };
  /** Why no samples were found (shown in VS Code). */
  note?: string;
  /**
   * Not a judge problem (a plain PDF or some other page): only the samples are imported, the file
   * isn't linked to anything.
   */
  anonymous?: boolean;
  /** PDF statements: where each sample is in the text, to keep only those in a selection. */
  pdfIndex?: PdfIndex;
  /**
   * What's selected in the PDF viewer when importing. `known: false`: the viewer couldn't be asked (a local file, or
   * another extension's viewer), so VS Code may look at the clipboard instead.
   */
  pdfSelection?: { known: boolean; text: string };
  scrapedAt: number;
}

export interface ContestTask {
  index: string;
  taskId: string;
  name?: string;
  url: string;
  timeLimitMs?: number;
  memoryLimitMb?: number;
}

export interface ContestInfo {
  ref: ContestRef;
  name: string;
  /** null when the task list is not visible yet (contest not started). */
  tasks: ContestTask[] | null;
  startTime?: number;
  endTime?: number;
  seenAt: number;
}

export type VerdictStatus = 'judging' | 'accepted' | 'rejected' | 'partial';

export interface VerdictUpdate {
  ref: ProblemRef;
  submissionId?: string;
  status: VerdictStatus;
  /** Site text, e.g. "Wrong answer on test 3", "Running on test 12", "AC". */
  text: string;
  /** Two-letter badge: AC WA TL ML RE CE PE OL IL ... */
  short?: string;
  url?: string;
  at: number;
  final: boolean;
}

/** What the browser currently considers "most recent". */
export interface FocusState {
  problem: ProblemData | null;
  contest: ContestInfo | null;
}

/** Things the toolbar popup asks VS Code to do (in the VS Code window focused last). */
export type BrowserAction =
  /** Import into the active file (the old toolbar click). `problem: null` with `error`: nothing to import. */
  | { kind: 'import'; problem: ProblemData | null; error?: string }
  /** Write Contest for this contest (asks for the folder in VS Code). */
  | { kind: 'writeContest'; contest: ContestInfo | null }
  /** Submit the active file to the problem it's linked to. */
  | { kind: 'submit' }
  /** What the popup shows about VS Code: answered with a `VscodeStatus` in the ack's result. */
  | { kind: 'status' };

export type BrowserActionKind = BrowserAction['kind'];

/** VS Code's side of the popup: the active file and what it's linked to. */
export interface VscodeStatus {
  /** Basename of the active source file, null when none. */
  file: string | null;
  /** The problem the file is linked to, e.g. "2000 A" / "CSES 1068". */
  problem: string | null;
  problemName?: string;
  problemUrl?: string;
  /** Whether Submit applies; `submitNote` says why not. */
  canSubmit: boolean;
  submitNote?: string;
  workspace?: string;
}

// ---------------- browser -> bridge ----------------

export type BrowserToBridge =
  /**
   * `browser`: "Chrome", "Brave", "Edge", ... `instance`: random id of this browser profile's extension (stays the same
   * across reconnects, so the bridge can tell two browsers apart).
   */
  | { type: 'hello'; role: 'browser'; version: number; agent?: string; browser?: string; instance?: string }
  /** `at`: when the user last used a judge page in this browser (focus re-sent on reconnect is older). */
  | { type: 'focus'; focus: FocusState; at?: number }
  /** First interaction with a problem page since it loaded (drives auto-import of contest files). */
  | { type: 'visit'; problem: ProblemData }
  /** v1 toolbar click: same as an `import` action. */
  | { type: 'icon'; requestId: string; problem: ProblemData | null; error?: string }
  /** Toolbar popup: goes to the VS Code window focused last, which answers with an `ack`. */
  | { type: 'action'; requestId: string; action: BrowserAction }
  | { type: 'verdict'; update: VerdictUpdate }
  | { type: 'response'; id: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'pong' };

// ---------------- bridge -> browser ----------------

export type BrowserRequest =
  | { op: 'scrape'; args: { ref?: ProblemRef } }
  | { op: 'tasks'; args: { site: Site; contestId: string } }
  | { op: 'submit'; args: SubmitArgs };

export interface SubmitArgs {
  ref: ProblemRef;
  code: string;
  fileName: string;
  /** Regexes (as strings) matched against the site's language names, in priority order. */
  languagePatterns: string[];
}

export interface SubmitResult {
  ok: boolean;
  message?: string;
}

export type BridgeToBrowser =
  | ({ type: 'request'; id: string } & BrowserRequest)
  /** Answer to an `icon` / `action`. `result`: e.g. the `VscodeStatus` for a status query. */
  | { type: 'ack'; requestId: string; ok: boolean; message: string; result?: unknown }
  /** Sent after `hello` (v2 bridges): lets the browser know which actions the bridge relays. */
  | { type: 'welcome'; version: number; windows: number }
  | { type: 'ping' };

// ---------------- bridge -> cp2 (via the `cp2._bridgeEvent` command) ----------------

export type BridgeEvent =
  | { type: 'connection'; connected: boolean }
  | { type: 'focus'; focus: FocusState }
  | { type: 'visit'; problem: ProblemData }
  | { type: 'icon'; requestId: string; problem: ProblemData | null; error?: string }
  /** Answered with `CMD_BRIDGE_ACK(requestId, ok, message, result?)`. */
  | { type: 'action'; requestId: string; action: BrowserAction }
  | { type: 'verdict'; update: VerdictUpdate };

export interface BridgeState {
  connected: boolean;
  focus: FocusState;
  leader: boolean;
  /** Connected browsers, most recently used first, e.g. ["Brave", "Chrome"] (v2 bridges). */
  browsers?: string[];
}

export const CMD_BRIDGE_EVENT = 'cp2._bridgeEvent';
export const CMD_BRIDGE_REQUEST = 'cp2bridge._request';
export const CMD_BRIDGE_STATE = 'cp2bridge._state';
export const CMD_BRIDGE_ACK = 'cp2bridge._ack';
export const CMD_BRIDGE_SNIPPET = 'cp2bridge._snippet';
