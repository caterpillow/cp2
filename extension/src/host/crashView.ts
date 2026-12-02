// Steps through a crash's stack trace with VS Code's own debugger UI: a tiny debug adapter that never runs anything,
// it only replays the frames cp2 read (from a sanitizer report, a Python traceback or gdb). The floating debug toolbar
// moves between frames (Step Into: towards the crash, Step Out / Step Over: towards main), the editor shows the
// frame's line, and the operation on it (the failing subscript, the call into the next frame) gets a stronger colour.
// Clicking or typing in an editor ends it.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CrashFrame, CrashTrace, isSystemFile, operationRange, reportFrame, shortFunc } from '../core/crash';

export const CRASH_DEBUG_TYPE = 'cp2-crash';

export interface CrashShow {
  trace: CrashTrace;
  /** The solution file (its frames are the ones reported). */
  mainFile: string;
  /** "Sample 2", "Case 3". */
  caseLabel: string;
  /** Lines may have moved: the source changed after the run. */
  stale?: boolean;
}

type Msg = { seq: number; type: string; command?: string; arguments?: any; event?: string };

function lineOf(file: string, line: number): string {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  if (doc) return line - 1 < doc.lineCount ? doc.lineAt(line - 1).text : '';
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)[line - 1] ?? '';
  } catch {
    return '';
  }
}

/** Where a frame points: its line, and the columns of the operation on it (null: the whole line). */
export function frameRange(t: CrashTrace, i: number): { file: string; line: number; op: [number, number] | null } | null {
  const f = t.frames[i];
  if (!f?.file || !f.line) return null;
  const text = lineOf(f.file, f.line);
  const innermost = t.frames.findIndex((g) => !!g.line) === i;
  const op = operationRange(text, { col: f.col, endCol: f.endCol, callee: t.frames[i - 1]?.func, kind: innermost ? t.kind : undefined });
  return { file: f.file, line: f.line, op };
}

export class TraceAdapter implements vscode.DebugAdapter {
  private emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  private seq = 1;
  private launched = false;
  private configured = false;
  readonly first: number;
  cur: number;

  constructor(
    readonly show: CrashShow,
    private onFocus: (i: number) => void,
  ) {
    this.first = Math.max(0, reportFrame(show.trace, show.mainFile));
    this.cur = this.first;
  }

  private get frames(): CrashFrame[] {
    return this.show.trace.frames;
  }

  private available(i: number): boolean {
    const f = this.frames[i];
    return !!f?.file && !!f.line && path.isAbsolute(f.file) && fs.existsSync(f.file);
  }

  private send(m: object): void {
    this.emitter.fire({ seq: this.seq++, ...m } as vscode.DebugProtocolMessage);
  }

  private respond(req: Msg, body: object = {}, ok = true, message?: string): void {
    this.send({ type: 'response', request_seq: req.seq, command: req.command, success: ok, message, body });
  }

  private event(event: string, body: object = {}): void {
    this.send({ type: 'event', event, body });
  }

  /** Stops on frame `i`. Not 'step': VS Code would keep the de-emphasised frames above it in focus. */
  private stopAt(i: number, exception = false): void {
    this.cur = i;
    const f = this.frames[i];
    this.event('stopped', {
      reason: exception ? 'exception' : 'goto',
      description: exception ? `${this.show.trace.kind} (${this.show.caseLabel})` : `frame ${i + 1} of ${this.frames.length}: ${shortFunc(f?.func)}`,
      text: exception ? this.show.trace.message : undefined,
      threadId: 1,
      allThreadsStopped: true,
    });
    this.onFocus(i);
  }

  private move(dir: -1 | 1, userOnly: boolean): void {
    for (let i = this.cur + dir; i >= 0 && i < this.frames.length; i += dir) {
      if (!this.available(i)) continue;
      if (userOnly && isSystemFile(this.frames[i].file)) continue;
      return this.stopAt(i);
    }
    // Nowhere further that way: stay (the toolbar waits for a stop after every step).
    this.stopAt(this.cur, this.cur === this.first);
  }

  private frameName(f: CrashFrame): string {
    const name = shortFunc(f.func);
    if (!f.args) return name;
    const bare = name.replace(/\(.*\)$/, '');
    return `${bare}(${f.args.map((a) => `${a.name}=${a.value.length > 24 ? a.value.slice(0, 23) + '…' : a.value}`).join(', ')})`;
  }

  handleMessage(raw: vscode.DebugProtocolMessage): void {
    const m = raw as Msg;
    if (m.type !== 'request') return;
    const a = m.arguments ?? {};
    switch (m.command) {
      case 'initialize':
        this.respond(m, { supportsConfigurationDoneRequest: true, supportsExceptionInfoRequest: true, supportsRestartRequest: true, supportsEvaluateForHovers: true, supportsTerminateRequest: true });
        this.event('initialized');
        return;
      case 'launch':
        this.respond(m);
        this.launched = true;
        return this.maybeStart();
      case 'configurationDone':
        this.respond(m);
        this.configured = true;
        return this.maybeStart();
      case 'setBreakpoints':
        return this.respond(m, { breakpoints: (a.breakpoints ?? []).map(() => ({ verified: false, message: 'cp2 is only showing a stack trace' })) });
      case 'setExceptionBreakpoints':
      case 'setFunctionBreakpoints':
        return this.respond(m, { breakpoints: [] });
      case 'threads':
        return this.respond(m, { threads: [{ id: 1, name: path.basename(this.show.mainFile) }] });
      case 'stackTrace': {
        const frames = this.frames.map((f, i) => {
          const avail = this.available(i);
          // Frames inside the one shown, and library frames, step aside so VS Code focuses frame `cur`.
          const aside = i !== this.cur && (i < this.cur || isSystemFile(f.file));
          const r = avail ? frameRange(this.show.trace, i) : null;
          // A frame whose file isn't here (libc's) gets no source, or VS Code would offer to open it and fail.
          const where = !avail && f.file ? ` (${path.basename(f.file)}${f.line ? `:${f.line}` : ''})` : '';
          return {
            id: i + 1,
            name: this.frameName(f) + where,
            source: avail ? { name: path.basename(f.file!), path: f.file, presentationHint: aside ? 'deemphasize' : undefined } : undefined,
            line: f.line ?? 0,
            column: r?.op?.[0] ?? f.col ?? 1,
            presentationHint: aside ? 'subtle' : 'normal',
          };
        });
        return this.respond(m, { stackFrames: frames, totalFrames: frames.length });
      }
      case 'scopes': {
        const i = (a.frameId ?? 1) - 1;
        const f = this.frames[i];
        const scopes = [{ name: 'Crash', variablesReference: 1, expensive: false }];
        if (f?.args?.length) scopes.push({ name: 'Arguments', variablesReference: (i + 1) * 4 + 1, expensive: false });
        if (f?.locals?.length) scopes.push({ name: 'Locals', variablesReference: (i + 1) * 4 + 2, expensive: false });
        return this.respond(m, { scopes });
      }
      case 'variables': {
        const ref: number = a.variablesReference ?? 0;
        const t = this.show.trace;
        let vars: { name: string; value: string }[] = [];
        if (ref === 1) {
          vars = [
            { name: 'error', value: t.message.replace(/\n/g, ' · ') },
            { name: 'case', value: this.show.caseLabel },
            { name: 'read from', value: t.via === 'gdb' ? 'a rerun under gdb' : t.via === 'python' ? 'the traceback' : t.via === 'assert' ? 'the assert message' : 'the sanitizer report' },
          ];
          if (this.show.stale) vars.push({ name: 'note', value: 'the file changed after this run: lines may have moved' });
        } else {
          const f = this.frames[Math.floor(ref / 4) - 1];
          vars = (ref % 4 === 1 ? f?.args : f?.locals) ?? [];
        }
        return this.respond(m, { variables: vars.map((v) => ({ name: v.name, value: v.value, variablesReference: 0 })) });
      }
      case 'evaluate': {
        // Hovering a name: its value in the frame shown, when gdb read it.
        const f = this.frames[(a.frameId ?? this.cur + 1) - 1];
        const name = String(a.expression ?? '').trim();
        const v = [...(f?.args ?? []), ...(f?.locals ?? [])].find((x) => x.name === name);
        if (v) return this.respond(m, { result: v.value, variablesReference: 0 });
        return this.respond(m, {}, false, a.context === 'hover' ? '' : 'not available: cp2 only has the values gdb printed');
      }
      case 'exceptionInfo': {
        const t = this.show.trace;
        const stack = t.frames
          .filter((f) => f.line)
          .slice(0, 30)
          .map((f) => `  at ${shortFunc(f.func)} (${f.file ? path.basename(f.file) : '?'}:${f.line})`)
          .join('\n');
        return this.respond(m, { exceptionId: t.kind, description: t.message, breakMode: 'always', details: { message: t.message, typeName: t.kind, stackTrace: stack } });
      }
      case 'stepIn':
        this.respond(m);
        return this.move(-1, false);
      case 'stepOut':
        this.respond(m);
        return this.move(1, false);
      case 'next':
        this.respond(m);
        return this.move(1, true);
      case 'restart':
        this.respond(m);
        return this.stopAt(this.first, true);
      case 'pause':
        this.respond(m);
        return this.stopAt(this.cur);
      case 'continue':
        this.respond(m, { allThreadsContinued: true });
        this.event('terminated');
        return;
      case 'disconnect':
      case 'terminate':
        this.respond(m);
        this.event('terminated');
        return;
      case 'source':
        return this.respond(m, {}, false, 'no source');
      default:
        return this.respond(m, {}, false, `${m.command} isn't available while viewing a crash`);
    }
  }

  private maybeStart(): void {
    if (!this.launched || !this.configured) return;
    this.launched = false; // once
    this.event('thread', { reason: 'started', threadId: 1 });
    this.stopAt(this.first, true);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export class CrashViewer implements vscode.Disposable {
  private shows = new Map<string, CrashShow>();
  private adapters = new Map<string, TraceAdapter>();
  private session: vscode.DebugSession | null = null;
  /** Selection changes right after cp2 moved the cursor itself aren't the user leaving. */
  private quietUntil = 0;
  private opDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('cp2.crash.operationBackground'),
    border: '1px solid',
    borderColor: new vscode.ThemeColor('cp2.crash.operationBorder'),
    borderRadius: '2px',
  });
  private lineDeco = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor('cp2.crash.lineBackground'), overviewRulerColor: new vscode.ThemeColor('cp2.crash.operationBorder'), overviewRulerLane: vscode.OverviewRulerLane.Full });
  private shown: { file: string; line: number; op: [number, number] | null } | null = null;
  private disposables: vscode.Disposable[] = [];

  constructor(private log: (m: string) => void) {
    const d = vscode.debug;
    this.disposables.push(
      this.opDeco,
      this.lineDeco,
      d.registerDebugAdapterDescriptorFactory(CRASH_DEBUG_TYPE, {
        createDebugAdapterDescriptor: (session) => {
          const show = this.shows.get(session.configuration.cp2TraceId);
          if (!show) return new vscode.DebugAdapterInlineImplementation(new TraceAdapter({ trace: { via: 'gdb', kind: 'nothing', message: 'Nothing to show', frames: [] }, mainFile: '', caseLabel: '' }, () => undefined));
          const ad = new TraceAdapter(show, (i) => this.focus(show.trace, i));
          this.adapters.set(session.id, ad);
          return new vscode.DebugAdapterInlineImplementation(ad);
        },
      }),
      d.onDidStartDebugSession((s) => {
        if (s.type === CRASH_DEBUG_TYPE) this.session = s;
      }),
      d.onDidTerminateDebugSession((s) => {
        if (s.type !== CRASH_DEBUG_TYPE) return;
        this.shows.delete(s.configuration.cp2TraceId);
        this.adapters.delete(s.id);
        if (this.session?.id === s.id) {
          this.session = null;
          this.clear();
        }
      }),
      // Clicking a frame in the Call Stack view.
      d.onDidChangeActiveStackItem((item) => {
        if (!item || !this.session || item.session.id !== this.session.id || !('frameId' in item)) return;
        const ad = this.adapters.get(item.session.id);
        if (ad) this.focus(ad.show.trace, item.frameId - 1, false);
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.paint()),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (!this.session || Date.now() < this.quietUntil) return;
        if (e.kind === vscode.TextEditorSelectionChangeKind.Mouse || e.kind === vscode.TextEditorSelectionChangeKind.Keyboard) this.end();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (this.session && e.contentChanges.length && e.document.uri.scheme === 'file') this.end();
      }),
    );
  }

  get active(): boolean {
    return !!this.session;
  }

  async show(s: CrashShow): Promise<boolean> {
    if (this.session) await vscode.debug.stopDebugging(this.session);
    const id = Math.random().toString(36).slice(2);
    this.shows.set(id, s);
    const f = s.trace.frames[Math.max(0, reportFrame(s.trace, s.mainFile))];
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(s.mainFile));
    this.quietUntil = Date.now() + 1500;
    const ok = await vscode.debug.startDebugging(
      folder,
      { type: CRASH_DEBUG_TYPE, request: 'launch', name: `cp2: ${s.trace.kind} in ${shortFunc(f?.func)} (${s.caseLabel})`, cp2TraceId: id, internalConsoleOptions: 'neverOpen' },
      { suppressDebugView: true, suppressSaveBeforeStart: true },
    );
    if (!ok) {
      this.shows.delete(id);
      this.log(`couldn't start the crash view for ${s.mainFile}`);
    }
    return ok;
  }

  /** Leaves the crash view (typing, clicking, another run). */
  end(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    this.clear();
    void vscode.debug.stopDebugging(s);
  }

  private focus(t: CrashTrace, i: number, moveCursor = true): void {
    this.shown = frameRange(t, i);
    this.quietUntil = Date.now() + 800;
    this.paint();
    const r = this.shown;
    if (!r || !moveCursor) return;
    // VS Code opens the frame and puts the cursor there itself; this covers the frame's file not being open yet.
    const visible = vscode.window.visibleTextEditors.some((e) => e.document.uri.fsPath === r.file);
    if (!visible) {
      const pos = new vscode.Position(r.line - 1, r.op ? r.op[0] - 1 : 0);
      void vscode.window.showTextDocument(vscode.Uri.file(r.file), { selection: new vscode.Range(pos, pos), preview: true }).then(
        () => (this.quietUntil = Date.now() + 500),
        () => undefined,
      );
    }
  }

  private paint(): void {
    const r = this.shown;
    for (const e of vscode.window.visibleTextEditors) {
      if (!r || e.document.uri.fsPath !== r.file || r.line > e.document.lineCount) {
        e.setDecorations(this.opDeco, []);
        e.setDecorations(this.lineDeco, []);
        continue;
      }
      const line = r.line - 1;
      const text = e.document.lineAt(line).text;
      const start = r.op ? Math.min(r.op[0] - 1, text.length) : text.length - text.trimStart().length;
      const end = r.op ? Math.min(r.op[1] - 1, text.length) : text.trimEnd().length;
      e.setDecorations(this.lineDeco, [new vscode.Range(line, 0, line, text.length)]);
      e.setDecorations(this.opDeco, end > start ? [new vscode.Range(line, start, line, end)] : []);
    }
  }

  private clear(): void {
    this.shown = null;
    this.paint();
  }

  dispose(): void {
    this.end();
    for (const d of this.disposables) d.dispose();
  }
}
