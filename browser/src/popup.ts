// Toolbar popup: what cp2 sees on this tab and in VS Code, and a menu of actions. The service worker does the work
// (it keeps going, and badges the result, when the popup closes).

import { popupMenu } from './popupMenu';
import type { PopupAction, PopupInfo, PopupReply, PopupRequest, PopupStatusReply } from './popupTypes';

const $ = (id: string) => document.getElementById(id)!;

function el(tag: string, cls: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function ask<T>(m: PopupRequest): Promise<T> {
  return chrome.runtime.sendMessage(m) as Promise<T>;
}

let tabId = -1;
let info: PopupInfo | null = null;
let status: PopupStatusReply | null = null;
let busy: PopupAction | null = null;

function renderTab(i: PopupInfo): void {
  const box = $('tab');
  box.replaceChildren();
  const t = i.tab;
  const line = (cls: string, text: string) => box.appendChild(el('div', cls, text));
  if ((t.kind === 'problem' || t.kind === 'pdf') && t.problem) {
    const p = t.problem;
    const name = box.appendChild(el('div', 'name', p.name));
    if (p.id) name.appendChild(el('span', 'chip', p.id));
    if (t.kind === 'pdf') line('detail', 'PDF: samples are read from it when importing (not linked to a problem)');
    else if (p.anonymous) line('detail', 'not a judge problem: samples only, the file is not linked');
    else line('detail', p.interactive ? 'interactive' : p.samples ? `${p.samples} sample${p.samples === 1 ? '' : 's'}` : 'samples are read when importing');
  } else if (t.kind === 'contest' && t.contest) {
    box.appendChild(el('div', 'name', t.contest.name)).appendChild(el('span', 'chip', t.contest.id));
    line('detail', t.contest.tasks === null ? 'contest: task list not visible yet' : `contest with ${t.contest.tasks} task${t.contest.tasks === 1 ? '' : 's'}`);
  } else if (t.kind === 'submissions') line('', 'your submissions (cp2 reads verdicts here)');
  else if (t.kind === 'restricted') line('detail', "a browser page cp2 can't read");
  else {
    line('', 'not a problem page cp2 knows');
    line('detail', 'Import still looks for samples on it');
  }
  if (i.current && !i.current.thisTab) line('detail', `current problem: ${i.current.id ? `${i.current.id} · ` : ''}${i.current.name}`);
}

function renderVscode(i: PopupInfo): void {
  const box = $('vscode');
  box.replaceChildren();
  if (!i.connected) {
    box.appendChild(el('div', 'detail', '–'));
    return;
  }
  if (!status) {
    box.appendChild(el('div', 'detail', 'asking…'));
    return;
  }
  if (!status.ok || !status.status) {
    box.appendChild(el('div', 'detail', status.message ?? 'no answer'));
    return;
  }
  const s = status.status;
  if (!s.file) {
    box.appendChild(el('div', 'detail', 'no source file open'));
    return;
  }
  const name = box.appendChild(el('div', 'name', s.file));
  if (s.problem) name.appendChild(el('span', 'chip', s.problem));
  box.appendChild(el('div', 'detail', s.problem ? (s.problemName ?? 'linked') : 'not linked to a problem'));
}

function render(): void {
  if (!info) return;
  const conn = $('conn');
  conn.className = `conn ${info.connected ? 'on' : 'off'}`;
  const text = $('conn-text');
  text.replaceChildren(info.connected ? 'Connected to VS Code' : 'Not connected to VS Code');
  text.appendChild(el('span', 'sub', ` · ${info.browser}`));
  const hint = $('conn-hint');
  hint.hidden = info.connected && info.bridgeVersion >= 2;
  if (!info.connected) {
    hint.textContent = `Is VS Code open, with cp2-bridge installed? It listens on 127.0.0.1:27122${info.browser === 'Brave' ? '; in Brave, also check that nothing blocks cp2 from reaching localhost' : ''}.`;
  } else if (info.bridgeVersion < 2) hint.textContent = 'cp2-bridge in VS Code is out of date: only Import works until it is updated.';
  renderTab(info);
  renderVscode(info);

  const menu = $('menu');
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.action : undefined;
  menu.replaceChildren();
  for (const it of popupMenu(info, status)) {
    const b = el('button', `item${busy === it.action ? ' busy' : ''}`) as HTMLButtonElement;
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.dataset.action = it.action;
    b.disabled = !!it.why || busy !== null;
    b.appendChild(el('span', 'icon', it.icon));
    b.appendChild(el('span', 'text', it.label));
    const sub = it.why ?? it.detail;
    if (sub) b.appendChild(el('span', 'why', sub));
    if (it.why) b.title = it.why;
    b.addEventListener('click', () => void run(it.action));
    menu.appendChild(b);
  }
  const again = focused && (menu.querySelector(`[data-action="${focused}"]:not(:disabled)`) as HTMLElement | null);
  (again || (menu.querySelector('.item:not(:disabled)') as HTMLElement | null))?.focus();
}

function showResult(cls: 'ok' | 'err' | 'wait', text: string): void {
  const r = $('result');
  r.hidden = false;
  r.className = `result ${cls}`;
  r.textContent = text;
}

const WAITING: Record<PopupAction, string> = {
  import: 'Importing…',
  writeContest: 'Asking VS Code…',
  submit: 'Submitting… (you can close this; the icon shows the result)',
  setProblem: 'Reading the page…',
};

async function run(action: PopupAction): Promise<void> {
  if (busy) return;
  busy = action;
  render();
  showResult('wait', WAITING[action]);
  let r: PopupReply;
  try {
    r = await ask<PopupReply>({ type: 'popup', op: 'run', action, tabId });
  } catch (e) {
    r = { ok: false, message: String((e as Error)?.message ?? e) };
  }
  busy = null;
  showResult(r?.ok ? 'ok' : 'err', r?.message || (r?.ok ? 'Done' : 'Failed'));
  await refresh();
}

async function refresh(): Promise<void> {
  info = await ask<PopupInfo>({ type: 'popup', op: 'info', tabId });
  render();
  if (info.connected) {
    status = await ask<PopupStatusReply>({ type: 'popup', op: 'status' }).catch((e) => ({ ok: false, message: String(e) }));
    render();
  }
}

// Arrow keys move through the menu, like a dropdown.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = Array.from(document.querySelectorAll<HTMLButtonElement>('.item:not(:disabled)'));
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  e.preventDefault();
});

void (async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? -1;
  await refresh();
})();
