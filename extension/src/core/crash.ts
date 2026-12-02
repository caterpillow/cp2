// Where a program crashed: stack traces read from sanitizer / assert / Python output, or from a rerun under gdb when
// the program's own output doesn't say (plain segfaults, uncaught exceptions, aborts).

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Limits, wrapWithLimits } from './runner';

export interface CrashVar {
  name: string;
  value: string;
}

export interface CrashFrame {
  /** Function as printed: "get(int)", "dfs", "std::vector<int>::at". */
  func?: string;
  /** gdb: the call's arguments ("u=0, p=0x0"). */
  args?: CrashVar[];
  /** Absolute path when known. */
  file?: string;
  line?: number;
  /** 1-based, when the tool says (UBSan, Python's ^^^ markers). */
  col?: number;
  endCol?: number;
  /** gdb `bt full`: the frame's locals. */
  locals?: CrashVar[];
}

export interface CrashTrace {
  via: 'asan' | 'ubsan' | 'assert' | 'python' | 'gdb';
  /** Short name of what went wrong: "SEGV", "heap-buffer-overflow", "signed integer overflow", "IndexError". */
  kind: string;
  /** The tool's message (one or two lines). */
  message: string;
  /** Innermost first. */
  frames: CrashFrame[];
}

const MAX_FRAMES = 200;

/** Library and runtime code: frames there are shown, but the crash is reported at the first frame outside them. */
export function isSystemFile(file: string | undefined): boolean {
  if (!file) return true;
  if (!path.isAbsolute(file)) return true;
  return /^\/(usr|lib|lib64|opt|nix)\//.test(file) || /[\\/](mingw\d*|msys64|llvm|clang|gcc)[\\/]/i.test(file) || /[\\/]site-packages[\\/]|[\\/]lib[\\/]python\d/.test(file);
}

/** Relative paths are the compiler's (it ran in the source's folder); ones that don't exist there are libc's own. */
function resolve(file: string, cwd: string): string {
  if (path.isAbsolute(file)) return path.normalize(file);
  const abs = path.resolve(cwd, file);
  return fs.existsSync(abs) ? abs : file;
}

/** "file:12" / "file:12:5" at the end of a frame line (paths may contain spaces and colons on Windows). */
function splitLoc(loc: string): { file: string; line?: number; col?: number } {
  const m = loc.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!m) return { file: loc };
  return { file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined };
}

/** Splits "a=1, b={x = 2, y = 3}, s=\"a,b\"" at the top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') cur += s[++i] ?? '';
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseArgs(s: string): CrashVar[] {
  return splitTop(s).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? { name: a, value: '' } : { name: a.slice(0, i).trim(), value: a.slice(i + 1).trim() };
  });
}

// ---------------- sanitizers, assert, exceptions ----------------

// "#1 0x55d5 in dfs(int) /path/a.cpp:9" or "… in _start (/path/a.out+0x7464) (BuildId: …)". Function names can contain
// spaces (template arguments), so the location is found from its start: a path or "(module+offset)".
const SAN_FRAME = /^\s*#(\d+) 0x[0-9a-f]+ in (.+?) ((?:[A-Za-z]:)?[\\/.][^\n]*?:\d+(?::\d+)?|\([^()]*\+0x[0-9a-f]+\))(?: \(BuildId: [0-9a-f]+\))?$/i;
const SAN_FRAME_NOFUNC = /^\s*#(\d+) 0x[0-9a-f]+ (?:in )?\(([^)]+)\)/i;

/** Frames of the first `#0 … #n` block after `from` (sanitizer reports). */
function sanitizerFrames(lines: string[], from: number, cwd: string): CrashFrame[] {
  const frames: CrashFrame[] = [];
  let started = false;
  for (let i = from; i < lines.length && frames.length < MAX_FRAMES; i++) {
    const l = lines[i];
    const m = l.match(SAN_FRAME);
    if (m) {
      if (m[1] === '0' && started) break; // the next block (e.g. "previously allocated by")
      started = true;
      const loc = m[3];
      // "(/path/a.out+0x7464)": no source line.
      if (loc.startsWith('(')) frames.push({ func: m[2] });
      else {
        const { file, line, col } = splitLoc(loc);
        frames.push({ func: m[2], file: resolve(file, cwd), line, col });
      }
      continue;
    }
    const n = l.match(SAN_FRAME_NOFUNC);
    if (n) {
      if (n[1] === '0' && started) break;
      started = true;
      frames.push({});
      continue;
    }
    if (started && l.trim() === '') break;
  }
  return frames;
}

/**
 * Reads a crash out of a C / C++ program's stderr: AddressSanitizer and UBSan reports (with their stack traces when
 * printed), failed assert()s. null when it says nothing about where.
 */
export function parseNativeCrash(stderr: string, cwd: string): CrashTrace | null {
  const lines = stderr.split(/\r?\n/);
  // UBSan: "a.cpp:14:19: runtime error: signed integer overflow: …", stack trace below with print_stacktrace=1.
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(.*?):(\d+):(\d+): runtime error: (.*)$/);
    if (!m) continue;
    const file = resolve(m[1], cwd);
    const line = Number(m[2]);
    const col = Number(m[3]);
    const frames = sanitizerFrames(lines, i + 1, cwd);
    if (frames[0]?.file === file && frames[0].line === line) frames[0].col = col;
    else frames.unshift({ file, line, col });
    return { via: 'ubsan', kind: ubsanKind(m[4]), message: `runtime error: ${m[4]}`, frames };
  }
  // ASan / LSan / other sanitizers: "==123==ERROR: AddressSanitizer: heap-buffer-overflow on address …".
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/ERROR: (\w+Sanitizer): (.*)$/);
    if (!m) continue;
    const frames = sanitizerFrames(lines, i + 1, cwd);
    if (!frames.some((f) => f.file)) return null;
    const what = m[2].replace(/\s*\(pc 0x.*$/, '').replace(/ on (unknown )?address 0x[0-9a-f]+.*$/i, '').trim();
    const access = lines.slice(i + 1, i + 4).find((l) => /^(READ|WRITE) of size|The signal is caused by/.test(l.replace(/^==\d+==/, '')));
    return { via: 'asan', kind: what.split(/\s/)[0] || 'error', message: `${m[1]}: ${m[2].replace(/\s*\(pc 0x.*$/, '')}${access ? `\n${access.replace(/^==\d+==/, '').trim()}` : ''}`, frames };
  }
  // assert(): "a.out: a.cpp:16: int main(): Assertion `n == 4' failed."
  for (const l of lines) {
    const m = l.match(/^(?:.*?: )?(.+?):(\d+): (.+?): Assertion [`'](.*)' failed\.$/);
    if (!m) continue;
    const file = resolve(m[1], cwd);
    return { via: 'assert', kind: 'assertion failed', message: `Assertion \`${m[4]}' failed`, frames: [{ file, line: Number(m[2]), func: m[3].replace(/^.*?\s(?=[\w:~]+\()/, '') }] };
  }
  return null;
}

function ubsanKind(msg: string): string {
  const known = ['signed integer overflow', 'division by zero', 'shift exponent', 'left shift', 'index', 'load of null pointer', 'store to null pointer', 'member access within null pointer', 'reference binding to null pointer', 'load of misaligned', 'execution reached the end of a value-returning function', 'execution reached an unreachable'];
  const k = known.find((x) => msg.startsWith(x) || msg.includes(x));
  if (k === 'index') return 'index out of bounds';
  return k ?? msg.split(':')[0].slice(0, 40);
}

/** Uncaught C++ exception: "terminate called after throwing an instance of 'std::out_of_range'\n  what():  …". */
export function uncaughtException(stderr: string): string | null {
  const m = stderr.match(/terminate called after throwing an instance of '([^']+)'(?:\s*\n\s*what\(\):\s*(.*))?/);
  return m ? `uncaught ${m[1]}${m[2] ? `: ${m[2].trim()}` : ''}` : null;
}

// ---------------- Python ----------------

/** The last traceback in a Python program's stderr (3.11+ marks the failing expression with ^^^). */
export function parsePythonCrash(stderr: string, cwd: string): CrashTrace | null {
  const lines = stderr.split(/\r?\n/);
  const start = lines.lastIndexOf('Traceback (most recent call last):');
  if (start < 0) return null;
  const frames: CrashFrame[] = [];
  let i = start + 1;
  for (; i < lines.length; i++) {
    const m = lines[i].match(/^ {2}File "(.+)", line (\d+)(?:, in (.+))?$/);
    if (!m) {
      if (/^\s/.test(lines[i])) continue;
      break;
    }
    const f: CrashFrame = { file: resolve(m[1], cwd), line: Number(m[2]), func: m[3] };
    const code = lines[i + 1];
    const marks = lines[i + 2];
    if (code !== undefined && /^ {4}/.test(code) && marks !== undefined && /^\s*[~^]+\s*$/.test(marks)) {
      // The code line is shown stripped and indented by 4; the markers line up with it.
      const shown = code.slice(4);
      const first = marks.search(/[~^]/) - 4;
      const last = marks.replace(/\s+$/, '').length - 4;
      const src = f.file && fs.existsSync(f.file) ? (fs.readFileSync(f.file, 'utf8').split(/\r?\n/)[f.line! - 1] ?? '') : '';
      const indent = src.length - src.trimStart().length;
      if (first >= 0 && src.trim() === shown.trim()) {
        f.col = indent + first + 1;
        f.endCol = indent + last + 1;
      }
    }
    frames.push(f);
  }
  const last = lines.slice(i).find((l) => l.trim()) ?? lines[i] ?? '';
  const kind = last.match(/^([\w.]+)(:|$)/)?.[1] ?? 'error';
  // Python lists the outermost call first.
  frames.reverse();
  return frames.length ? { via: 'python', kind, message: last.trim(), frames: frames.slice(0, MAX_FRAMES) } : null;
}

// ---------------- gdb ----------------

const GDB_FRAME = /^#(\d+)\s+(?:0x[0-9a-f]+ in )?(.+?)(?: \((.*)\))?(?: at (.+):(\d+)| from (.+))?$/;

/** Frames (with locals) from `bt full`, plus the signal gdb reported. */
export function parseGdbOutput(out: string, cwd: string): CrashTrace | null {
  const lines = out.split(/\r?\n/);
  const sig = out.match(/Program (?:received|terminated with) signal (\w+), ([^\n]+)/);
  if (!sig) return null;
  const frames: CrashFrame[] = [];
  let cur: CrashFrame | null = null;
  let lastLocal: CrashVar | null = null;
  for (const l of lines) {
    if (/^#\d+\s/.test(l)) {
      const m = l.match(GDB_FRAME);
      if (!m) continue;
      if (m[1] === '0' && frames.length) break; // a second backtrace
      cur = { func: m[2].trim() };
      if (m[3] !== undefined) cur.args = parseArgs(m[3]);
      if (m[4]) {
        cur.file = resolve(m[4], cwd);
        cur.line = Number(m[5]);
      }
      frames.push(cur);
      lastLocal = null;
      if (frames.length >= MAX_FRAMES) break;
      continue;
    }
    if (!cur) continue;
    const v = l.match(/^ {8}(\S.*?) = (.*)$/);
    if (v) {
      lastLocal = { name: v[1], value: v[2] };
      (cur.locals ??= []).push(lastLocal);
    } else if (lastLocal && /^ {9,}\S/.test(l)) lastLocal.value += ' ' + l.trim();
  }
  if (!frames.length) return null;
  const extra = uncaughtException(out) ?? out.match(/^.*Assertion [`'].*' failed\.$/m)?.[0] ?? out.match(/runtime error: .*$/m)?.[0] ?? out.match(/ERROR: \w+Sanitizer: .*$/m)?.[0]?.replace(/\s*\(pc 0x.*$/, '');
  return { via: 'gdb', kind: sig[1], message: `${sig[1]} (${sig[2].trim()})${extra ? `\n${extra}` : ''}`, frames };
}

let gdbChecked: Promise<string | null> | null = null;

/** The gdb on PATH, or null. */
export function findGdb(): Promise<string | null> {
  if (!gdbChecked) {
    gdbChecked = new Promise((res) => {
      if (process.platform === 'darwin') return res(null); // needs code signing; lldb would be the tool there
      const p = spawn('gdb', ['--version'], { stdio: 'ignore', windowsHide: true });
      p.on('error', () => res(null));
      p.on('close', (code) => res(code === 0 ? 'gdb' : null));
    });
  }
  return gdbChecked;
}

/** Shell-quotes for gdb's `run` line (gdb starts the program through /bin/sh). */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface GdbRun {
  /** The program (exe and arguments) as it was run. */
  cmd: string[];
  cwd: string;
  input: string;
  limits: Limits;
  timeoutMs: number;
}

/**
 * Reruns the program under gdb on the same input and reads the backtrace (with arguments and locals). Sanitizer reports
 * are turned into aborts so gdb stops there too.
 */
export async function locateWithGdb(run: GdbRun, abort?: AbortSignal): Promise<{ trace: CrashTrace | null; output: string; error?: string }> {
  const gdb = await findGdb();
  if (!gdb) return { trace: null, output: '', error: 'gdb is not installed' };
  const env = { ...process.env };
  const add = (k: string, v: string) => (env[k] = env[k] ? `${env[k]}:${v}` : v);
  add('ASAN_OPTIONS', 'abort_on_error=1:detect_leaks=0');
  add('UBSAN_OPTIONS', 'abort_on_error=1:print_stacktrace=1');
  const args = [
    '-q', '-nx', '-batch',
    '-iex', 'set debuginfod enabled off',
    '-ex', 'set pagination off',
    '-ex', 'set width 0',
    '-ex', 'set confirm off',
    '-ex', 'set filename-display absolute',
    '-ex', 'set print frame-arguments scalars',
    '-ex', 'set print elements 64',
    '-ex', 'set print repeats 8',
    '-ex', 'set print pretty off',
    '-ex', `run < ${shq(run.input)} > /dev/null`,
    '-ex', 'bt full 48',
    '--args', ...run.cmd,
  ];
  const full = wrapWithLimits([gdb, ...args], run.limits);
  return new Promise((res) => {
    let out = '';
    const child = spawn(full[0], full.slice(1), { cwd: run.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const kill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(kill, run.timeoutMs);
    abort?.addEventListener('abort', kill, { once: true });
    const take = (d: Buffer) => {
      if (out.length < 4 << 20) out += d.toString('utf8');
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => {
      clearTimeout(timer);
      res({ trace: null, output: out, error: e.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      abort?.removeEventListener('abort', kill);
      const trace = parseGdbOutput(out, run.cwd);
      let error: string | undefined;
      if (!trace) error = /exited normally|exited with code/.test(out) ? "it didn't crash when run under gdb" : /No such file|not in executable format/.test(out) ? 'the program is gone (run the tests again)' : 'gdb found no stack trace';
      res({ trace, output: out, error });
    });
  });
}

// ---------------- reading a trace ----------------

/** The frame to report: the first one in `mainFile`, else the first outside library code, else the top. */
export function reportFrame(t: CrashTrace, mainFile: string): number {
  const norm = (f?: string) => (f ? path.normalize(f) : '');
  const main = norm(mainFile);
  let i = t.frames.findIndex((f) => norm(f.file) === main && f.line);
  if (i < 0) i = t.frames.findIndex((f) => f.line && !isSystemFile(f.file));
  return i;
}

/** "std::vector<int, std::allocator<int> >::operator[](unsigned long)" -> "std::vector::operator[]". */
export function shortFunc(name: string | undefined): string {
  if (!name) return '??';
  if (name.startsWith('<')) return name; // Python's <module>, <listcomp>
  let s = name.replace(/\[abi:\w+\]/g, '').replace(/std::__(cxx11|debug|1)::/g, 'std::');
  // Drop template arguments (nested), keeping operator<, operator<<, etc.
  let out = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (s.startsWith('operator', i) && depth === 0) {
      const m = s.slice(i).match(/^operator\s*(<<=|>>=|<=>|<<|>>|<=|>=|->\*|->|\(\)|\[\]|[<>]|\S+?)(?=\(|$)/);
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  s = out;
  // Library functions: no parameter list (the user's own keep theirs, they tell overloads apart).
  if (/^(std|__gnu_cxx|__gnu_debug)::/.test(s)) s = s.replace(/\(.*\)( const)?$/, '');
  return s.replace(/\s+/g, ' ').trim();
}

/** Bare name of a function for finding its call in a line: "std::vector::at" -> "at", "dfs(int)" -> "dfs". */
function calleeName(func: string | undefined): string | null {
  if (!func) return null;
  const s = shortFunc(func).replace(/\(.*$/, '');
  const m = s.match(/(operator\s*\S+|~?[A-Za-z_]\w*)$/);
  return m ? m[1] : null;
}

/** Index just past the bracket matching the one at `open`. */
function matchBracket(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i + 1;
    } else if (ch === '"' || ch === "'") {
      const q = ch;
      for (i++; i < text.length && text[i] !== q; i++) if (text[i] === '\\') i++;
    }
  }
  return text.length;
}

/** Start of the operand that ends just before `end` (identifiers, member access, calls and subscripts). */
function operandStart(text: string, end: number): number {
  let i = end;
  while (i > 0 && text[i - 1] === ' ') i--;
  for (;;) {
    if (i > 0 && (text[i - 1] === ')' || text[i - 1] === ']')) {
      const close = text[i - 1];
      const open = close === ')' ? '(' : '[';
      let d = 0;
      let j = i - 1;
      for (; j >= 0; j--) {
        if (text[j] === close) d++;
        else if (text[j] === open && --d === 0) break;
      }
      i = Math.max(0, j);
      continue;
    }
    const m = text.slice(0, i).match(/(?:[A-Za-z_]\w*|\d[\w.]*)$/);
    if (m) {
      i -= m[0].length;
      const acc = text.slice(0, i).match(/(\.|->|::)$/);
      if (acc) {
        i -= acc[0].length;
        continue;
      }
    }
    // Unary * & - ! in front.
    while (i > 0 && /[*&!~-]/.test(text[i - 1]) && (i < 2 || /[\s(=,[!]/.test(text[i - 2]))) i--;
    return i;
  }
}

/** End of the operand that starts at `start`. */
function operandEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && text[i] === ' ') i++;
  while (i < text.length && /[*&!~-]/.test(text[i])) i++;
  for (;;) {
    const m = text.slice(i).match(/^(?:[A-Za-z_]\w*|\d[\w.']*)/);
    if (m) i += m[0].length;
    else if (text[i] === '(') i = matchBracket(text, i);
    else return i;
    while (text[i] === '(' || text[i] === '[') i = matchBracket(text, i);
    const acc = text.slice(i).match(/^(\.|->|::)/);
    if (!acc) return i;
    i += acc[0].length;
  }
}

/**
 * Columns (1-based, end exclusive) of the operation on `text` that a frame points at: the call into the next frame
 * when there is one, the expression at the reported column, or a guess from the kind of error (a subscript for
 * out-of-bounds accesses, a division for division by zero, …). null: the whole line.
 */
export function operationRange(text: string, opts: { col?: number; endCol?: number; callee?: string; kind?: string }): [number, number] | null {
  if (opts.col && opts.endCol && opts.endCol > opts.col) return [opts.col, opts.endCol];
  const name = calleeName(opts.callee);
  if (name) {
    if (/^operator\s*\[\]$/.test(name)) {
      const r = firstSubscript(text);
      if (r) return r;
    } else if (/^operator\s*\(\)$/.test(name)) {
      /* the call is somewhere on the line: fall through */
    } else if (/^operator/.test(name)) {
      const op = name.replace(/^operator\s*/, '');
      const i = text.indexOf(op);
      if (i >= 0) return around(text, i, i + op.length);
    } else {
      const re = new RegExp(`(^|[^\\w])(${name.replace(/[$]/g, '\\$&')})\\s*(<[^;()]*?>)?\\s*\\(`);
      const m = text.match(re);
      if (m) {
        const at = m.index! + m[1].length;
        const open = text.indexOf('(', at + m[2].length);
        // obj.method(...) / ns::f(...): include what it's called on.
        const acc = text.slice(0, at).match(/(\.|->|::)$/);
        const from = acc ? operandStart(text, at - acc[0].length) : at;
        return [from + 1, matchBracket(text, open) + 1];
      }
      // A constructor / implicit call: nothing to point at.
    }
  }
  if (opts.col && opts.col <= text.length) {
    const i = opts.col - 1;
    const op = text.slice(i).match(/^(<<=|>>=|<<|>>|\+=|-=|\*=|\/=|%=|&&|\|\||==|!=|<=|>=|->|\+\+|--|[-+*/%<>=&|^!~])/);
    if (op) {
      // Prefix * / & / ! / - : the operand after it.
      const prefix = /^[*&!~-]$/.test(op[0]) && (i === 0 || /[\s(=,[!]/.test(text[i - 1]));
      if (prefix) return [i + 1, operandEnd(text, i + op[0].length) + 1];
      return around(text, i, i + op[0].length);
    }
    if (/[\w(]/.test(text[i])) return [operandStart(text, i) + 1, operandEnd(text, i) + 1];
  }
  const kind = opts.kind ?? '';
  if (/assert/i.test(kind)) {
    const m = text.match(/\bassert\s*\(/);
    if (m) return [m.index! + 1, matchBracket(text, m.index! + m[0].length - 1) + 1];
  }
  if (/buffer-overflow|out of bounds|index|SEGV|SIGSEGV|use-after|null pointer|IndexError|KeyError/i.test(kind)) {
    const r = firstSubscript(text) ?? firstDeref(text);
    if (r) return r;
  }
  if (/division|SIGFPE|ZeroDivision/i.test(kind)) {
    const i = text.search(/[^/*][/%][^/*=]/);
    if (i >= 0) return around(text, i + 1, i + 2);
  }
  return null;
}

/** `a op b` around an operator at [i, j). */
function around(text: string, i: number, j: number): [number, number] {
  return [operandStart(text, i) + 1, operandEnd(text, j) + 1];
}

function firstSubscript(text: string): [number, number] | null {
  const m = text.match(/([A-Za-z_][\w.]*|\))\s*\[/);
  if (!m) return null;
  const open = m.index! + m[0].length - 1;
  let end = matchBracket(text, open);
  while (text[end] === '[') end = matchBracket(text, end);
  return [operandStart(text, open) + 1, end + 1];
}

function firstDeref(text: string): [number, number] | null {
  const m = text.match(/(^|[\s(=,!])\*\s*[A-Za-z_(]|[A-Za-z_]\w*\s*->/);
  if (!m) return null;
  const at = m.index! + (m[1]?.length ?? 0);
  return [at + 1, operandEnd(text, at) + 1];
}

/** One line for the sidebar: "line 5 in get(int)", the callers ("← dfs:8 ← dfs:9 ×3 ← main:18") and the library call. */
export function summarize(t: CrashTrace, mainFile: string): { line: number; file: string; func: string; callers: string; callee?: string } | null {
  const i = reportFrame(t, mainFile);
  if (i < 0) return null;
  const f = t.frames[i];
  const inner = i > 0 ? t.frames[i - 1] : undefined;
  const callers: string[] = [];
  let last = '';
  let count = 0;
  const flush = () => {
    if (last) callers.push(count > 1 ? `${last} ×${count}` : last);
  };
  for (const g of t.frames.slice(i + 1)) {
    if (!g.line || isSystemFile(g.file)) continue;
    const s = `${shortFunc(g.func).replace(/\(.*$/, '')}:${g.line}`;
    if (s === last) count++;
    else {
      flush();
      last = s;
      count = 1;
    }
    if (callers.length >= 4) break;
  }
  flush();
  return {
    line: f.line!,
    file: f.file!,
    func: shortFunc(f.func),
    callers: callers.length ? `← ${callers.join(' ← ')}` : '',
    callee: inner?.func ? shortFunc(inner.func) : undefined,
  };
}

/**
 * gdb's frames (they carry arguments and locals) with what the program's own report says better: the sanitizer's
 * message and kind, and the columns UBSan / Python give.
 */
export function mergeTraces(own: CrashTrace | null, gdb: CrashTrace): CrashTrace {
  if (!own) return gdb;
  const frames = gdb.frames.map((f) => {
    const o = own.frames.find((g) => g.file && g.file === f.file && g.line === f.line && g.col);
    return o ? { ...f, col: o.col, endCol: o.endCol } : f;
  });
  return { via: 'gdb', kind: own.kind, message: own.message, frames };
}
