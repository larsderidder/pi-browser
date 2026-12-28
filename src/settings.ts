import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_LIFETIME_MS } from './lease';

export type BrowserSettings = {
  autoLaunch: boolean;
  toolAutoLaunch: boolean;
  headless: boolean;
  /** Overarching lease lifetime in milliseconds (default: 24h). */
  maxLifetimeMs: number;
  /** Idle bound in milliseconds, measured from the last tool call (default: 30min). */
  idleTimeoutMs: number;
};

/** Stores browser preferences separately from Pi's own settings. */
export class BrowserSettingsStore {
  private _pendingUpdate: Promise<void> = Promise.resolve();

  constructor(readonly filename: string) {}

  /** Reads the file on demand so direct edits apply without reloading Pi. */
  async load(): Promise<BrowserSettings> {
    let content: string;
    try {
      content = await fs.readFile(this.filename, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { autoLaunch: false, toolAutoLaunch: false, headless: false, maxLifetimeMs: DEFAULT_MAX_LIFETIME_MS, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS };
      }
      throw new Error(`Cannot read browser settings at ${this.filename}`, { cause: error });
    }

    try {
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Expected a JSON object.');
      }
      const settings: BrowserSettings = {
        autoLaunch: false,
        toolAutoLaunch: false,
        headless: false,
        maxLifetimeMs: DEFAULT_MAX_LIFETIME_MS,
        idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      };
      const booleanKeys = ['autoLaunch', 'toolAutoLaunch', 'headless'];
      for (const [key, setting] of Object.entries(value)) {
        if (booleanKeys.includes(key)) {
          if (typeof setting !== 'boolean') {
            throw new Error(`${key} must be a boolean.`);
          }
          settings[key as 'autoLaunch' | 'toolAutoLaunch' | 'headless'] = setting;
        } else if (key === 'maxLifetimeMs' || key === 'idleTimeoutMs') {
          if (typeof setting !== 'number' || !Number.isFinite(setting) || setting <= 0) {
            throw new Error(`${key} must be a positive number of milliseconds.`);
          }
          settings[key] = setting;
        } else {
          throw new Error(`Unknown setting: ${key}`);
        }
      }
      return settings;
    } catch (error) {
      throw new Error(`Invalid browser settings at ${this.filename}. Expected autoLaunch, toolAutoLaunch, and headless booleans plus optional maxLifetimeMs and idleTimeoutMs numbers.`, { cause: error });
    }
  }

  /** Serializes updates within this instance and replaces the file atomically. */
  async update(patch: Partial<BrowserSettings>): Promise<BrowserSettings> {
    const update = this._pendingUpdate.then(async () => {
      const settings = { ...await this.load(), ...patch };
      await fs.mkdir(path.dirname(this.filename), { recursive: true });
      const temporary = `${this.filename}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, this.filename);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      return settings;
    });
    this._pendingUpdate = update.then(() => undefined, () => undefined);
    return update;
  }
}
