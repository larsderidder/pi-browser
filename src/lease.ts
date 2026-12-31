/**
 * Lease - the ownership record binding one launched browser to one pi session.
 *
 * The lease carries the lifetime contract: one flat idle bound measured from
 * the last tool call. It is enforced lazily, at the next tool call on the
 * session - no process ever scans for stale leases. A browser nobody calls
 * again is bounded by its systemd scope deadline instead (see src/scope.ts):
 * the scope starts at one idle window and every tool call pushes the deadline
 * back, so systemd itself stops a forgotten browser one idle window after its
 * last use even when the owning runtime died without a close.
 *
 * The extension writes a lease when it launches a browser, touches it on
 * every tool call, and removes it when it disconnects. CDP-attached browsers
 * are never leased: they are not ours to close. On every tool call the
 * browser's live processes move into a fresh systemd scope whose deadline is
 * one idle window from that call (see src/scope.ts), so the file's scopeUnit
 * names the scope that currently holds the browser.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** Default idle bound: a lease expires this long after its last use. */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export type BrowserLease = {
  /** pi session id that owns the browser ("" when unavailable). */
  sessionId: string;
  /** pid of the process that launched the browser (the pi runtime). */
  ownerPid: number;
  /** chrome main/helper pids captured at launch time. */
  pids: number[];
  /** ISO-8601 launch timestamp. */
  bornAt: string;
  /** ISO-8601 timestamp of the last tool call on this session (bornAt at launch). */
  lastUseAt: string;
  /** Idle bound in milliseconds, measured from lastUseAt. */
  idleTimeoutMs: number;
  /** systemd scope unit holding the browser's processes, when the move succeeded. */
  scopeUnit?: string;
};

export function leaseDir(agentDir: string): string {
  return path.join(agentDir, 'pi-browser-leases');
}

export function leasePath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId || 'no-session'}.json`);
}

/** True when the lease's lifetime contract is spent: the browser is older
 * than its overarching bound, or idle longer than its idle bound. Legacy
 * leases without the lifetime fields fall back to the defaults, judged from
 * bornAt. */
export function leaseExpired(lease: BrowserLease, now: number = Date.now()): boolean {
  const lastUseAt = Date.parse(lease.lastUseAt || lease.bornAt);
  const idleTimeoutMs = lease.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  return Number.isNaN(lastUseAt) || lastUseAt + idleTimeoutMs <= now;
}

/** Record a freshly launched browser. Fails soft: a write error must never
 * break the tool call that launched the browser. Without a lease the
 * call-time expiry checks have nothing to judge, so a failed write means one
 * unleased browser until its session disconnects normally. */
export async function writeLease(dir: string, lease: BrowserLease): Promise<string | null> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = leasePath(dir, lease.sessionId);
    await fs.writeFile(file, JSON.stringify(lease, null, 2) + '\n', { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** Stamp the last-use timestamp on an existing lease file. Fails soft for the
 * same reason as writeLease: a missed touch can only shorten nothing - the
 * worst case is one expiry judged from the previous use. */
export async function touchLease(dir: string, lease: BrowserLease): Promise<void> {
  await writeLease(dir, { ...lease, lastUseAt: new Date().toISOString() });
}

/** Remove the lease after a clean close. Fails soft for the same reason. */
export async function clearLease(file: string | null): Promise<void> {
  if (!file) return;
  try {
    await fs.rm(file, { force: true });
  } catch {
    /* a stale lease file is inert without a sweeper; leave it */
  }
}
