import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LocaleProvider } from '../../i18n/locale.js';
import type * as Api from './api.js';
import type { PrintJob } from './api.js';

vi.mock('../../env.js', () => ({ env: { VITE_API_URL: 'http://api.test' } }));

const station = vi.hoisted(() => ({
  jobs: [] as PrintJob[],
  jobsAsked: 0,
  pictures: [] as string[],
}));

// The server, the binding, the realtime socket and the tones are stand-ins: the loop is tested.
vi.mock('./api.js', async (original) => ({
  ...(await original<typeof Api>()),
  stationJobs: vi.fn(() => {
    station.jobsAsked += 1;
    return Promise.resolve({ terminal: { id: 't1', name: 'Terminal 1' }, items: station.jobs });
  }),
  // A picture that never comes: the print under way stays under way while the test looks.
  stationPicture: vi.fn((jobId: string) => {
    station.pictures.push(jobId);
    return new Promise(() => undefined);
  }),
  stationResult: vi.fn(() => Promise.resolve({})),
}));
vi.mock('./terminal-binding.js', () => ({
  useBrandBinding: () => ({ kind: 'label', terminalId: 't1', terminalName: 'T1', token: 'tok' }),
  useTerminalCheckIn: () => undefined,
}));
vi.mock('../../realtime/use-realtime.js', () => ({ useRealtime: () => undefined }));
vi.mock('../../alive/tones.js', () => ({ playTone: () => undefined }));

const {
  BackgroundPrintStation,
  BATCH_MAX,
  NotPrintedNow,
  PRINT_DIALOG_MS,
  inBatches,
  mayPrintNow,
  nextBatch,
  pictureDrawn,
  printSheet,
  sheetHtml,
  useStationState,
  withStationLock,
} = await import('./background-station.js');

/**
 * D-1051: Chrome's `print()` in a tab in the background returns at once and then freezes the
 * whole page until someone brings the tab forward and answers its dialog. D-900's station held
 * the terminal's lock in one tab for as long as it was open, in front or not: its labels stayed
 * Sending and, the lock still held, every print after them stayed Waiting. Now the tab in front
 * prints (or any tab, on a computer that prints without a dialog), a print takes the lock only
 * for itself and never waits for it, and nothing before the print can wait for ever.
 */

type Work = (lock: object | null) => Promise<unknown>;

/** Web Locks as Chrome has them, for `ifAvailable` requests: granted now, or null. */
function fakeLocks() {
  const held = new Set<string>();
  return {
    held,
    async request(name: string, options: { ifAvailable?: boolean }, work: Work) {
      if (held.has(name)) {
        if (options.ifAvailable === true) return work(null);
        throw new Error('the station never waits for the lock');
      }
      held.add(name);
      try {
        return await work({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

let locks: ReturnType<typeof fakeLocks>;
let visibility: DocumentVisibilityState;

function job(id: string, overrides: Partial<PrintJob> = {}): PrintJob {
  return {
    id,
    orderId: `order-${id}`,
    orderNo: `EL-${id}`,
    document: 'label',
    lot: 1,
    lotCount: 1,
    printer: { id: 'p1', name: 'Label printer', connection: 'browser' },
    terminal: { id: 't1', name: 'Terminal 1' },
    source: 'manual',
    reason: null,
    requestedBy: null,
    confirmedBy: null,
    copies: 1,
    consignmentNo: null,
    state: 'queued',
    attempts: 0,
    lastError: null,
    createdAt: '2026-11-28T10:05:06.000Z',
    sendingAt: null,
    printedAt: null,
    failedAt: null,
    ...overrides,
  };
}

function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  locks = fakeLocks();
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  window.localStorage.clear();
  station.jobs = [];
  station.jobsAsked = 0;
  station.pictures = [];
});

afterEach(() => vi.restoreAllMocks());

describe('the print station’s lock (D-1051)', () => {
  it('lets one tab print at a time, and a tab that finds it held never waits for it', async () => {
    let release: () => void = () => undefined;
    const first = withStationLock(
      'erp.print-station:t1',
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    let ranSecond = false;
    const second = await withStationLock('erp.print-station:t1', () => {
      ranSecond = true;
      return Promise.resolve();
    });
    expect(second).toBe(false);
    expect(ranSecond).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(await withStationLock('erp.print-station:t1', () => Promise.resolve())).toBe(true);
  });

  it('keeps another terminal’s lock apart', async () => {
    let release: () => void = () => undefined;
    const one = withStationLock(
      'erp.print-station:t1',
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    expect(await withStationLock('erp.print-station:t2', () => Promise.resolve())).toBe(true);
    release();
    await one;
  });
});

describe('which tab prints (D-1051)', () => {
  it('a tab in front prints; a tab behind does not, since Chrome would freeze it', () => {
    expect(mayPrintNow()).toBe(true);
    visibility = 'hidden';
    expect(mayPrintNow()).toBe(false);
  });

  it('a tab behind prints on a computer whose last print needed no dialog (--kiosk-printing)', () => {
    visibility = 'hidden';
    window.localStorage.setItem('erp.print-station.silent', '1');
    expect(mayPrintNow()).toBe(true);
    window.localStorage.setItem('erp.print-station.silent', '0');
    expect(mayPrintNow()).toBe(false);
  });
});

describe('the next print (D-976, D-1051)', () => {
  it('takes the waiting jobs and this computer’s own left being sent, one printer a print', () => {
    const items = [
      job('a'),
      job('b', { state: 'sending', sendingAt: '2026-11-28T10:05:07.000Z' }),
      job('c', { printer: { id: 'p2', name: 'Other', connection: 'browser' } }),
      job('d'),
    ];
    expect(nextBatch(items, new Set()).map((one) => one.id)).toEqual(['a', 'b', 'd']);
  });

  it('never starts again a job this tab started that is still being sent: it would print twice', () => {
    const items = [job('a', { state: 'sending' }), job('b')];
    expect(nextBatch(items, new Set(['a'])).map((one) => one.id)).toEqual(['b']);
  });

  it('prints a job this tab started once Print again put it back', () => {
    expect(nextBatch([job('a')], new Set(['a'])).map((one) => one.id)).toEqual(['a']);
  });

  it('puts at most BATCH_MAX labels in one print', () => {
    const items = Array.from({ length: BATCH_MAX + 5 }, (_, at) => job(String(at)));
    expect(nextBatch(items, new Set())).toHaveLength(BATCH_MAX);
  });
});

describe('the station in a tab (D-1051)', () => {
  let roots: Root[] = [];

  afterEach(() => {
    for (const root of roots) act(() => root.unmount());
    roots = [];
  });

  async function mountStation(): Promise<{ role: () => string }> {
    let role = '';
    function Role() {
      role = useStationState().role;
      return null;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    roots.push(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <LocaleProvider>
            <BackgroundPrintStation />
            <Role />
          </LocaleProvider>
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return { role: () => role };
  }

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  it('prints from the tab in front: it claims the waiting labels', async () => {
    station.jobs = [job('a'), job('b')];
    const tab = await mountStation();
    await vi.waitFor(() => expect(station.pictures).toEqual(['a', 'b']));
    expect(tab.role()).toBe('here');
  });

  it('a tab behind claims nothing, so no label is left Sending in a frozen tab', async () => {
    visibility = 'hidden';
    station.jobs = [job('a')];
    const tab = await mountStation();
    await settle();
    expect(station.pictures).toEqual([]);
    expect(tab.role()).toBe('behind');

    // Brought forward, it prints them.
    await act(async () => {
      setVisibility('visible');
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await vi.waitFor(() => expect(station.pictures).toEqual(['a']));
  });

  it('a tab that finds another tab holding the print says so and claims nothing', async () => {
    locks.held.add('erp.print-station:t1');
    station.jobs = [job('a')];
    const tab = await mountStation();
    await vi.waitFor(() => expect(tab.role()).toBe('elsewhere'));
    expect(station.pictures).toEqual([]);
  });

  it('a paused station claims nothing, in every tab', async () => {
    window.localStorage.setItem('erp.print-station.paused', '1');
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'erp.print-station.paused', newValue: '1' }),
    );
    station.jobs = [job('a')];
    await mountStation();
    await settle();
    expect(station.pictures).toEqual([]);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'erp.print-station.paused', newValue: null }),
    );
  });
});

describe('printing the waiting labels (D-976)', () => {
  const LABEL = { widthUm: 101_600, heightUm: 152_400 } as const;
  const pages = (count: number, copies = 1) =>
    Array.from({ length: count }, (_, at) => ({
      url: `blob:label-${String(at)}`,
      ...LABEL,
      copies,
    }));

  /**
   * A frame like Chrome's: `blocking` prints the way an HTML page's print does, the call
   * returning when the dialog closes (after `printMs`), `afterprint` fired before it returns;
   * otherwise the call returns at once and `afterprint` comes `printMs` later, the way Chrome's
   * print of a PDF in a frame behaved (D-816).
   */
  function frameLike({
    printMs,
    blocking,
    images = [],
  }: {
    printMs: number;
    blocking: boolean;
    images?: Partial<HTMLImageElement>[];
  }) {
    let clock = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const prints: string[] = [];
    const loaded: string[] = [];
    const view = new EventTarget() as EventTarget & { focus: () => void; print: () => void };
    let html = '';
    view.focus = () => undefined;
    view.print = () => {
      prints.push(html);
      if (blocking) {
        clock += printMs;
        view.dispatchEvent(new Event('afterprint'));
      } else {
        setTimeout(() => {
          clock += printMs;
          view.dispatchEvent(new Event('afterprint'));
        }, 300);
      }
    };
    const frame = {
      onload: null as (() => void) | null,
      set srcdoc(value: string) {
        html = value;
        loaded.push(value);
        setTimeout(() => this.onload?.(), 0);
      },
      get contentDocument() {
        return {
          querySelector: (selector: string) =>
            selector === '.page' && html.includes('class="page"') ? {} : null,
          images,
        };
      },
      contentWindow: view,
    };
    return { frame: frame as unknown as HTMLIFrameElement, prints, loaded };
  }

  it('prints every waiting label in one print call, so one dialog, a page a copy', async () => {
    const { frame, prints } = frameLike({ printMs: 20, blocking: true });
    await printSheet(frame, pages(6, 2));
    expect(prints).toHaveLength(1);
    expect(prints[0]?.match(/class="page"/g)).toHaveLength(12);
    for (let at = 0; at < 6; at += 1) expect(prints[0]).toContain(`blob:label-${String(at)}`);
  });

  it('is not over until Chrome says the print is: a print call that returns at once is waited on', async () => {
    const { frame, prints } = frameLike({ printMs: PRINT_DIALOG_MS + 500, blocking: false });
    let done = false;
    const printing = printSheet(frame, pages(3)).then((result) => {
      done = true;
      return result;
    });
    await vi.waitFor(() => expect(prints).toHaveLength(1), { interval: 10 });
    // print() has returned; the dialog is still open, so the labels are not printed yet.
    expect(done).toBe(false);
    const printed = await printing;
    expect(printed.dialog).toBe(true);
  });

  it('says nothing of a dialog when Chrome prints silently (--kiosk-printing)', async () => {
    const { frame } = frameLike({ printMs: 20, blocking: true });
    expect((await printSheet(frame, pages(1))).dialog).toBe(false);
  });

  it('does not print once the tab went behind before the call (D-1051)', async () => {
    const { frame, prints } = frameLike({ printMs: 20, blocking: true });
    await expect(printSheet(frame, pages(2), () => false)).rejects.toBeInstanceOf(NotPrintedNow);
    expect(prints).toHaveLength(0);
  });

  it('fails a picture that did not load, instead of waiting for it for ever (D-1051)', async () => {
    const broken = { complete: true, naturalWidth: 0 };
    const { frame, prints } = frameLike({ printMs: 20, blocking: true, images: [broken] });
    await expect(printSheet(frame, pages(1))).rejects.toThrow('did not load');
    expect(prints).toHaveLength(0);
  });

  it('gives a picture that never finishes loading a time limit (D-1051)', async () => {
    const stalled = { complete: false, naturalWidth: 0 } as HTMLImageElement;
    await expect(pictureDrawn(stalled, 10)).rejects.toThrow('did not load');
    const drawn = { complete: true, naturalWidth: 812 } as HTMLImageElement;
    await expect(pictureDrawn(drawn, 10)).resolves.toBeUndefined();
  });

  it('lays each picture out at the paper’s size, a pixel a dot, no blank page between labels', () => {
    const html = sheetHtml(pages(2));
    expect(html).toContain('@page { size: 101.6mm 152.4mm; margin: 0; }');
    expect(html).toContain('image-rendering: pixelated');
    expect(html).toContain('height: calc(152.4mm - 0.3mm)');
    expect(html).toContain('.page:last-child { break-after: auto; }');
    expect(() => sheetHtml([])).toThrow();
  });

  it('asks for the pictures a few at a time, in order', async () => {
    let running = 0;
    let most = 0;
    const results = await inBatches([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      return n * 10;
    });
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(most).toBe(4);
  });
});
