import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { consumeState, loadState, saveState, stateDir, statePath } from '../src/state';

describe('persistency transcript', () => {
  let directory: string;
  let states: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-browser-state-'));
    states = stateDir(directory);
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  function transcript(sessionId = 'session-1') {
    return {
      sessionId,
      savedAt: '2026-12-28T01:00:00.000Z',
      storageState: { cookies: [{ name: 'sid', value: 'v' }], origins: [] },
      openPages: ['https://example.com/', 'https://example.com/list'],
    };
  }

  it('saves, loads, and keys by session with a fallback for sessions without an id', async () => {
    await saveState(states, transcript());
    expect(await loadState(states, 'session-1')).toEqual(transcript());
    expect(statePath(states, '')).toBe(path.join(states, 'no-session.json'));
  });

  it('replaces the previous transcript on the next save', async () => {
    await saveState(states, transcript());
    await saveState(states, transcript('session-1'));
    const entries = await fs.readdir(states);
    expect(entries).toEqual(['session-1.json']);
  });

  it('loads nothing when no transcript exists', async () => {
    expect(await loadState(states, 'session-1')).toBeNull();
  });

  it('refuses to load a transcript without a storage state', async () => {
    await fs.mkdir(states, { recursive: true });
    await fs.writeFile(statePath(states, 'session-1'), JSON.stringify({ sessionId: 'session-1' }));
    expect(await loadState(states, 'session-1')).toBeNull();
  });

  it('consumes the transcript after a restore', async () => {
    await saveState(states, transcript());
    await consumeState(states, 'session-1');
    expect(await loadState(states, 'session-1')).toBeNull();
  });
});
