// What the toolbar popup offers, and why an item is off. Pure, so it's tested without a browser.

import type { PopupAction, PopupInfo, PopupStatusReply } from './popupTypes';

export interface MenuItem {
  action: PopupAction;
  icon: string;
  label: string;
  /** Why it's disabled (undefined: enabled). */
  why?: string;
  /** Extra line under an enabled item. */
  detail?: string;
}

/** `status`: VS Code's answer, or null while asking. */
export function popupMenu(info: PopupInfo, status: PopupStatusReply | null): MenuItem[] {
  const off = !info.connected ? 'VS Code is not connected' : undefined;
  const old = info.bridgeVersion < 2 ? 'needs a newer cp2-bridge in VS Code' : undefined;
  const vs = status?.ok ? status.status : undefined;
  const file = vs?.file ?? null;
  const kind = info.tab.kind;
  const notHere =
    kind === 'restricted' ? "the browser doesn't let extensions read this page" : kind === 'contest' ? 'this is a contest page: open one of its problems' : kind === 'submissions' ? 'this is a submissions page' : undefined;
  const noFile = vs && !file ? 'open a source file in VS Code first' : undefined;

  const items: MenuItem[] = [];
  items.push({ action: 'import', icon: '⤓', label: file ? `Import samples into ${file}` : 'Import samples into the active file', why: off ?? notHere ?? noFile });

  const c = info.contest;
  items.push({
    action: 'writeContest',
    icon: '▦',
    label: 'Write contest files…',
    why: off ?? old ?? (c ? undefined : 'no contest on this page, and none seen before'),
    detail: c ? `${c.name}${c.name === c.id ? '' : ` (${c.id})`}${c.fromTab ? '' : ' · the last contest page seen'}` : undefined,
  });

  let submitWhy = off ?? old;
  if (!submitWhy) {
    if (!status) submitWhy = 'asking VS Code…';
    else if (!status.ok) submitWhy = status.message ?? "VS Code didn't say what's open";
    else submitWhy = noFile ?? (vs?.canSubmit ? undefined : (vs?.submitNote ?? "the active file isn't linked to a problem cp2 can submit to"));
  }
  items.push({ action: 'submit', icon: '↑', label: file ? `Submit ${file}${vs?.problem ? ` to ${vs.problem}` : ''}` : 'Submit the active file', why: submitWhy });

  items.push({
    action: 'setProblem',
    icon: '◎',
    label: 'Set as current problem',
    why: notHere ?? (info.current?.thisTab ? 'it already is (Ctrl+Shift+I in VS Code imports it)' : undefined),
    detail: info.current?.thisTab ? undefined : 'what Ctrl+Shift+I in VS Code imports, without importing now',
  });
  return items;
}
