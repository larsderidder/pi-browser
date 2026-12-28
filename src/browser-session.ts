/**
 * BrowserSession - manages the Browser and Context lifecycle.
 * Handles CDP attach, persistent launch, and isolated launch modes.
 */

import * as pw from 'playwright';
import { readdirSync, readFileSync } from 'node:fs';
import { Context } from './context';
import type { ContextConfig } from './context';

export type ConnectionMode =
  | { type: 'cdp'; port: number }
  | { type: 'launch'; browserName?: 'chromium' | 'firefox' | 'webkit'; headless?: boolean; storageState?: object }
  | { type: 'isolated'; browserName?: 'chromium' | 'firefox' | 'webkit'; headless?: boolean; storageState?: object };

export class BrowserSession {
  private _browser: pw.Browser | null = null;
  private _context: Context | null = null;
  private _mode: ConnectionMode | null = null;
  // Chrome child pids we spawned (playwright's Browser.process() is not
  // exposed in 1.61), captured by scanning /proc after launch.
  private _launchedPids: number[] = [];

  constructor(private readonly _onGone?: () => void) {}

  get context(): Context | null {
    return this._context;
  }

  get isConnected(): boolean {
    return this._browser !== null && this._browser.isConnected();
  }

  async connect(mode: ConnectionMode, config: ContextConfig = {}): Promise<void> {
    if (this._browser)
      await this.disconnect();

    this._mode = mode;

    switch (mode.type) {
      case 'cdp': {
        const endpoint = `http://localhost:${mode.port}`;
        this._browser = await pw.chromium.connectOverCDP(endpoint);

        let contexts = this._browser.contexts();
        if (contexts.length === 0) await this._browser.newContext();
        contexts = this._browser.contexts();

        // Also fetch the full tab list from CDP so Context can show tabs
        // in other windows that Playwright can't directly control.
        const resp = await fetch(`${endpoint}/json/list`);
        const allTargets: CdpTarget[] = await resp.json();

        this._context = new Context(contexts, config, { port: mode.port, allTargets });
        break;
      }

      case 'launch': {
        const browserType = pw[mode.browserName ?? 'chromium'];
        const browserContext = await browserType.launchPersistentContext('', {
          headless: mode.headless ?? false,
          handleSIGINT: false,
          handleSIGTERM: false,
          ...(mode.storageState ? { storageState: mode.storageState as any } : {}),
        });
        this._browser = browserContext.browser()!;
        this._context = new Context(browserContext, config);
        this.scanLaunchedPids();
        break;
      }

      case 'isolated': {
        const browserType = pw[mode.browserName ?? 'chromium'];
        this._browser = await browserType.launch({
          headless: mode.headless ?? false,
          handleSIGINT: false,
          handleSIGTERM: false,
        });
        const browserContext = await this._browser.newContext();
        this._context = new Context(browserContext, config);
        this.scanLaunchedPids();
        break;
      }
    }

    const browser = this._browser;
    browser?.on('disconnected', () => {
      if (this._browser === browser) {
        this._browser = null;
        this._context = null;
        this._mode = null;
        // The browser died on its own; drop our process bookkeeping and let
        // the owner forget the lease (the process exit path also calls this).
        this._launchedPids = [];
        try { this._onGone?.(); } catch { /* listener errors are not ours */ }
      }
    });
  }

  /** Pids of the chrome processes this session spawned at launch (mains and
   * helpers; helpers follow their mains when a main is killed). */
  launchedPids(): number[] {
    return [...this._launchedPids];
  }

  /** True while a browser we launched ourselves is connected (never true for
   * CDP-attached browsers, which are not ours to close). */
  launchedBrowser(): boolean {
    return this._browser !== null && this._browser.isConnected() && this._mode !== null && this._mode.type !== 'cdp';
  }

  async disconnect(): Promise<void> {
    if (this._context) {
      await this._context.dispose();
      this._context = null;
    }
    if (this._browser) {
      try { await this._browser.close(); } catch { /* ignore */ }
      this._browser = null;
    }
    this._mode = null;
  }

  /**
   * Synchronously kill the chrome children we spawned. Used by process-level
   * exit/signal handlers where async cleanup cannot run. CDP-attached browsers
   * are not our children and are left alone.
   */
  killProcess(): void {
    if (this._mode?.type === 'cdp') return;
    for (const pid of this._launchedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  /** Record chrome-headless-shell processes whose parent is our own pid. */
  private scanLaunchedPids(): void {
    this._launchedPids = [];
    try {
      const self = String(process.pid);
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let stat: string;
        try { stat = readFileSync(`/proc/${entry}/stat`, 'utf8'); } catch { continue; }
        if (!stat.includes('chrome-headless')) continue;
        // stat: pid (comm) state ppid ...
        const m = stat.match(/\) \S+ (-?\d+)/);
        if (m && m[1] === self) this._launchedPids.push(Number(entry));
      }
    } catch { /* best effort */ }
  }

  status(): string {
    if (!this._browser || !this._browser.isConnected())
      return 'disconnected';
    const mode = this._mode;
    if (!mode) return 'disconnected';
    if (mode.type === 'cdp')
      return `connected via CDP (port ${(mode as { type: 'cdp'; port: number }).port})`;
    if (mode.type === 'launch')
      return `connected (launched ${(mode as { type: 'launch'; browserName?: string }).browserName ?? 'chromium'})`;
    return `connected (isolated ${(mode as { type: 'isolated'; browserName?: string }).browserName ?? 'chromium'})`;
  }
}

export type CdpTarget = {
  type: string;
  url: string;
  title: string;
  id: string;
  webSocketDebuggerUrl: string;
};
