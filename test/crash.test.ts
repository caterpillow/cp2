// Reading where a program crashed: sanitizer, assert, Python and gdb output (captured from real runs), and finding the
// operation on a line that a frame points at.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { mergeTraces, operationRange, parseGdbOutput, parseNativeCrash, parsePythonCrash, reportFrame, shortFunc, summarize, uncaughtException } from '../extension/src/core/crash';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp2-crash-'));
const A = path.join(dir, 'a.cpp');
fs.writeFileSync(A, '// a\n');

const ASAN = `AddressSanitizer:DEADLYSIGNAL
=================================================================
==381736==ERROR: AddressSanitizer: SEGV on unknown address 0x503000061ac0 (pc 0x558efbd575ab bp 0x7ffcaa54c0f0 sp 0x7ffcaa54c0e0 T0)
==381736==The signal is caused by a READ memory access.
    #0 0x558efbd575ab in get(int) ${A}:5
    #1 0x558efbd575ef in dfs(int) ${A}:8
    #2 0x558efbd5761c in dfs(int) ${A}:9
    #3 0x558efbd5761c in dfs(int) ${A}:9
    #4 0x558efbd57c46 in main ${A}:18
    #5 0x7f4994b261c9 in __libc_start_call_main ../sysdeps/nptl/libc_start_call_main.h:58
    #6 0x7f4994b2628a in __libc_start_main_impl ../csu/libc-start.c:360
    #7 0x558efbd57464 in _start (${dir}/a+0x7464) (BuildId: e8dea5b72b6aa89c7e2eabe442fce05cff33d7b9)

AddressSanitizer can not provide additional info.
SUMMARY: AddressSanitizer: SEGV ${A}:5 in get(int)
==381736==ABORTING
`;

const ASAN_LIB = `==9==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x502000000020 at pc 0x55 bp 0x7f sp 0x7f
READ of size 4 at 0x502000000020 thread T0
    #0 0x5555 in std::vector<int, std::allocator<int> >::operator[](unsigned long) /usr/include/c++/13/bits/stl_vector.h:1125
    #1 0x5556 in solve(std::vector<int, std::allocator<int> >&) ${A}:12
    #2 0x5557 in main ${A}:20

0x502000000020 is located 0 bytes after 16-byte region [0x502000000010,0x502000000020)
allocated by thread T0 here:
    #0 0x7f in operator new(unsigned long) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:86
    #1 0x5558 in main ${A}:17
`;

const UBSAN = `a.cpp:14:19: runtime error: signed integer overflow: 2147483647 + 1 cannot be represented in type 'int'
    #0 0x563834fec845 in main ${A}:14
    #1 0x7fa32585d1c9 in __libc_start_call_main ../sysdeps/nptl/libc_start_call_main.h:58
`;

const GDB = `Program received signal SIGABRT, Aborted.
__pthread_kill_implementation (no_tid=0, signo=6, threadid=<optimized out>) at ./nptl/pthread_kill.c:44
terminate called after throwing an instance of 'std::out_of_range'
  what():  vector::_M_range_check: __n (which is 7) >= this->size() (which is 3)
#0  __pthread_kill_implementation (no_tid=0, signo=6, threadid=<optimized out>) at ./nptl/pthread_kill.c:44
        tid = <optimized out>
#5  0x00007ffff7706ff5 in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
No symbol table info available.
#7  0x00007ffff7706a55 in std::terminate() () from /lib/x86_64-linux-gnu/libstdc++.so.6
#10 0x000055555555de14 in std::vector<int, std::allocator<int> >::_M_range_check (this=0x7ffff4e000c0, __n=7) at /usr/include/c++/13/bits/stl_vector.h:1158
No locals.
#11 0x000055555555da69 in std::vector<int, std::allocator<int> >::at (this=0x7ffff4e000c0, __n=7) at /usr/include/c++/13/bits/stl_vector.h:1180
No locals.
#12 0x000055555555bacf in dfs (u=3, seen={a = 1, b = 2}) at ${A}:17
        w = std::vector of length 3, capacity 3 = {0, 0, 0}
        x = 2147483647
#13 0x000055555555bbcf in main () at ${A}:30
        n = 4
`;

describe('crash reports', () => {
  it('reads AddressSanitizer stack traces and reports the first frame in the solution', () => {
    const t = parseNativeCrash(ASAN, dir)!;
    assert.equal(t.via, 'asan');
    assert.equal(t.kind, 'SEGV');
    assert.match(t.message, /SEGV on unknown address[\s\S]*READ memory access/);
    assert.equal(t.frames.length, 8);
    assert.deepEqual(t.frames[0], { func: 'get(int)', file: A, line: 5, col: undefined });
    assert.equal(t.frames[6].file, '../csu/libc-start.c', "libc's own relative paths stay relative (not in the folder)");
    assert.deepEqual(summarize(t, A), { line: 5, file: A, func: 'get(int)', callers: '← dfs:8 ← dfs:9 ×2 ← main:18', callee: undefined });
  });

  it('skips library frames (template names have spaces) and the allocation stack', () => {
    const t = parseNativeCrash(ASAN_LIB, dir)!;
    assert.equal(t.kind, 'heap-buffer-overflow');
    assert.match(t.message, /READ of size 4/);
    assert.equal(t.frames.length, 3, 'the "allocated by" block is a different stack');
    assert.equal(t.frames[0].file, '/usr/include/c++/13/bits/stl_vector.h');
    assert.equal(reportFrame(t, A), 1);
    const s = summarize(t, A)!;
    assert.equal(s.func, 'solve(std::vector&)');
    assert.equal(s.callee, 'std::vector::operator[]');
  });

  it('reads UBSan (the column comes from its first line) and failed asserts', () => {
    const t = parseNativeCrash(UBSAN, dir)!;
    assert.equal(t.via, 'ubsan');
    assert.equal(t.kind, 'signed integer overflow');
    assert.deepEqual([t.frames[0].file, t.frames[0].line, t.frames[0].col], [A, 14, 19]);
    const a = parseNativeCrash("a: a.cpp:16: int main(): Assertion `n == 4' failed.\n", dir)!;
    assert.equal(a.via, 'assert');
    assert.equal(a.message, "Assertion `n == 4' failed");
    assert.deepEqual([a.frames[0].file, a.frames[0].line, a.frames[0].func], [A, 16, 'main()']);
    assert.equal(parseNativeCrash('exit code 1\n', dir), null);
    assert.equal(uncaughtException("terminate called after throwing an instance of 'std::out_of_range'\n  what():  bad\n"), 'uncaught std::out_of_range: bad');
  });

  it('reads gdb backtraces with arguments and locals', () => {
    const t = parseGdbOutput(GDB, dir)!;
    assert.equal(t.kind, 'SIGABRT');
    assert.match(t.message, /uncaught std::out_of_range: vector::_M_range_check/);
    const i = reportFrame(t, A);
    const f = t.frames[i];
    assert.equal(f.func, 'dfs');
    assert.deepEqual(f.args, [
      { name: 'u', value: '3' },
      { name: 'seen', value: '{a = 1, b = 2}' },
    ]);
    assert.deepEqual(f.locals, [
      { name: 'w', value: 'std::vector of length 3, capacity 3 = {0, 0, 0}' },
      { name: 'x', value: '2147483647' },
    ]);
    assert.equal(t.frames[i - 1].func, 'std::vector<int, std::allocator<int> >::at');
    assert.deepEqual(summarize(t, A), { line: 17, file: A, func: 'dfs', callers: '← main:30', callee: 'std::vector::at' });
    assert.equal(parseGdbOutput('[Inferior 1 (process 5) exited normally]\n', dir), null);
  });

  it('keeps the sanitizer message and columns when gdb adds values', () => {
    const own = parseNativeCrash(UBSAN, dir)!;
    const gdb = parseGdbOutput(`Program received signal SIGABRT, Aborted.\n#3  0x1 in main () at ${A}:14\n        n = 1\n`, dir)!;
    const m = mergeTraces(own, gdb);
    assert.equal(m.via, 'gdb');
    assert.equal(m.kind, 'signed integer overflow');
    assert.equal(m.frames[0].col, 19);
    assert.deepEqual(m.frames[0].locals, [{ name: 'n', value: '1' }]);
  });

  it('reads Python tracebacks, with the ^^^ markers as columns', () => {
    const py = path.join(dir, 'p.py');
    fs.writeFileSync(py, 'def f(a, i):\n    return a[i] * 2\n\ndef g():\n    return f([1], 5) + 1\n\nprint(g())\n');
    const err = `Traceback (most recent call last):
  File "${py}", line 7, in <module>
    print(g())
          ^^^
  File "${py}", line 5, in g
    return f([1], 5) + 1
           ^^^^^^^^^
  File "${py}", line 2, in f
    return a[i] * 2
           ~^^^
IndexError: list index out of range
`;
    const t = parsePythonCrash(err, dir)!;
    assert.equal(t.kind, 'IndexError');
    assert.equal(t.message, 'IndexError: list index out of range');
    assert.deepEqual(t.frames.map((f) => [f.func, f.line, f.col, f.endCol]), [
      ['f', 2, 12, 16],
      ['g', 5, 12, 21],
      ['<module>', 7, 7, 10],
    ]);
    assert.equal(summarize(t, py)?.callers, '← g:5 ← <module>:7');
  });
});

describe('operation on a line', () => {
  const op = (text: string, o: Parameters<typeof operationRange>[1]) => {
    const r = operationRange(text, o);
    return r ? text.slice(r[0] - 1, r[1] - 1) : null;
  };
  it('the call into the next frame', () => {
    assert.equal(op('    if (u == 0) return get(100000);', { callee: 'get(int)' }), 'get(100000)');
    assert.equal(op('    return dfs(u - 1) + 1;', { callee: 'dfs(int)' }), 'dfs(u - 1)');
    assert.equal(op('  cout << w.at(7);', { callee: 'std::vector<int, std::allocator<int> >::at' }), 'w.at(7)');
    assert.equal(op('  ans += g[u][v] * 2;', { callee: 'std::vector<int>::operator[](unsigned long)' }), 'g[u][v]');
    assert.equal(op('  x = std::max(a, b);', { callee: 'std::max<int>(int const&, int const&)' }), 'std::max(a, b)');
  });
  it('what the column points at, or a guess from the kind of error', () => {
    assert.equal(op('    if (n == 1) x += n;', { col: 19 }), 'x += n');
    assert.equal(op('    if (n == 2) { int *p = nullptr; *p = 3; }', { col: 37 }), '*p');
    assert.equal(op('    return v[i] + 1;', { kind: 'SEGV' }), 'v[i]');
    assert.equal(op('  int q = a / b;', { kind: 'SIGFPE' }), 'a / b');
    assert.equal(op('  assert(n == 4);', { kind: 'assertion failed' }), 'assert(n == 4)');
    assert.equal(op('  foo();', {}), null);
  });
  it('shortens function names', () => {
    assert.equal(shortFunc('std::vector<int, std::allocator<int> >::operator[](unsigned long)'), 'std::vector::operator[]');
    assert.equal(shortFunc('std::__cxx11::basic_string<char>::substr(unsigned long, unsigned long) const'), 'std::basic_string::substr');
    assert.equal(shortFunc('operator<<(std::ostream&, P const&)'), 'operator<<(std::ostream&, P const&)');
    assert.equal(shortFunc('dfs(int, int)'), 'dfs(int, int)');
  });
});

describe('crash view debug adapter', () => {
  it('stops on the reported frame, and Step Into / Step Out / Step Over move between frames', async () => {
    const { TraceAdapter } = await import('../extension/src/host/crashView');
    const src = path.join(dir, 'v.cpp');
    fs.writeFileSync(src, 'int get(int i) {\n  return v[i];\n}\nint main() {\n  return get(9);\n}\n');
    const trace = {
      via: 'gdb' as const,
      kind: 'SIGSEGV',
      message: 'SIGSEGV (Segmentation fault)',
      frames: [
        { func: 'std::vector<int>::operator[]', file: '/usr/include/c++/13/bits/stl_vector.h', line: 1125 },
        { func: 'get', args: [{ name: 'i', value: '9' }], file: src, line: 2, locals: [{ name: 'k', value: '4' }] },
        { func: 'main', file: src, line: 5 },
        { func: '__libc_start_main' },
      ],
    };
    const focused: number[] = [];
    const ad = new TraceAdapter({ trace, mainFile: src, caseLabel: 'Sample 1' }, (i: number) => focused.push(i));
    const out: any[] = [];
    ad.onDidSendMessage((m: any) => out.push(m));
    let seq = 0;
    const req = (command: string, args: object = {}) => {
      out.length = 0;
      ad.handleMessage({ seq: ++seq, type: 'request', command, arguments: args } as any);
      return out.slice();
    };
    const res = (ms: any[]) => ms.find((m) => m.type === 'response');
    const ev = (ms: any[], e: string) => ms.find((m) => m.type === 'event' && m.event === e);
    assert.ok(res(req('initialize')).body.supportsExceptionInfoRequest);
    req('launch');
    const started = req('configurationDone');
    assert.equal(ev(started, 'stopped').body.reason, 'exception');
    assert.deepEqual(focused, [1], 'the frame in the solution, not the library frame inside it');
    // What VS Code focuses: the first frame with a source that isn't de-emphasised.
    const top = () => res(req('stackTrace', { threadId: 1 })).body.stackFrames.find((f: any) => f.source?.path && f.presentationHint !== 'subtle' && f.source.presentationHint !== 'deemphasize');
    let t = top();
    assert.deepEqual([t.id, t.name, t.line, t.column], [2, 'get(i=9)', 2, 10]);
    assert.equal(res(req('exceptionInfo', { threadId: 1 })).body.exceptionId, 'SIGSEGV');
    assert.equal(res(req('evaluate', { expression: 'k', frameId: 2, context: 'hover' })).body.result, '4');
    const scopes = res(req('scopes', { frameId: 2 })).body.scopes.map((s: any) => s.name);
    assert.deepEqual(scopes, ['Crash', 'Arguments', 'Locals']);

    assert.equal(ev(req('stepOut', { threadId: 1 }), 'stopped').body.reason, 'goto', "not 'step': VS Code would keep the frames above in focus");
    t = top();
    assert.deepEqual([t.id, t.line, t.column], [3, 5, 10], 'main, at the call to get');
    req('stepOut', { threadId: 1 });
    assert.equal(top().id, 3, "nothing with a source further out: stays");
    req('stepIn', { threadId: 1 });
    req('stepIn', { threadId: 1 });
    assert.equal(top().id, 1, 'Step Into goes into the library frame too');
    req('next', { threadId: 1 });
    assert.equal(top().id, 2, 'Step Over: the next frame out in your own code');
    req('stepOut', { threadId: 1 });
    req('restart');
    assert.equal(top().id, 2, 'restart: back to the crash');
    assert.ok(ev(req('continue', { threadId: 1 }), 'terminated'));
  });
});
