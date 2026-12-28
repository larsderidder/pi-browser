import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_LIFETIME_MS,
  leaseExpired,
  leasePath,
  type BrowserLease,
} from '../src/lease';

function lease(overrides: Partial<BrowserLease> = {}): BrowserLease {
  return {
    sessionId: 'session-1',
    ownerPid: 100,
    pids: [200, 201],
    bornAt: '2026-12-28T00:00:00.000Z',
    lastUseAt: '2026-12-28T00:00:00.000Z',
    maxLifetimeMs: DEFAULT_MAX_LIFETIME_MS,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    ...overrides,
  };
}

describe('lease lifetime', () => {
  const born = Date.parse('2026-12-28T00:00:00.000Z');

  it('is live before both bounds', () => {
    expect(leaseExpired(lease(), born + 1000)).toBe(false);
    expect(leaseExpired(lease(), born + DEFAULT_IDLE_TIMEOUT_MS - 60_000)).toBe(false);
  });

  it('expires at the idle bound measured from last use', () => {
    const used = { lastUseAt: '2026-12-28T01:00:00.000Z' };
    expect(leaseExpired(lease(used), Date.parse(used.lastUseAt) + DEFAULT_IDLE_TIMEOUT_MS - 1)).toBe(false);
    expect(leaseExpired(lease(used), Date.parse(used.lastUseAt) + DEFAULT_IDLE_TIMEOUT_MS)).toBe(true);
  });

  it('expires at the overarching bound however recent the last use', () => {
    const stillUsed = { lastUseAt: '2026-12-28T23:59:59.000Z' };
    expect(leaseExpired(lease(stillUsed), born + DEFAULT_MAX_LIFETIME_MS)).toBe(true);
  });

  it('judges a legacy lease without the lifetime fields from bornAt and the defaults', () => {
    const legacy = { lastUseAt: undefined, maxLifetimeMs: undefined, idleTimeoutMs: undefined } as Partial<BrowserLease>;
    expect(leaseExpired(lease(legacy), born + DEFAULT_IDLE_TIMEOUT_MS - 60_000)).toBe(false);
    expect(leaseExpired(lease(legacy), born + DEFAULT_IDLE_TIMEOUT_MS)).toBe(true);
  });

  it('fails closed on an unparseable bornAt', () => {
    expect(leaseExpired(lease({ bornAt: 'not-a-date' }), Date.now())).toBe(true);
  });

  it('keys the file by session with a fallback for sessions without an id', () => {
    expect(leasePath('/l', 'session-1')).toBe('/l/session-1.json');
    expect(leasePath('/l', '')).toBe('/l/no-session.json');
  });
});
