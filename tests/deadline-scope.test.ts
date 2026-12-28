import { describe, expect, it } from 'vitest';
import { scopeBusctlArgs, scopeUnitName } from '../src/scope';

describe('deadline scope', () => {
  it('builds a StartTransientUnit call holding the pids with a RuntimeMaxSec deadline', () => {
    const args = scopeBusctlArgs('pi-browser-session-1-1.scope', [200, 201], 24 * 60 * 60 * 1000);
    expect(args).toEqual([
      'pi-browser-session-1-1.scope',
      'fail',
      '2',
      'PIDs', 'au', '2', '200', '201',
      'RuntimeMaxSec', 't', '86400',
      '0',
    ]);
  });

  it('never builds a deadline shorter than one second', () => {
    const args = scopeBusctlArgs('u.scope', [200], 400);
    expect(args[args.indexOf('RuntimeMaxSec') + 2]).toBe('1');
  });

  it('sanitizes the session id into a valid unit name', () => {
    expect(scopeUnitName('a/b:c', 1)).toBe('pi-browser-a_b_c-1.scope');
    expect(scopeUnitName('', 1)).toBe('pi-browser-no-session-1.scope');
  });
});
