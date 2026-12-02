// Messages between the toolbar popup (popup.ts) and the service worker (background.ts).

import type { VscodeStatus } from '../../shared/protocol';

export type PopupAction = 'import' | 'writeContest' | 'submit' | 'setProblem';

export type PopupRequest = { type: 'popup'; op: 'info'; tabId: number } | { type: 'popup'; op: 'status' } | { type: 'popup'; op: 'run'; action: PopupAction; tabId: number };

export interface PopupProblem {
  name: string;
  /** "2000 A", "CSES 1068"; empty for pages that aren't judge problems. */
  id: string;
  anonymous: boolean;
  samples: number;
  interactive: boolean;
}

/** What cp2 sees on the tab. */
export interface PopupTab {
  /** `page`: not a judge page (Import still looks for samples); `restricted`: the browser doesn't let extensions in. */
  kind: 'problem' | 'contest' | 'pdf' | 'submissions' | 'page' | 'restricted';
  problem?: PopupProblem;
  contest?: { name: string; id: string; tasks: number | null };
}

export interface PopupInfo {
  connected: boolean;
  /** 0: not known yet; 1: an old cp2-bridge that only relays imports. */
  bridgeVersion: number;
  browser: string;
  tab: PopupTab;
  /** The contest Write Contest would use (this tab's, the one this problem is in, or the last contest page seen). */
  contest: { name: string; id: string; fromTab: boolean } | null;
  /** The current problem (what Ctrl+Shift+I imports), and whether it's this tab's. */
  current: { name: string; id: string; thisTab: boolean } | null;
}

export interface PopupReply {
  ok: boolean;
  message: string;
}

export interface PopupStatusReply {
  ok: boolean;
  status?: VscodeStatus;
  message?: string;
}
