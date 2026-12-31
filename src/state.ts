/**
 * Persistency transcript - the state a closed browser leaves behind so the
 * same session can be restored into a fresh one.
 *
 * Every close of a launched browser writes one transcript per session:
 * Playwright's storage state (cookies + localStorage) and the open page URLs.
 * The next tool call on the same session relaunches with the storage state
 * applied and the pages reopened, then consumes the transcript. A transcript
 * therefore exists only while its browser is closed; the file is the whole
 * mechanism, and nothing ever scans the directory.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export type BrowserState = {
  /** pi session id the state belongs to ("" when unavailable). */
  sessionId: string;
  /** ISO-8601 timestamp of the close that produced this transcript. */
  savedAt: string;
  /** Playwright storage state (cookies + origins) captured at close. */
  storageState: object;
  /** Open page URLs at close, in tab order; "" entries are skipped. */
  openPages: string[];
};

export function stateDir(agentDir: string): string {
  return path.join(agentDir, 'pi-browser-state');
}

export function statePath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId || 'no-session'}.json`);
}

/** Write the transcript atomically, replacing whatever the session left
 * before. Fails soft: a lost transcript means one session that restores
 * blank, never a broken close. */
export async function saveState(dir: string, state: BrowserState): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = statePath(dir, state.sessionId);
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } catch {
    /* best effort */
  }
}

/** Read the transcript back. Returns null when absent or unreadable; the
 * caller judges freshness against the lease's overarching lifetime. */
export async function loadState(dir: string, sessionId: string): Promise<BrowserState | null> {
  try {
    const content = await fs.readFile(statePath(dir, sessionId), 'utf8');
    const state = JSON.parse(content) as BrowserState;
    if (!state || typeof state !== 'object' || typeof state.storageState !== 'object') return null;
    return state;
  } catch {
    return null;
  }
}

/** Remove the transcript once its state has been applied to a fresh browser. */
export async function consumeState(dir: string, sessionId: string): Promise<void> {
  try {
    await fs.rm(statePath(dir, sessionId), { force: true });
  } catch {
    /* best effort */
  }
}
