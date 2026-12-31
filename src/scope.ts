/**
 * Scope - the overarching lifetime bound for a launched browser.
 *
 * After launch, the browser's processes are moved into a systemd transient
 * scope whose runtime deadline (RuntimeMaxUSec) equals one idle window. Every
 * tool call on the owning session resets the bound to one idle window from
 * that call: systemd (259) exposes RuntimeMaxUSec as const on a running
 * scope, so the deadline cannot be mutated in place - instead the live
 * processes move into a fresh deadline scope and the emptied old scope is
 * collected. systemd itself enforces the deadline - one kill at expiry, no
 * polling, no sweep. A browser whose session never calls again is therefore
 * stopped one idle window after its last use, even after a SIGKILL took the
 * owner down: the scope outlives the pi runtime that spawned it.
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
export function scopeBusctlArgs(unitName: string, pids: number[], idleMs: number): string[] {
  const microseconds = Math.max(1_000_000, Math.ceil(idleMs / 1000) * 1_000_000);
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
export function moveToDeadlineScope(pids: number[], sessionId: string, idleMs: number): Promise<{ unit: string } | null> {
  if (pids.length === 0) return Promise.resolve(null);
  const unit = scopeUnitName(sessionId);
  const args = scopeBusctlArgs(unit, pids, idleMs);
  return new Promise((resolve) => {
    execFile(
      'busctl',
      ['call', '--user', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))', ...args],
      { timeout: 5000 },
      (error) => resolve(error ? null : { unit }),
    );
  });
}

/** The pids that still run: one dead pid in the vector fails the whole
 * StartTransientUnit move, so the dead ones are dropped first. EPERM counts
 * as alive - a process we may not signal is a process that exists. Pure in
 * the pids it keeps; the probe is injected so tests can fake liveness. */
export function livePids(pids: number[], probe: (pid: number) => void = (pid) => process.kill(pid, 0)): number[] {
  return pids.filter((pid) => {
    try {
      probe(pid);
      return true;
    } catch {
      return false;
    }
  });
}
