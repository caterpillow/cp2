// Library Checker (judge.yosupo.jp). The site is a client-rendered app, so the HTML has nothing to scrape. The app
// itself reads a public JSON API (title, time limit, data versions) and static files on Google Cloud Storage
// (info.toml says how many examples there are; then example_00.in / .out, ...): cp2 reads the same.

import type { ProblemRef } from '../../../shared/problemId';
import type { ProblemData, SampleTest } from '../../../shared/protocol';
import { cleanText, parseTimeLimit } from './common';
import { genericSamples } from './generic';

export const YOSUPO_API = 'https://v3.api.judge.yosupo.jp';
export const YOSUPO_DATA = 'https://storage.googleapis.com/v2-prod-library-checker-data-public/v4';

export interface YosupoInfo {
  title: string;
  /** seconds */
  time_limit: number;
  version: string;
  overall_version: string;
  testcases_version: string;
  source_url?: string;
}

/** Number of examples in a problem's info.toml (the `[[tests]]` entry named example.in). */
export function yosupoExampleCount(toml: string): number {
  for (const block of toml.split(/^\s*\[\[tests\]\]\s*$/m).slice(1)) {
    const body = block.split(/^\s*\[/m)[0];
    if (/name\s*=\s*["']example\.in["']/.test(body)) return Number(body.match(/number\s*=\s*(\d+)/)?.[1] ?? 0);
  }
  return 0;
}

export const yosupoInfoUrl = (name: string) => `${YOSUPO_API}/problems/${encodeURIComponent(name)}`;
export const yosupoTomlUrl = (name: string, info: YosupoInfo) => `${YOSUPO_DATA}/files/${name}/${info.overall_version}/${name}/info.toml`;
export const yosupoExampleUrl = (name: string, info: YosupoInfo, i: number, kind: 'in' | 'out') => `${YOSUPO_DATA}/examples/${name}/${info.testcases_version}/${kind}/example_${String(i).padStart(2, '0')}.${kind}`;

const norm = (t: string) => {
  const s = t.replace(/\r\n?/g, '\n');
  return s && !s.endsWith('\n') ? s + '\n' : s;
};

/** Samples, name and time limit through the API. `get` fetches a URL as text (throws on HTTP errors). */
export async function fetchYosupoProblem(ref: ProblemRef, get: (url: string) => Promise<string>): Promise<ProblemData> {
  const name = ref.taskId;
  const info = JSON.parse(await get(yosupoInfoUrl(name))) as YosupoInfo;
  const n = Math.min(yosupoExampleCount(await get(yosupoTomlUrl(name, info))), 20);
  const tests: SampleTest[] = await Promise.all(
    Array.from({ length: n }, async (_, i) => ({ input: norm(await get(yosupoExampleUrl(name, info, i, 'in'))), output: norm(await get(yosupoExampleUrl(name, info, i, 'out'))) })),
  );
  return { ref, name: info.title || name, timeLimitMs: info.time_limit ? Math.round(info.time_limit * 1000) : undefined, tests, scrapedAt: Date.now() };
}

/**
 * What the rendered page shows (content script): enough to know which problem the tab is. Before the app has
 * rendered, the name is just the problem id; the samples come from the API when importing.
 */
export function scrapeYosupoDom(doc: Document, ref: ProblemRef): ProblemData {
  const title = (doc.title || '').trim();
  const name = cleanText(doc.querySelector('#root h2')) || (title && title !== 'Library Checker' ? title : '') || ref.taskId;
  const tl = Array.from(doc.querySelectorAll('#root p'))
    .map((p) => cleanText(p))
    .find((t) => /^time limit/i.test(t));
  return { ref, name, timeLimitMs: tl ? parseTimeLimit(tl) : undefined, tests: genericSamples(doc.querySelector('#root')), scrapedAt: Date.now() };
}

/** True once the app has rendered the problem's title. */
export function yosupoRendered(doc: Document): boolean {
  return !!doc.querySelector('#root h2') || ((doc.title || '').trim() !== '' && doc.title.trim() !== 'Library Checker');
}
