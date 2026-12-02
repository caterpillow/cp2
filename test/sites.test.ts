import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { genericSamples } from '../browser/src/scrape/generic';
import { analyzePage } from '../browser/src/scrape/page';
import { parseDmojSubmissions } from '../browser/src/scrape/verdicts';
import { popupMenu } from '../browser/src/popupMenu';
import type { PopupInfo } from '../browser/src/popupTypes';
import { canSubmit, mySubmissionsUrl, parseContestUrl, parseProblemUrl, pdfName, pdfUrlOf, problemKey, shortProblemId, submitPageUrl } from '../shared/problemId';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseHTML } = require('linkedom');

const fx = (n: string) => fs.readFileSync(path.join(process.env.CP2_ROOT ?? process.cwd(), 'test/fixtures', n), 'utf8');
const doc = (html: string): Document => parseHTML(html).document;

describe('more judges', () => {
  it('parses urls of the new sites', () => {
    assert.equal(parseProblemUrl('https://dmoj.ca/problem/ccc22s1')?.taskId, 'ccc22s1');
    assert.equal(problemKey(parseProblemUrl('https://qoj.ac/contest/1/problem/5')!), problemKey(parseProblemUrl('https://qoj.ac/problem/5')!));
    assert.equal(parseProblemUrl('https://oj.uz/problem/view/JOI22_jail')?.taskId, 'JOI22_jail');
    assert.equal(parseProblemUrl('https://orac2.info/problem/1/')?.url, 'https://orac2.info/problem/1/');
    assert.equal(parseContestUrl('https://dmoj.ca/contest/ccc22s')?.contestId, 'ccc22s');
    assert.equal(shortProblemId(parseProblemUrl('https://dmoj.ca/problem/ccc22s1')!), 'DMOJ ccc22s1');
  });

  it('recognises PDF tabs, including viewer extensions', () => {
    const acro = 'chrome-extension://efaidnbmnnnibpcajpcglclefindmkaj';
    assert.equal(pdfUrlOf('https://orac2.info/problem/1/statement.pdf'), 'https://orac2.info/problem/1/statement.pdf');
    assert.equal(pdfUrlOf(`${acro}/https://static.oj.uz/p/statement_en.pdf`), 'https://static.oj.uz/p/statement_en.pdf');
    assert.equal(pdfUrlOf(`${acro}/https:/example.com/a.pdf`), 'https://example.com/a.pdf');
    assert.equal(pdfUrlOf(`${acro}/file:///C:/Users/me/Downloads/camp%20day1.pdf`), 'file:///C:/Users/me/Downloads/camp%20day1.pdf');
    assert.equal(pdfUrlOf(`${acro}/viewer.html?pdfurl=https%3A%2F%2Fexample.com%2Fq.pdf`), 'https://example.com/q.pdf');
    assert.equal(pdfUrlOf(`${acro}/https%3A%2F%2Fexample.com%2Fq.pdf`), 'https://example.com/q.pdf');
    assert.equal(pdfUrlOf('file:///home/me/statement.pdf'), 'file:///home/me/statement.pdf');
    assert.equal(pdfUrlOf('https://qoj.ac/download.php?type=statement&id=7'), 'https://qoj.ac/download.php?type=statement&id=7');
    assert.equal(pdfUrlOf(`${acro}/options.html`), null);
    assert.equal(pdfUrlOf('https://codeforces.com/contest/1/problem/A'), null);
    assert.equal(pdfName('file:///C:/Users/me/Downloads/camp%20day1.pdf'), 'camp day1.pdf');
  });

  it('DMOJ problem: limits and "Output for Sample Input" samples', () => {
    const p = analyzePage(doc(fx('dmoj_problem_synthetic.html')), 'https://dmoj.ca/problem/ccc22s1').problem!;
    assert.equal(p.name, "CCC '22 S1 - Good Fours and Good Fives");
    assert.equal(p.timeLimitMs, 2000);
    assert.equal(p.memoryLimitMb, 1024);
    assert.deepEqual(p.tests, [
      { input: '14\n', output: '1\n' },
      { input: '40\n', output: '3\n' },
    ]);
  });

  it('oj.uz and ORAC: PDF statement, limits, file io', () => {
    const o = analyzePage(doc(fx('ojuz_problem.html')), 'https://oj.uz/problem/view/JOI22_jail').problem!;
    assert.equal(o.name, 'Jail');
    assert.equal(o.timeLimitMs, 5000);
    assert.equal(o.memoryLimitMb, 1024);
    assert.match(o.pdfUrl ?? '', /^https:\/\/static\.oj\.uz\/.*statement_en\.pdf$/);
    const r = analyzePage(doc(fx('orac2_problem.html')), 'https://orac2.info/problem/1/').problem!;
    assert.equal(r.name, 'The Terrifying Canary-Bird');
    assert.equal(r.timeLimitMs, 1000);
    assert.equal(r.pdfUrl, 'https://orac2.info/problem/1/statement.pdf');
    assert.deepEqual(r.ioFiles, { input: 'birdin.txt', output: 'birdout.txt' });
  });

  it('ORAC problem-of-the-week style URLs are recognised by the page content', () => {
    const html = fx('orac2_problem.html');
    const a = analyzePage(doc(html), 'https://orac2.info/hub/potw/2025/week-6/duels/');
    assert.equal(a.kind, 'problem');
    assert.equal(a.problem?.name, 'The Terrifying Canary-Bird');
    assert.equal(a.problem?.ref.taskId, '1', 'identity from the statement link');
    assert.equal(a.problem?.ref.url, 'https://orac2.info/hub/potw/2025/week-6/duels/');
    const own = analyzePage(doc(html.replace('/problem/1/statement.pdf', '/potw/2025/6/statement.pdf')), 'https://orac2.info/potw/2025/6/');
    assert.equal(own.problem?.ref.taskId, 'potw/2025/6', 'identity from the page path');
    assert.equal(own.problem?.pdfUrl, 'https://orac2.info/potw/2025/6/statement.pdf');
    const plain = analyzePage(doc('<html><body><h1>Hall of Fame</h1><p>nothing here</p></body></html>'), 'https://orac2.info/hub/personal/');
    assert.equal(plain.kind, 'other');
    assert.equal(analyzePage(doc(html), 'https://orac2.info/problem/1/submissions').kind, 'submissions');
  });

  it('QOJ: limits and PDF statements', () => {
    const q = analyzePage(doc(fx('qoj_problem_1.html')), 'https://qoj.ac/problem/1').problem!;
    assert.equal(q.timeLimitMs, 1000);
    assert.equal(q.memoryLimitMb, 2048);
    const q7 = analyzePage(doc(fx('qoj_problem_7.html')), 'https://qoj.ac/problem/7').problem!;
    assert.equal(q7.pdfUrl, 'https://qoj.ac/download.php?type=statement&id=7');
  });

  it('generic samples: CSES style, numbered, tables, CJK', () => {
    const cses = genericSamples(doc('<div><h1>Example</h1><p>Input:</p><pre>3\n1 2 3</pre><p>Output:</p><pre>6</pre></div>').querySelector('div'));
    assert.deepEqual(cses, [{ input: '3\n1 2 3\n', output: '6\n' }]);
    const prose = genericSamples(doc('<div><h2>Input</h2><p>The first line of input contains an integer n, the number of things that will follow in the input below.</p><pre>not a sample</pre></div>').querySelector('div'));
    assert.deepEqual(prose, []);
    const numbered = genericSamples(doc('<div><h3>Sample Input 2</h3><pre>b</pre><h3>Sample Output 2</h3><pre>B</pre><h3>Sample Input 1</h3><pre>a</pre><h3>Sample Output 1</h3><pre>A</pre></div>').querySelector('div'));
    assert.deepEqual(numbered, [{ input: 'b\n', output: 'B\n' }, { input: 'a\n', output: 'A\n' }]);
    const kattis = genericSamples(doc('<div><table class="sample"><tr><th>Sample Input 1</th><th>Sample Output 1</th></tr><tr><td><pre>1 2</pre></td><td><pre>3</pre></td></tr></table></div>').querySelector('div'));
    assert.deepEqual(kattis, [{ input: '1 2\n', output: '3\n' }]);
    const cjk = genericSamples(doc('<div><h3>样例输入 1</h3><pre>5</pre><h3>样例输出 1</h3><pre>25</pre></div>').querySelector('div'));
    assert.deepEqual(cjk, [{ input: '5\n', output: '25\n' }]);
  });

  it('DMOJ verdict rows', () => {
    const rows = parseDmojSubmissions(doc(`<div class="submission-row" id="555"><div class="sub-result WA"><div class="score">30 / 100</div><div class="state"><span title="Wrong Answer" class="status">WA</span> | <span class="language">C++20</span></div></div><div class="sub-main"><div class="sub-info"><div class="name"><a href="/problem/ccc22s1">X</a></div></div></div></div>
      <div class="submission-row" id="556"><div class="sub-result G"><div class="score"><i class="fa fa-spinner"></i></div><div class="state"><span title="Grading" class="status">G</span></div></div></div>`));
    assert.equal(rows[0].submissionId, '555');
    assert.equal(rows[0].taskId, 'ccc22s1');
    assert.equal(rows[0].status, 'partial');
    assert.equal(rows[0].final, true);
    assert.equal(rows[0].text, 'Wrong Answer (30/100)');
    assert.equal(rows[1].status, 'judging');
  });
});

describe('CSES and Library Checker urls', () => {
  it('CSES: problem set, courses and contests', () => {
    const ps = parseProblemUrl('https://cses.fi/problemset/task/1068/')!;
    assert.deepEqual([ps.site, ps.contestId, ps.taskId, ps.url], ['cses', 'problemset', '1068', 'https://cses.fi/problemset/task/1068']);
    assert.equal(shortProblemId(ps), 'CSES 1068');
    // task numbers are global: a course's copy of a task is the same problem
    const course = parseProblemUrl('https://cses.fi/alon/task/1068')!;
    assert.equal(problemKey(course), problemKey(ps));
    assert.equal(problemKey(ps), 'cses::1068');
    // contest letters are not
    const a = parseProblemUrl('https://cses.fi/637/task/a')!;
    assert.deepEqual([a.contestId, a.taskId, a.index], ['637', 'A', 'A']);
    assert.notEqual(problemKey(a), problemKey(parseProblemUrl('https://cses.fi/102/task/A')!));
    assert.equal(shortProblemId(a), 'CSES 637 A');
    assert.equal(parseContestUrl('https://cses.fi/637/list/')?.contestId, '637');
    assert.equal(parseContestUrl('https://cses.fi/637/scores/')?.url, 'https://cses.fi/637/list/');
    assert.equal(parseContestUrl('https://cses.fi/problemset/list/'), null);
    assert.equal(parseContestUrl('https://cses.fi/alon/list/'), null);
    assert.equal(parseProblemUrl('https://cses.fi/problemset/stats/1068/'), null);
    assert.ok(canSubmit('cses'));
    assert.equal(submitPageUrl(ps), 'https://cses.fi/problemset/submit/1068/');
    assert.equal(submitPageUrl(a), 'https://cses.fi/637/submit/A/');
    assert.equal(mySubmissionsUrl(course), 'https://cses.fi/alon/task/1068/');
  });

  it('Library Checker', () => {
    const r = parseProblemUrl('https://judge.yosupo.jp/problem/point_add_range_sum')!;
    assert.deepEqual([r.site, r.contestId, r.taskId], ['yosupo', '', 'point_add_range_sum']);
    assert.equal(problemKey(r), 'yosupo::point_add_range_sum');
    assert.equal(shortProblemId(r), 'LC point_add_range_sum');
    assert.equal(canSubmit('yosupo'), false);
    assert.equal(parseProblemUrl('https://judge.yosupo.jp/submissions/?problem=aplusb'), null);
    assert.equal(parseProblemUrl('https://judge.yosupo.jp/problem/'), null);
  });
});

describe('toolbar popup menu', () => {
  const base = (over: Partial<PopupInfo> = {}): PopupInfo => ({
    connected: true,
    bridgeVersion: 2,
    browser: 'Brave',
    tab: { kind: 'problem', problem: { name: 'A. Primary Task', id: '2000 A', anonymous: false, samples: 1, interactive: false } },
    contest: { name: 'Codeforces Round 966 (Div. 3)', id: 'CF 2000', fromTab: true },
    current: { name: 'A. Primary Task', id: '2000 A', thisTab: false },
    ...over,
  });
  const why = (items: ReturnType<typeof popupMenu>) => Object.fromEntries(items.map((i) => [i.action, i.why ?? null]));

  it('everything applies on a problem page with a linked file open', () => {
    const items = popupMenu(base(), { ok: true, status: { file: 'a.cpp', problem: '2000 A', canSubmit: true } });
    assert.deepEqual(why(items), { import: null, writeContest: null, submit: null, setProblem: null });
    assert.equal(items[0].label, 'Import samples into a.cpp');
    assert.equal(items[2].label, 'Submit a.cpp to 2000 A');
  });

  it('says why an item is off', () => {
    const off = why(popupMenu(base({ connected: false, bridgeVersion: 0 }), null));
    assert.equal(off.import, 'VS Code is not connected');
    assert.equal(off.submit, 'VS Code is not connected');
    assert.equal(off.setProblem, null, 'works offline: VS Code hears about it on connect');
    const contestPage = why(popupMenu(base({ tab: { kind: 'contest', contest: { name: 'x', id: 'CF 1', tasks: 3 } } }), { ok: true, status: { file: null, problem: null, canSubmit: false, submitNote: 'open a source file in VS Code first' } }));
    assert.match(contestPage.import!, /contest page/);
    assert.equal(contestPage.writeContest, null);
    assert.match(contestPage.submit!, /open a source file/);
    const pdf = why(popupMenu(base({ tab: { kind: 'pdf', problem: { name: 'a.pdf', id: '', anonymous: true, samples: 0, interactive: false } }, contest: null }), { ok: true, status: { file: 'x.cpp', problem: null, canSubmit: false, submitNote: "x.cpp isn't linked" } }));
    assert.equal(pdf.import, null);
    assert.match(pdf.writeContest!, /no contest/);
    assert.match(pdf.submit!, /isn't linked/);
    const old = why(popupMenu(base({ bridgeVersion: 1 }), { ok: false, message: 'update cp2-bridge' }));
    assert.equal(old.import, null, 'old bridges still relay imports');
    assert.match(old.writeContest!, /newer cp2-bridge/);
    assert.equal(why(popupMenu(base({ current: { name: 'A', id: '2000 A', thisTab: true } }), null)).setProblem?.startsWith('it already is'), true);
  });
});
