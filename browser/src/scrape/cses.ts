// CSES (cses.fi): the problem set, courses (same task numbers) and contests (tasks A, B, ...).

import { parseContestUrl, parseProblemUrl } from '../../../shared/problemId';
import type { ContestInfo, ContestTask, ProblemData, SampleTest, VerdictStatus } from '../../../shared/protocol';
import { cleanText, parseMemoryLimit, parseTimeLimit, preText } from './common';
import type { VerdictRow } from './verdicts';

// "Input:" / "Output:" above each sample's <pre>; contests may show the statement in Finnish or Swedish.
const IN_LABEL = /^(input|syöte|indata|inndata)\s*\d*\s*:?$/i;
const OUT_LABEL = /^(output|tuloste|utdata)\s*\d*\s*:?$/i;
const INTERACTIVE = /this is an interactive problem|interaktiivinen tehtävä|interaktiv uppgift/i;

export function scrapeCsesProblem(doc: Document, url: string): ProblemData | null {
  const ref = parseProblemUrl(url);
  if (!ref || ref.site !== 'cses') return null;
  const name = cleanText(doc.querySelector('.title-block h1')) || (doc.title || '').replace(/^CSES\s*-\s*/, '');
  let tl = '';
  let ml = '';
  doc.querySelectorAll('.task-constraints li').forEach((li) => {
    const t = cleanText(li);
    if (/^time limit/i.test(t)) tl = t.replace(/^time limit:?/i, '');
    else if (/^memory limit/i.test(t)) ml = t.replace(/^memory limit:?/i, '');
  });
  const md = doc.querySelector('.content .md') ?? doc.querySelector('.md');
  const ins: string[] = [];
  const outs: string[] = [];
  let want: 'in' | 'out' | null = null;
  for (const el of Array.from(md?.querySelectorAll('p, pre') ?? [])) {
    if (el.tagName === 'PRE') {
      if (want) (want === 'in' ? ins : outs).push(preText(el));
      want = null;
      continue;
    }
    const t = cleanText(el);
    want = IN_LABEL.test(t) ? 'in' : OUT_LABEL.test(t) ? 'out' : null;
  }
  const tests: SampleTest[] = ins.map((input, i) => ({ input, output: outs[i] ?? '' }));
  const interactive = !!md?.querySelector('h1#interaction') || INTERACTIVE.test(md?.textContent ?? '');
  return { ref, name, timeLimitMs: parseTimeLimit(tl), memoryLimitMb: parseMemoryLimit(ml), interactive, tests: interactive ? [] : tests, scrapedAt: Date.now() };
}

/** A contest's task list (/<contest>/list/). Logged-out visitors of some contests see only "Please login". */
export function scrapeCsesContest(doc: Document, url: string): ContestInfo | null {
  const ref = parseContestUrl(url);
  if (!ref || ref.site !== 'cses') return null;
  const tasks: ContestTask[] = [];
  doc.querySelectorAll('ul.task-list.contest li.task, ul.task-list li.task').forEach((li) => {
    const a = li.querySelector(`a[href*="/${ref.contestId}/task/"]`);
    if (!a) return;
    const id = (a.getAttribute('href') ?? '').split('/task/')[1]?.split(/[/?#]/)[0];
    if (!id || tasks.some((t) => t.taskId === id)) return;
    const index = cleanText(li.querySelector('b')) || id;
    tasks.push({ index, taskId: id, name: cleanText(a) || undefined, url: `https://cses.fi/${ref.contestId}/task/${id}` });
  });
  const scripts = Array.from(doc.querySelectorAll('script'))
    .map((s) => s.textContent ?? '')
    .join('\n');
  const time = (v: string) => {
    const n = Number(scripts.match(new RegExp(`var\\s+${v}\\s*=\\s*(\\d+)`))?.[1] ?? 0);
    return n > 0 ? n * 1000 : undefined;
  };
  const name = cleanText(doc.querySelector('.title-block h3 a')) || (doc.title || '').replace(/^CSES\s*-\s*/, '').replace(/\s*-\s*Tasks\s*$/, '');
  return { ref, name: name || `CSES ${ref.contestId}`, tasks: tasks.length ? tasks : null, startTime: time('contest_start'), endTime: time('contest_end'), seenAt: Date.now() };
}

const CSES_RESULT: [RegExp, VerdictStatus, string][] = [
  [/^accepted/i, 'accepted', 'AC'],
  [/wrong answer/i, 'rejected', 'WA'],
  [/time limit/i, 'rejected', 'TL'],
  [/memory limit/i, 'rejected', 'ML'],
  [/output limit/i, 'rejected', 'OL'],
  [/runtime error/i, 'rejected', 'RE'],
  [/compil/i, 'rejected', 'CE'],
];

/**
 * A submission's result page (/<course>/result/<id>/). Written from what CLI tools read (`#status`: PENDING / TESTING /
 * READY / COMPILE ERROR, and a "Result:" row in the summary table), not from a logged-in page; it falls back on any
 * table row labelled Status / Result.
 */
export function parseCsesResult(doc: Document, url: string): VerdictRow[] {
  const id = url.match(/\/result\/(\d+)/)?.[1];
  if (!id) return [];
  const rows = Array.from(doc.querySelectorAll('tr'));
  const cell = (label: RegExp): Element | null => {
    for (const r of rows) {
      const c = Array.from(r.querySelectorAll('td, th'));
      if (c.length >= 2 && label.test(cleanText(c[0]))) return c[1];
    }
    return null;
  };
  const taskA = cell(/^task:?$/i)?.querySelector('a[href*="/task/"]') ?? doc.querySelector('.title-block a[href*="/task/"], .content a[href*="/task/"]');
  const tm = (taskA?.getAttribute('href') ?? '').match(/\/([^/]+)\/task\/([A-Za-z0-9]+)/);
  const status = (cleanText(doc.querySelector('#status')) || cleanText(cell(/^status:?$/i))).toUpperCase();
  const result = cleanText(cell(/^result:?$/i));
  let row: [VerdictStatus, string] | null = null;
  if (/compil/i.test(status)) row = ['rejected', 'CE'];
  else if (/READY|DONE/.test(status) || (!status && result)) {
    const hit = CSES_RESULT.find(([re]) => re.test(result));
    row = hit ? [hit[1], hit[2]] : ['rejected', ''];
  }
  const text = row ? (row[1] === 'CE' && !result ? 'Compile error' : result || status) : status ? `${status[0]}${status.slice(1).toLowerCase()}` : 'Pending';
  return [
    {
      submissionId: id,
      contestId: tm ? tm[1] : null,
      taskId: tm ? (/^\d+$/.test(tm[2]) ? tm[2] : tm[2].toUpperCase()) : null,
      text: text.replace(/\b([A-Z])([A-Z]+)\b/g, (_, a: string, b: string) => a + b.toLowerCase()),
      status: row ? row[0] : 'judging',
      short: row ? row[1] : '',
      final: !!row,
      url: url.split('#')[0],
    },
  ];
}
