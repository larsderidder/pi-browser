/**
 * pi-browser extension
 *
 * Gives pi browser automation tools backed directly by Playwright.
 * Connect to your running Chromium-based browser via CDP, or launch a new one.
 *
 * Usage:
 *   /browser connect [port]   - attach to running browser (default port 9222)
 *   /browser launch           - launch a new Chromium instance
 *   /browser status           - show connection + open tabs
 *   /browser disconnect       - release the browser connection
 *
 * Once connected, the following tools become available:
 *   browser_navigate, browser_navigate_back, browser_reload
 *   browser_snapshot, browser_take_screenshot
 *   browser_click, browser_hover, browser_drag, browser_select_option
 *   browser_type, browser_press_key
 *   browser_fill_form
 *   browser_tabs
 *   browser_evaluate
 *   browser_wait_for
 *   browser_close, browser_resize
 */

import path from 'node:path';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { BrowserSession } from './src/browser-session';
import { BrowserSettingsStore, type BrowserSettings } from './src/settings';
import { BrowserToolResult } from './src/response';
import { writeLease, clearLease, leaseDir, leaseExpired, touchLease } from './src/lease';
import type { BrowserLease } from './src/lease';
import { saveState, loadState, consumeState, stateDir } from './src/state';
import { moveToDeadlineScope, livePids } from './src/scope';
import type { Context } from './src/context';
import type { Tool } from './src/tool';

import navigateTools from './src/tools/navigate';
import snapshotTools from './src/tools/snapshot';
import keyboardTools from './src/tools/keyboard';
import formTools from './src/tools/form';
import screenshotTools from './src/tools/screenshot';
import tabTools from './src/tools/tabs';
import evaluateTools from './src/tools/evaluate';
import waitTools from './src/tools/wait';
import commonTools from './src/tools/common';
import mouseTools from './src/tools/mouse';
import consoleTools from './src/tools/console';
import dialogTools from './src/tools/dialogs';
import fileTools from './src/tools/files';
import networkTools from './src/tools/network';
import routeTools from './src/tools/route';
import cookieTools from './src/tools/cookies';
import webstorageTools from './src/tools/webstorage';
import storageTools from './src/tools/storage';

// Helper type so params coming from pi can be cast safely
type Params = Record<string, any>;

/** Minimal shape of the execution context the tools receive; carries the
 * owning session so a lease can name it. */
type LeaseCtx = { sessionManager?: { getSessionId?: () => string | undefined } };

const DEFAULT_CONFIG = { timeouts: { action: 10000, navigation: 30000 } };

function makeTool(getContext: () => Promise<Context>, tool: Tool) {
  return async (params: Params) => {
    const context = await getContext();
    const result = new BrowserToolResult(context);
    await tool.handle(context, params, result);
    return result.build();
  };
}

export default function (pi: ExtensionAPI) {
  const session = new BrowserSession(() => {
    // The browser died without us (crash, manual kill): forget the lease.
    // Its systemd scope already stopped it if the overarching deadline
    // passed; an immediate clear keeps the lease directory truthful.
    if (currentLease) {
      void clearLease(currentLease);
      currentLease = null;
    }
    currentLeaseRecord = null;
  });
  const settings = new BrowserSettingsStore(path.join(getAgentDir(), 'pi-browser.json'));
  const leases = leaseDir(getAgentDir());
  const states = stateDir(getAgentDir());
  let currentLease: string | null = null;
  // The lifetime contract in memory mirrors the lease file: written at
  // launch, stamped with lastUseAt on every tool call, judged by
  // leaseExpired at the call, never on a timer.
  let currentLeaseRecord: BrowserLease | null = null;
  let toolLaunchPromise: Promise<void> | undefined;
  let browserOperation: Promise<void> = Promise.resolve();

  /** Bind the running browser to this session: one lease per launch. Only
   * browsers we spawned ourselves are leased; CDP attachments are not ours
   * to close. The lease carries the lifetime contract: one flat idle bound.
   * The browser's processes also move into a systemd scope whose deadline
   * starts at one idle window and is pushed back on every tool call, so
   * systemd stops a forgotten browser one idle window after its last use
   * even if this runtime dies uncaught. Fails soft: without a lease nothing
   * bounds the browser's lifetime, but a lease failure must never break the
   * launch. */
  async function recordLaunchLease(ctx?: LeaseCtx): Promise<void> {
    if (currentLeaseRecord || !session.launchedBrowser()) return;
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? '';
    const config = await settings.load();
    const now = new Date().toISOString();
    currentLeaseRecord = {
      sessionId,
      ownerPid: process.pid,
      pids: session.launchedPids(),
      bornAt: now,
      lastUseAt: now,
      idleTimeoutMs: config.idleTimeoutMs,
    };
    currentLease = await writeLease(leases, currentLeaseRecord);
    void moveToDeadlineScope(currentLeaseRecord.pids, sessionId, config.idleTimeoutMs).then((moved) => {
      if (currentLeaseRecord && moved) {
        currentLeaseRecord = { ...currentLeaseRecord, scopeUnit: moved.unit };
        void touchLease(leases, currentLeaseRecord);
      }
    });
  }

  /** Capture the persistency transcript for a launched browser: Playwright
   * storage state plus the open page URLs, one file per session. Written on
   * every close - expiry, disconnect, session shutdown - so a later tool
   * call on the same session can restore it. Fails soft. */
  async function snapshotBrowserState(): Promise<void> {
    const record = currentLeaseRecord;
    const context = session.context;
    if (!record || !context || !session.launchedBrowser()) return;
    try {
      const storageState = await context.browserContext().storageState();
      const openPages = context.tabs().map(t => t.page.url()).filter(url => url && url !== 'about:blank');
      await saveState(states, { sessionId: record.sessionId, savedAt: new Date().toISOString(), storageState, openPages });
    } catch {
      /* best effort */
    }
  }

  /** Release the browser and its lease, keeping the persistency transcript
   * for a later restore. Every close goes through here: the shutdown hook,
   * the /browser disconnect command, and the call-time lease expiry. */
  async function disconnectAndRelease(): Promise<void> {
    await snapshotBrowserState();
    await queueBrowserOperation(() => session.disconnect());
    if (currentLease) {
      await clearLease(currentLease);
      currentLease = null;
    }
    currentLeaseRecord = null;
  }

  /** The single choke point every tool call passes through. Touches the
   * lease's last-use stamp and enforces the lifetime contract lazily: an
   * expired lease closes the browser here, at the call, never on a timer. A
   * call after a close then relaunches and restores the persistency
   * transcript, so the session continues where the old browser stopped. */
  async function getContext(ctx?: LeaseCtx): Promise<Context> {
    if (session.context) {
      const record = currentLeaseRecord;
      if (record) {
        if (leaseExpired(record)) {
          await disconnectAndRelease();
        } else {
          currentLeaseRecord = { ...record, lastUseAt: new Date().toISOString() };
          void touchLease(leases, currentLeaseRecord);
          // Reset the flat bound to one idle window from this call: systemd
          // keeps RuntimeMaxUSec const on a running scope, so the reset moves
          // the browser's live processes into a fresh deadline scope and the
          // emptied old scope is collected. A launch that missed its scope
          // gets bounded here for the first time; a call racing the launch's
          // move simply misses one reset and the next call catches up.
          const live = livePids(record.pids);
          if (live.length === 0) {
            // Every pid is dead: the browser closed under us - its scope
            // deadline or a SIGKILL took it. Forget the lease so the next
            // call relaunches cleanly.
            currentLeaseRecord = null;
            void clearLease(currentLease);
            currentLease = null;
          } else {
            void moveToDeadlineScope(live, record.sessionId, record.idleTimeoutMs).then((moved) => {
              if (currentLeaseRecord && moved) {
                currentLeaseRecord = { ...currentLeaseRecord, scopeUnit: moved.unit };
                void touchLease(leases, currentLeaseRecord);
              }
            });
          }
        }
      }
      if (session.context) {
        return session.context;
      }
    }
    if (!toolLaunchPromise) {
      // Share settings lookup and launch so parallel tool calls cannot open two browsers.
      toolLaunchPromise = queueBrowserOperation(async () => {
        if (session.context) {
          return;
        }
        const config = await settings.load();
        if (!config.toolAutoLaunch) {
          throw new Error('Browser not connected. Use /browser connect [port], /browser launch, or enable /browser tool-auto-launch on.');
        }
        // Restore this session's previous browser when one closed earlier:
        // the storage state rides the launch, the pages reopen after. A
        // transcript past the idle bound restores nothing.
        const sessionId = ctx?.sessionManager?.getSessionId?.() ?? '';
        const transcript = await loadState(states, sessionId);
        const fresh = transcript && Date.parse(transcript.savedAt) + config.idleTimeoutMs > Date.now() ? transcript : null;
        await session.connect({ type: 'launch', browserName: 'chromium', headless: config.headless, storageState: fresh?.storageState }, DEFAULT_CONFIG);
        await recordLaunchLease(ctx);
        if (fresh && session.context) {
          await reopenPages(session.context, fresh.openPages);
          await consumeState(states, sessionId);
        }
      }).finally(() => {
        toolLaunchPromise = undefined;
      });
    }
    await toolLaunchPromise;
    const context = session.context;
    if (!context) {
      throw new Error('Browser disconnected during tool auto-launch.');
    }
    return context;
  }

  /** Reopen the transcript's pages into a fresh browser: the first URL takes
   * the initial blank tab, the rest open behind it. A page that fails to
   * navigate leaves the browser usable; restoration is best effort. */
  async function reopenPages(context: Context, urls: string[]): Promise<void> {
    for (const [index, url] of urls.entries()) {
      try {
        const tab = index === 0 ? await context.ensureTab() : await context.newTab();
        await tab.navigate(url);
      } catch {
        /* best effort */
      }
    }
  }

  function queueBrowserOperation(operation: () => Promise<void>): Promise<void> {
    const pending = browserOperation.then(operation);
    // A failed connection must not block later manual recovery or shutdown.
    browserOperation = pending.then(() => undefined, () => undefined);
    return pending;
  }

  // Collect all tool implementations indexed by name
  const toolMap = new Map<string, Tool>();
  for (const t of [
    ...navigateTools, ...snapshotTools, ...keyboardTools, ...formTools,
    ...screenshotTools, ...tabTools, ...evaluateTools, ...waitTools, ...commonTools,
    ...mouseTools, ...consoleTools, ...dialogTools, ...fileTools,
    ...networkTools, ...routeTools, ...cookieTools, ...webstorageTools, ...storageTools,
  ]) {
    toolMap.set(t.schema.name, t);
  }

  function run(name: string, ctx?: LeaseCtx) {
    const tool = toolMap.get(name)!;
    return makeTool(() => getContext(ctx), tool);
  }

  // ---------- Navigation ----------

  pi.registerTool({
    name: 'browser_navigate',
    label: 'Navigate to URL',
    description: 'Navigate to a URL',
    parameters: Type.Object({ url: Type.String({ description: 'URL to navigate to' }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_navigate', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_navigate_back',
    label: 'Go back',
    description: 'Go back to the previous page in the history',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_navigate_back', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_reload',
    label: 'Reload page',
    description: 'Reload the current page',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_reload', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Observation ----------

  pi.registerTool({
    name: 'browser_snapshot',
    label: 'Page snapshot',
    description: 'Capture the accessibility tree of the current page to find element refs for interaction. Do NOT call after every action to confirm results — check the snapshot included in action responses instead. Use selector param to scope to a specific section if the page is large.',
    promptGuidelines: [
      'Call browser_snapshot only when you need to find an element ref to interact with, not to confirm results.',
      'Action tools (browser_click, browser_type, etc.) already include a snapshot in their response — do not call browser_snapshot again afterwards.',
      'If the snapshot is too large, re-call with a selector scoped to the relevant section of the page.',
    ],
    parameters: Type.Object({
      selector: Type.Optional(Type.String({ description: 'CSS selector for partial snapshot' })),
    }) as any,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_snapshot', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_take_screenshot',
    label: 'Take screenshot',
    description: "Take a screenshot of the current page. Use browser_snapshot for interactions; use this to visually inspect. Pass filename to also save the image to disk; the saved path is returned in the result.",
    parameters: Type.Object({
      type: Type.Optional(Type.String({ description: 'Image format: png or jpeg (default: png)' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector of element to screenshot' })),
      fullPage: Type.Optional(Type.Boolean({ description: 'Capture the full scrollable page' })),
      filename: Type.Optional(Type.String({ minLength: 1, description: 'Path to save the screenshot to. Relative paths resolve against the current working directory; parent directories are created and existing files are overwritten. Omit to only return the image inline.' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_take_screenshot', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Interaction ----------

  pi.registerTool({
    name: 'browser_click',
    label: 'Click',
    description: 'Click an element on the page',
    parameters: Type.Object({
      ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector' })),
      element: Type.Optional(Type.String({ description: 'Human-readable element description' })),
      doubleClick: Type.Optional(Type.Boolean({ description: 'Double-click instead of single click' })),
      button: Type.Optional(Type.String({ description: 'Mouse button: left, right, or middle' })),
      modifiers: Type.Optional(Type.Array(Type.String(), { description: 'Modifier keys: Alt, Control, Shift, Meta' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_click', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_hover',
    label: 'Hover',
    description: 'Hover over an element on the page',
    parameters: Type.Object({
      ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector' })),
      element: Type.Optional(Type.String({ description: 'Human-readable element description' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_hover', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_select_option',
    label: 'Select option',
    description: 'Select an option in a dropdown',
    parameters: Type.Object({
      ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector' })),
      element: Type.Optional(Type.String({ description: 'Human-readable element description' })),
      values: Type.Array(Type.String(), { description: 'Values to select' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_select_option', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_drag',
    label: 'Drag',
    description: 'Drag and drop between two elements',
    parameters: Type.Object({
      startRef: Type.Optional(Type.String({ description: 'Source element reference' })),
      startSelector: Type.Optional(Type.String({ description: 'Source CSS selector' })),
      startElement: Type.Optional(Type.String({ description: 'Source element description' })),
      endRef: Type.Optional(Type.String({ description: 'Target element reference' })),
      endSelector: Type.Optional(Type.String({ description: 'Target CSS selector' })),
      endElement: Type.Optional(Type.String({ description: 'Target element description' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_drag', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Input ----------

  pi.registerTool({
    name: 'browser_type',
    label: 'Type text',
    description: 'Type text into an editable element',
    parameters: Type.Object({
      ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector' })),
      element: Type.Optional(Type.String({ description: 'Human-readable element description' })),
      text: Type.String({ description: 'Text to type' }),
      submit: Type.Optional(Type.Boolean({ description: 'Press Enter after typing' })),
      slowly: Type.Optional(Type.Boolean({ description: 'Type one character at a time' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_type', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_press_key',
    label: 'Press key',
    description: 'Press a key on the keyboard',
    parameters: Type.Object({
      key: Type.String({ description: 'Key name such as ArrowLeft, Enter, or a character like a' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_press_key', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_fill_form',
    label: 'Fill form',
    description: 'Fill multiple form fields at once',
    parameters: Type.Object({
      fields: Type.Array(Type.Object({
        name: Type.String({ description: 'Human-readable field name' }),
        type: Type.String({ description: 'textbox, checkbox, radio, combobox, or slider' }),
        ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
        selector: Type.Optional(Type.String({ description: 'CSS selector' })),
        value: Type.String({ description: 'Value to fill' }),
      }), { description: 'Fields to fill' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_fill_form', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Tabs ----------

  pi.registerTool({
    name: 'browser_tabs',
    label: 'Manage tabs',
    description: 'List, create, close, or select browser tabs',
    parameters: Type.Object({
      action: Type.String({ description: 'list, new, close, or select' }),
      index: Type.Optional(Type.Number({ description: 'Tab index for close/select' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_tabs', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Scripting ----------

  pi.registerTool({
    name: 'browser_evaluate',
    label: 'Evaluate JavaScript',
    description: 'Evaluate a JavaScript expression on the current page',
    parameters: Type.Object({
      function: Type.String({ description: '() => expression or (element) => expression' }),
      ref: Type.Optional(Type.String({ description: 'Element reference from snapshot' })),
      selector: Type.Optional(Type.String({ description: 'CSS selector' })),
      element: Type.Optional(Type.String({ description: 'Human-readable element description' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_evaluate', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Waiting ----------

  pi.registerTool({
    name: 'browser_wait_for',
    label: 'Wait for',
    description: 'Wait for text to appear or disappear, or wait a specified number of seconds',
    parameters: Type.Object({
      time: Type.Optional(Type.Number({ description: 'Seconds to wait' })),
      text: Type.Optional(Type.String({ description: 'Text to wait to appear' })),
      textGone: Type.Optional(Type.String({ description: 'Text to wait to disappear' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_wait_for', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Window ----------

  pi.registerTool({
    name: 'browser_close',
    label: 'Close page',
    description: 'Close the current browser page',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_close', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  pi.registerTool({
    name: 'browser_resize',
    label: 'Resize window',
    description: 'Resize the browser window',
    parameters: Type.Object({
      width: Type.Number({ description: 'Width in pixels' }),
      height: Type.Number({ description: 'Height in pixels' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const r = await run('browser_resize', ctx)(params as Params);
      return { content: r.content as any, details: r.details };
    },
  });

  // ---------- Mouse ----------

  pi.registerTool({
    name: 'browser_mouse_move_xy',
    label: 'Move mouse',
    description: 'Move mouse to an absolute x/y coordinate',
    parameters: Type.Object({
      x: Type.Number({ description: 'X coordinate' }),
      y: Type.Number({ description: 'Y coordinate' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_move_xy', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_mouse_click_xy',
    label: 'Click at coordinates',
    description: 'Click at an absolute x/y coordinate. Prefer browser_click with a ref/selector when possible.',
    parameters: Type.Object({
      x: Type.Number({ description: 'X coordinate' }),
      y: Type.Number({ description: 'Y coordinate' }),
      button: Type.Optional(Type.String({ description: 'left, right, or middle' })),
      clickCount: Type.Optional(Type.Number({ description: 'Number of clicks' })),
      delay: Type.Optional(Type.Number({ description: 'Delay between mousedown and mouseup in ms' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_click_xy', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_mouse_drag_xy',
    label: 'Drag between coordinates',
    description: 'Drag from one x/y coordinate to another',
    parameters: Type.Object({
      startX: Type.Number({ description: 'Start X' }),
      startY: Type.Number({ description: 'Start Y' }),
      endX: Type.Number({ description: 'End X' }),
      endY: Type.Number({ description: 'End Y' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_drag_xy', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_mouse_down',
    label: 'Mouse button down',
    description: 'Press and hold a mouse button',
    parameters: Type.Object({ button: Type.Optional(Type.String({ description: 'left, right, or middle' })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_down', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_mouse_up',
    label: 'Mouse button up',
    description: 'Release a mouse button',
    parameters: Type.Object({ button: Type.Optional(Type.String({ description: 'left, right, or middle' })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_up', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_mouse_wheel',
    label: 'Scroll',
    description: 'Scroll the mouse wheel by deltaX/deltaY pixels',
    parameters: Type.Object({
      deltaX: Type.Optional(Type.Number({ description: 'Horizontal scroll amount' })),
      deltaY: Type.Optional(Type.Number({ description: 'Vertical scroll amount' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_mouse_wheel', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Console ----------

  pi.registerTool({
    name: 'browser_console_messages',
    label: 'Console messages',
    description: 'Return console messages from the current page. Useful for debugging errors.',
    parameters: Type.Object({
      level: Type.Optional(Type.String({ description: 'Minimum level to return: error, warning, info, debug (default: info)' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_console_messages', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_console_clear',
    label: 'Clear console',
    description: 'Clear recorded console messages',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_console_clear', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Dialogs ----------

  pi.registerTool({
    name: 'browser_handle_dialog',
    label: 'Handle dialog',
    description: 'Accept or dismiss a browser dialog (alert, confirm, prompt)',
    parameters: Type.Object({
      accept: Type.Boolean({ description: 'true to accept, false to dismiss' }),
      promptText: Type.Optional(Type.String({ description: 'Text to enter for prompt dialogs' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_handle_dialog', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Files ----------

  pi.registerTool({
    name: 'browser_file_upload',
    label: 'Upload files',
    description: 'Upload files via an open file chooser. Trigger a file input first, then call this.',
    parameters: Type.Object({
      paths: Type.Optional(Type.Array(Type.String(), { description: 'Absolute paths to files to upload' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_file_upload', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Network ----------

  pi.registerTool({
    name: 'browser_network_requests',
    label: 'Network requests',
    description: 'List network requests made since last navigation. Useful for debugging API calls.',
    parameters: Type.Object({
      static: Type.Optional(Type.Boolean({ description: 'Include static resources (images, fonts, scripts). Default: false' })),
      requestBody: Type.Optional(Type.Boolean({ description: 'Include request body. Default: false' })),
      requestHeaders: Type.Optional(Type.Boolean({ description: 'Include request headers. Default: false' })),
      filter: Type.Optional(Type.String({ description: 'Regex to filter URLs (e.g. "/api/.*user")' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_network_requests', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_network_clear',
    label: 'Clear network requests',
    description: 'Clear recorded network requests',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_network_clear', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_network_state_set',
    label: 'Set network state',
    description: 'Set the browser to online or offline mode',
    parameters: Type.Object({ state: Type.String({ description: 'online or offline' }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_network_state_set', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Routes ----------

  pi.registerTool({
    name: 'browser_route',
    label: 'Mock network requests',
    description: 'Intercept and mock network requests matching a URL pattern',
    parameters: Type.Object({
      pattern: Type.String({ description: 'URL pattern to match (e.g. "**/api/users")' }),
      status: Type.Optional(Type.Number({ description: 'HTTP status code to return' })),
      body: Type.Optional(Type.String({ description: 'Response body' })),
      contentType: Type.Optional(Type.String({ description: 'Content-Type header' })),
      headers: Type.Optional(Type.Array(Type.String(), { description: 'Headers to add in "Name: Value" format' })),
      removeHeaders: Type.Optional(Type.String({ description: 'Comma-separated header names to remove' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_route', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_route_list',
    label: 'List routes',
    description: 'List all active network route mocks',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_route_list', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_unroute',
    label: 'Remove routes',
    description: 'Remove network route mocks matching a pattern, or all if no pattern given',
    parameters: Type.Object({ pattern: Type.Optional(Type.String({ description: 'URL pattern to remove' })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_unroute', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- Cookies ----------

  pi.registerTool({
    name: 'browser_cookie_list',
    label: 'List cookies',
    description: 'List all cookies, optionally filtered by domain or path',
    parameters: Type.Object({
      domain: Type.Optional(Type.String({ description: 'Filter by domain' })),
      path: Type.Optional(Type.String({ description: 'Filter by path' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_cookie_list', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_cookie_get',
    label: 'Get cookie',
    description: 'Get a specific cookie by name',
    parameters: Type.Object({ name: Type.String({ description: 'Cookie name' }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_cookie_get', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_cookie_set',
    label: 'Set cookie',
    description: 'Set a cookie',
    parameters: Type.Object({
      name: Type.String({ description: 'Cookie name' }),
      value: Type.String({ description: 'Cookie value' }),
      domain: Type.Optional(Type.String({ description: 'Cookie domain (defaults to current page domain)' })),
      path: Type.Optional(Type.String({ description: 'Cookie path' })),
      expires: Type.Optional(Type.Number({ description: 'Expiry as Unix timestamp' })),
      httpOnly: Type.Optional(Type.Boolean()),
      secure: Type.Optional(Type.Boolean()),
      sameSite: Type.Optional(Type.String({ description: 'Strict, Lax, or None' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_cookie_set', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_cookie_delete',
    label: 'Delete cookie',
    description: 'Delete a specific cookie by name',
    parameters: Type.Object({ name: Type.String({ description: 'Cookie name' }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_cookie_delete', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_cookie_clear',
    label: 'Clear cookies',
    description: 'Clear all cookies',
    parameters: Type.Object({}),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_cookie_clear', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- localStorage ----------

  for (const [name, label, desc] of [
    ['browser_localstorage_list', 'List localStorage', 'List all localStorage key-value pairs'],
    ['browser_localstorage_clear', 'Clear localStorage', 'Clear all localStorage'],
    ['browser_sessionstorage_list', 'List sessionStorage', 'List all sessionStorage key-value pairs'],
    ['browser_sessionstorage_clear', 'Clear sessionStorage', 'Clear all sessionStorage'],
  ] as const) {
    pi.registerTool({
      name, label, description: desc,
      parameters: Type.Object({}),
      async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run(name)(params as Params); return { content: r.content as any, details: r.details }; },
    });
  }

  for (const [name, label, desc, store] of [
    ['browser_localstorage_get', 'Get localStorage item', 'Get a localStorage item by key', 'localStorage'],
    ['browser_localstorage_delete', 'Delete localStorage item', 'Delete a localStorage item', 'localStorage'],
    ['browser_sessionstorage_get', 'Get sessionStorage item', 'Get a sessionStorage item by key', 'sessionStorage'],
    ['browser_sessionstorage_delete', 'Delete sessionStorage item', 'Delete a sessionStorage item', 'sessionStorage'],
  ] as const) {
    pi.registerTool({
      name, label, description: desc,
      parameters: Type.Object({ key: Type.String({ description: `${store} key` }) }),
      async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run(name)(params as Params); return { content: r.content as any, details: r.details }; },
    });
  }

  for (const [name, label, desc, store] of [
    ['browser_localstorage_set', 'Set localStorage item', 'Set a localStorage item', 'localStorage'],
    ['browser_sessionstorage_set', 'Set sessionStorage item', 'Set a sessionStorage item', 'sessionStorage'],
  ] as const) {
    pi.registerTool({
      name, label, description: desc,
      parameters: Type.Object({
        key: Type.String({ description: `${store} key` }),
        value: Type.String({ description: 'Value to set' }),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run(name)(params as Params); return { content: r.content as any, details: r.details }; },
    });
  }

  // ---------- Storage state ----------

  pi.registerTool({
    name: 'browser_storage_state',
    label: 'Save storage state',
    description: 'Save cookies and localStorage to a JSON file',
    parameters: Type.Object({ filename: Type.Optional(Type.String({ description: 'File path to save to' })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_storage_state', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  pi.registerTool({
    name: 'browser_set_storage_state',
    label: 'Restore storage state',
    description: 'Restore cookies and localStorage from a previously saved file',
    parameters: Type.Object({ filename: Type.String({ description: 'Path to storage state JSON file' }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) { const r = await run('browser_set_storage_state', ctx)(params as Params); return { content: r.content as any, details: r.details }; },
  });

  // ---------- /browser command ----------

  pi.registerCommand('browser', {
    description: 'Manage browser connection and settings: connect, launch, status, disconnect, auto-launch [on|off], tool-auto-launch [on|off], headless [on|off]',
    handler: async (args, ctx) => {
      const parts = (args ?? '').trim().split(/\s+/).filter(Boolean);
      const sub = parts[0];

      if (sub === 'auto-launch' || sub === 'tool-auto-launch' || sub === 'headless') {
        if (parts.length > 2 || (parts[1] !== undefined && parts[1] !== 'on' && parts[1] !== 'off')) {
          ctx.ui.notify(`Usage: /browser ${sub} [on|off]`, 'error');
          return;
        }
        let key: keyof BrowserSettings = 'headless';
        let label = 'Headless';
        if (sub === 'auto-launch') {
          key = 'autoLaunch';
          label = 'Auto-launch';
        } else if (sub === 'tool-auto-launch') {
          key = 'toolAutoLaunch';
          label = 'Tool auto-launch';
        }
        try {
          let config: BrowserSettings;
          if (parts[1] === undefined) {
            config = await settings.load();
          } else {
            config = await settings.update({ [key]: parts[1] === 'on' });
          }
          let value = 'off';
          if (config[key]) {
            value = 'on';
          }
          ctx.ui.notify(`${label}: ${value}\nSettings: ${settings.filename}`, 'info');
        } catch (error) {
          ctx.ui.notify(String(error), 'error');
        }
        return;
      }

      if (!sub || sub === 'status') {
        await browserOperation;
        let config: BrowserSettings;
        try {
          config = await settings.load();
        } catch (error) {
          ctx.ui.notify(String(error), 'error');
          return;
        }
        let autoLaunch = 'off';
        let toolAutoLaunch = 'off';
        let headless = 'off';
        if (config.autoLaunch) {
          autoLaunch = 'on';
        }
        if (config.toolAutoLaunch) {
          toolAutoLaunch = 'on';
        }
        if (config.headless) {
          headless = 'on';
        }
        const tabs = session.context?.tabs() ?? [];
        const tabLines = await Promise.all(
          tabs.map(async (t, i) => {
            const h = await t.headerSnapshot();
            return `  ${i}: ${h.current ? '* ' : '  '}[${h.title || 'blank'}] ${h.url}`;
          })
        );
        const msg = [
          `Browser: ${session.status()}`,
          `Auto-launch: ${autoLaunch}`,
          `Tool auto-launch: ${toolAutoLaunch}`,
          `Headless: ${headless}`,
          `Settings: ${settings.filename}`,
          ...(tabLines.length ? ['Tabs:', ...tabLines] : []),
        ].join('\n');
        ctx.ui.notify(msg, 'info');
        return;
      }

      if (sub === 'connect') {
        const portText = parts[1] ?? '9222';
        const port = Number(portText);
        if (parts.length > 2 || !/^\d+$/.test(portText) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
          ctx.ui.notify('Usage: /browser connect [port 1-65535]', 'error');
          return;
        }
        ctx.ui.notify(`Connecting to browser on port ${port}...`, 'info');
        try {
          let connection = `Connected via CDP (port ${port})`;
          await queueBrowserOperation(async () => {
            if (parts[1] === undefined && session.isConnected) {
              connection = `Already ${session.status()}`;
              return;
            }
            try {
              await session.connect({ type: 'cdp', port }, DEFAULT_CONFIG);
            } catch (error) {
              const config = await settings.load();
              if (!config.autoLaunch) {
                throw error;
              }
              ctx.ui.notify(`Could not attach on port ${port}. Launching Chromium...`, 'info');
              await session.connect({ type: 'launch', browserName: 'chromium', headless: config.headless }, DEFAULT_CONFIG);
              connection = 'Connected to launched Chromium';
            }
          });
          const tabCount = session.context?.tabs().length ?? 0;
          ctx.ui.notify(`${connection}. ${tabCount} tab(s) found.`, 'info');
        } catch (error) {
          ctx.ui.notify(`Connection failed: ${String(error)}`, 'error');
        }
        return;
      }

      if (sub === 'launch') {
        const browserName = parts[1] ?? 'chromium';
        if (browserName !== 'chromium' && browserName !== 'firefox' && browserName !== 'webkit') {
          ctx.ui.notify('Usage: /browser launch [chromium|firefox|webkit]', 'error');
          return;
        }
        ctx.ui.notify(`Launching ${browserName}...`, 'info');
        try {
          await queueBrowserOperation(async () => {
            const config = await settings.load();
            await session.connect({ type: 'launch', browserName, headless: config.headless }, DEFAULT_CONFIG);
            await recordLaunchLease(ctx);
          });
          ctx.ui.notify(`Launched ${browserName}.`, 'info');
        } catch (e: any) {
          ctx.ui.notify(`Launch failed: ${e.message}`, 'error');
        }
        return;
      }

      if (sub === 'disconnect') {
        await disconnectAndRelease();
        ctx.ui.notify('Browser disconnected.', 'info');
        return;
      }

      ctx.ui.notify(
        'Usage: /browser [connect [port] | launch [chromium|firefox|webkit] | status | disconnect | auto-launch [on|off] | tool-auto-launch [on|off] | headless [on|off]]',
        'info'
      );
    },
  });

  // Close the launched browser when the run settles: the agent's work for
  // one prompt is done (or aborted), and an open browser would only idle
  // toward its lease bound while its gpu-process burns a core on software
  // rendering. The close rides the same path as disconnect, expiry, and
  // shutdown, so the transcript snapshot lands and the next tool call
  // restores it. CDP-attached browsers are not ours to close, and
  // launchedBrowser() is false for them.
  pi.on('agent_settled', async () => {
    if (session.launchedBrowser()) {
      await disconnectAndRelease();
    }
  });

  // Clean up on session shutdown: snapshot the transcript, close the
  // browser, drop its lease, and remove this instance's process listeners
  // (the close already happened, so their crash safety is spent). Without
  // the removal, every session hosted in a shared runtime - pi-web's
  // sessiond - accumulates another exit/SIGINT/SIGTERM listener set and
  // Node warns past ten. An orphaned browser - pi killed before this hook
  // runs - is bounded by its systemd scope's runtime deadline; no timer of
  // ours ever looks for residue.
  pi.on('session_shutdown', async () => {
    await disconnectAndRelease();
    process.removeListener('exit', reapBrowser);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  });

  // Kill the launched browser when pi dies without running session_shutdown
  // (SIGTERM/SIGINT or a graceful exit mid-flight). SIGKILL of pi itself
  // cannot be caught in-process; the browser's systemd scope is the bound
  // that outlives us and stops it at its runtime deadline.
  const reapBrowser = () => {
    try { session.killProcess(); } catch { /* ignore */ }
  };
  process.on('exit', reapBrowser);
  const onSignal = (sig: NodeJS.Signals) => {
    reapBrowser();
    // Hand the signal back: if we are the only listener, remove ours so the
    // default action terminates the process; otherwise pi's own handler runs.
    process.removeListener(sig, onSignal);
    if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}
