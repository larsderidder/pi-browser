import { describe, expect, it } from 'vitest';
import { scopeBusctlArgs, scopeUnitName, livePids } from '../src/scope';

describe('deadline scope', () => {
  it('builds a StartTransientUnit call holding the pids with a RuntimeMaxUSec deadline', () => {
    const args = scopeBusctlArgs('pi-browser-session-1-1.scope', [200, 201], 30 * 60 * 1000);
    expect(args).toEqual([
      'pi-browser-session-1-1.scope',
      'fail',
      '2',
      'PIDs', 'au', '2', '200', '201',
      'RuntimeMaxUSec', 't', '1800000000',
      '0',
    ]);
  });

  it('never builds a deadline shorter than one second', () => {
    const args = scopeBusctlArgs('u.scope', [200], 400);
    expect(args[args.indexOf('RuntimeMaxUSec') + 2]).toBe('1000000');
  });

  it('keeps only the pids that still run', () => {
    const probed: number[] = [];
    const probe = (pid: number) => {
      probed.push(pid);
      if (pid === 201) throw new Error('ESRCH');
    };
    expect(livePids([200, 201, 202], probe)).toEqual([200, 202]);
    expect(probed).toEqual([200, 201, 202]);
  });

  it('returns an empty vector when every pid is dead', () => {
    expect(livePids([200, 201], () => { throw new Error('ESRCH'); })).toEqual([]);
  });

  it('sanitizes the session id into a valid unit name', () => {
    expect(scopeUnitName('a/b:c', 1)).toBe('pi-browser-a_b_c-1.scope');
    expect(scopeUnitName('', 1)).toBe('pi-browser-no-session-1.scope');
  });
});
