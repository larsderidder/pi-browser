/**
 * Scope - the overarching lifetime bound for a launched browser.
 *
 * After launch, the browser's processes are moved into a systemd transient
 * scope whose runtime deadline (RuntimeMaxUSec) equals the lease's maximum
 * lifetime. systemd
 * itself enforces that deadline - one kill at expiry, no polling, no sweep.
 * A browser whose session never calls again is therefore still bounded: the
 * scope outlives the pi runtime that spawned it and stops the browser at the
 * deadline even after a SIGKILL took the owner down.
 *
 * Moving is best effort: when systemd is unreachable or refuses, the browser
 * stays in its parent's cgroup and only the call-time lease checks bound it.
 */

import { execFile } from 'node:child_process';

/** True when the name is safe to embed in a systemd unit name. */
export function scopeUnitName(sessionId: string, now: number = Date.now()): string {
  const clean = (sessionId || 'no-session').replace(/[^A-Za-z0-9@._-]/g, '_');
  return `pi-browser-${clean}-${now}.scope`;
}

/** The busctl argument vector for StartTransientUnit: one scope holding the
 * given pids with a deadline. systemd names the D-Bus property
 * RuntimeMaxUSec (microseconds); the unit-file spelling RuntimeMaxSec is
 * rejected over the bus. Pure so tests can inspect it. */
export function scopeBusctlArgs(unitName: string, pids: number[], maxLifetimeMs: number): string[] {
  const microseconds = Math.max(1_000_000, Math.ceil(maxLifetimeMs / 1000) * 1_000_000);
  return [
    unitName,
    'fail',
    // properties: a(sv)
    String(2),
    'PIDs', 'au', String(pids.length), ...pids.map(String),
    'RuntimeMaxUSec', 't', String(microseconds),
    // auxiliary units: a(sa(sv))
    '0',
  ];
}

/** Move the browser's processes into their deadline-bounded scope. Returns
 * false without throwing on any failure - a missed scope is a weaker bound,
 * never a broken launch. */
export function moveToDeadlineScope(pids: number[], sessionId: string, maxLifetimeMs: number): Promise<boolean> {
  if (pids.length === 0) return Promise.resolve(false);
  const args = scopeBusctlArgs(scopeUnitName(sessionId), pids, maxLifetimeMs);
  return new Promise((resolve) => {
    execFile(
      'busctl',
      ['call', '--user', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))', ...args],
      { timeout: 5000 },
      (error) => resolve(!error),
    );
  });
}
