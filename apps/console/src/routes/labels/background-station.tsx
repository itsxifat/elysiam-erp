import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { playTone } from '../../alive/tones.js';
import { ApiError } from '../../api.js';
import '../../i18n/labels.js';
import { useT } from '../../i18n/locale.js';
import { useRealtime } from '../../realtime/use-realtime.js';
import {
  stationJobs,
  stationPicture,
  stationResult,
  type PrintJob,
  type StationPicture,
} from './api.js';
import { useBrandBinding, useTerminalCheckIn } from './terminal-binding.js';

/**
 * The print station, wherever the console is open on a label computer (D-900).
 *
 * D-816 printed a browser printer's jobs only while Labels → Print station was the page on
 * screen, while the computer's check-in, which any Labels or Packaging page sent, made the
 * printer read Online. So the printer looked connected and every job, the test print among them,
 * waited Queued for a page nobody had open. Now the work dock mounts this on every page of a
 * computer bound to a label terminal: it checks in and prints from wherever the person is, and
 * Online means the jobs print.
 *
 * D-1051: the tab in front prints. D-900 let one tab hold the terminal's lock for as long as it
 * was open and print from there, in front or not. Chrome's `print()` in a tab in the background
 * returns at once and then freezes that whole page until someone brings the tab forward and
 * answers the dialog it is holding: the labels it had claimed stayed Sending, and since the
 * frozen tab kept the lock, every print after them stayed Waiting (Elysiam, 2026-11-28: fourteen
 * labels claimed at 10:05 by a tab in the background since 09:02, its polling silent for seven
 * minutes after). Now every tab runs the loop and a print takes the lock only for itself
 * (`withStationLock`, never waited on), so a tab in front prints and a tab behind never does,
 * unless this computer prints without a dialog (`--kiosk-printing`, learnt from its last print,
 * `printsSilently`): then nobody has a dialog to answer and printing from behind is safe. A tab
 * that finds the lock held says so: another tab is printing, or its dialog is open.
 *
 * D-976: the jobs waiting on one printer print together, in one print call and so one dialog, as
 * pages of one HTML document: each job's page fetched as a black-and-white picture at the
 * printer's dots. D-816 printed each job's PDF from the frame, and Chrome's `print()` of a PDF
 * returns before its dialog closes: the station marked the job printed, loaded the next PDF into
 * the same frame and so closed the dialog it had just opened, job after job ("it opens and shuts,
 * and the log says every label printed"). The station waits for the frame's `afterprint` before
 * it says printed. Every step before the print has a time limit (D-1051), so no picture or
 * answer that never comes can hold the station.
 */

export interface StationState {
  /**
   * `here`: this tab prints; `elsewhere`: another tab of this browser holds the print (it is
   * printing, or its print dialog is open); `behind`: this tab is in the background and Chrome
   * asks before printing here, so a tab in front prints; `off`: no station.
   */
  readonly role: 'here' | 'elsewhere' | 'behind' | 'off';
  /** Every tab of this browser at once (D-1051): kept in local storage. */
  readonly paused: boolean;
  readonly busy: string | null;
  /** The jobs in the print under way (D-976): one dialog for all of them. */
  readonly batch: readonly string[];
  readonly last: PrintJob | null;
  readonly failure: string | null;
  /** The last print waited on a dialog: Chrome is not printing silently (`--kiosk-printing`). */
  readonly dialog: boolean;
}

const PAUSED_KEY = 'erp.print-station.paused';
const SILENT_KEY = 'erp.print-station.silent';

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage refused (a private window's quota): this tab still keeps it in memory.
  }
}

let current: StationState = {
  role: 'off',
  paused: typeof window === 'undefined' ? false : readStored(PAUSED_KEY) === '1',
  busy: null,
  batch: [],
  last: null,
  failure: null,
  dialog: false,
};
const listeners = new Set<() => void>();

function update(patch: Partial<StationState>): void {
  current = { ...current, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Pause and Resume in one tab reach every tab of this browser.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === PAUSED_KEY) update({ paused: event.newValue === '1' });
  });
}

export function useStationState(): StationState {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );
}

export function setStationPaused(paused: boolean): void {
  writeStored(PAUSED_KEY, paused ? '1' : null);
  update({ paused });
}

/**
 * This computer's last print came out without a dialog (Chrome started with `--kiosk-printing`):
 * a tab in the background may print, since nobody has to answer anything (D-1051). Learnt from
 * every print, so a Chrome started without the flag again is caught by its next print.
 */
export function printsSilently(): boolean {
  return readStored(SILENT_KEY) === '1';
}

/** A tab may print now: it is in front, or this computer prints without a dialog. */
export function mayPrintNow(): boolean {
  return document.visibilityState !== 'hidden' || printsSilently();
}

function usePageVisible(): boolean {
  return useSyncExternalStore(
    (listener) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
    () => document.visibilityState !== 'hidden',
    () => true,
  );
}

/**
 * A print that took this long waited on a person: Chrome showed its dialog. With
 * `--kiosk-printing` it is over at once.
 */
export const PRINT_DIALOG_MS = 1500;

/** One page of a print: a job's picture, its paper, and how many times it goes in. */
export interface SheetPage {
  readonly url: string;
  readonly widthUm: number;
  readonly heightUm: number;
  readonly copies: number;
}

/**
 * The longest the station waits for Chrome to say a print is over (`afterprint`) once its print
 * call returned. A dialog freezes the page until it closes, so this is only for a browser that
 * neither freezes nor tells; long enough that a person still choosing a printer is never cut off.
 */
export const AFTERPRINT_WAIT_MS = 5 * 60_000;

/** The longest a label's picture may take to draw in the print frame (D-1051). */
export const PICTURE_DRAW_MS = 20_000;

/** The print was not started: the tab went behind before it (D-1051). Its jobs wait. */
export class NotPrintedNow extends Error {
  constructor() {
    super('The tab went to the background before the print.');
    this.name = 'NotPrintedNow';
  }
}

const mm = (micrometres: number) => `${String(Math.round(micrometres) / 1000)}mm`;

/**
 * The print's document: every page its picture, the size of the paper, a copy a page. The
 * pictures are drawn a pixel to a dot, never smoothed. The page box is a hair shorter than the
 * paper so a rounding never spills a blank page after each label.
 */
export function sheetHtml(pages: readonly SheetPage[]): string {
  const first = pages[0];
  if (first === undefined) throw new Error('Nothing to print.');
  const width = mm(first.widthUm);
  const height = mm(first.heightUm);
  const sheets = pages
    .flatMap((page) =>
      Array.from(
        { length: Math.max(1, page.copies) },
        () => `<div class="page"><img src="${page.url}" alt="" /></div>`,
      ),
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Labels</title><style>
@page { size: ${width} ${height}; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
.page { width: ${width}; height: calc(${height} - 0.3mm); overflow: hidden; break-after: page; }
.page:last-child { break-after: auto; }
.page img { display: block; width: ${width}; height: ${height}; image-rendering: pixelated; }
</style></head><body>${sheets}</body></html>`;
}

/**
 * A picture in the frame is drawn, or it never will be. The frame's `load` comes after every
 * picture loaded or failed, so one already `complete` with no width failed: waiting on its
 * events, as D-976 did, waited for ever (D-1051).
 */
export function pictureDrawn(image: HTMLImageElement, limitMs = PICTURE_DRAW_MS): Promise<void> {
  const broken = () => new Error('A label’s picture did not load to print.');
  if (image.complete) return image.naturalWidth > 0 ? Promise.resolve() : Promise.reject(broken());
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(broken()), limitMs);
    image.onload = () => {
      window.clearTimeout(timer);
      resolve();
    };
    image.onerror = () => {
      window.clearTimeout(timer);
      reject(broken());
    };
  });
}

/**
 * Print pages from the hidden frame in one print call, so in one dialog, and resolve only once
 * the browser says the print is over: its `print()` returned and the frame's `afterprint` came.
 * Nothing loads into the frame again before then (D-976). `mayPrint` is asked once more just
 * before the call: a tab that went behind meanwhile does not print (D-1051).
 */
export async function printSheet(
  frame: HTMLIFrameElement,
  pages: readonly SheetPage[],
  mayPrint: () => boolean = () => true,
): Promise<{ readonly dialog: boolean }> {
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('The page did not load to print.')),
      20_000,
    );
    // Only this document's load: the frame emptied after the last print may still be loading.
    frame.onload = () => {
      if (frame.contentDocument?.querySelector('.page') == null) return;
      window.clearTimeout(timer);
      frame.onload = null;
      resolve();
    };
    frame.srcdoc = sheetHtml(pages);
  });
  const target = frame.contentWindow;
  if (target === null) throw new Error('The print frame is gone.');
  // Every picture drawn before the print, or Chrome prints the pages blank.
  await Promise.all(
    Array.from(frame.contentDocument?.images ?? []).map((image) => pictureDrawn(image)),
  );
  if (!mayPrint()) throw new NotPrintedNow();
  // The frame is focused to print and the person's field gets the focus back at once: this
  // runs on any page, and a scan typed into the hidden frame would be lost (D-900's review).
  const active = document.activeElement;
  const previous = active instanceof HTMLElement && active !== document.body ? active : null;
  let over = false;
  let finish: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const onAfterPrint = () => {
    over = true;
    finish();
  };
  target.addEventListener('afterprint', onAfterPrint);
  const started = Date.now();
  try {
    target.focus();
    target.print();
    if (!over) {
      let timer = 0;
      await Promise.race([
        ended,
        new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, AFTERPRINT_WAIT_MS);
        }),
      ]);
      window.clearTimeout(timer);
    }
  } finally {
    target.removeEventListener('afterprint', onAfterPrint);
    previous?.focus({ preventScroll: true });
  }
  return { dialog: Date.now() - started > PRINT_DIALOG_MS };
}

/**
 * Run `work` holding the browser's lock `name` if no other tab of this browser holds it, so one
 * tab prints at a time (D-900), and never wait for it (D-1051): a tab frozen by a print dialog
 * holds it until that dialog is answered, and a tab waiting on it would wait as long. Resolves
 * false, without running `work`, while another tab holds it. A browser with no Web Locks (none
 * the console supports, and a test's DOM) runs it.
 */
export async function withStationLock(name: string, work: () => Promise<void>): Promise<boolean> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (locks === undefined) {
    await work();
    return true;
  }
  return locks.request(name, { ifAvailable: true }, async (lock) => {
    if (lock === null) return false;
    await work();
    return true;
  });
}

/** Mounted by the work dock on a computer bound to a label terminal (D-900), in every tab. */
export function BackgroundPrintStation() {
  const binding = useBrandBinding();
  // The check-in from every page: the printer is Online exactly while this prints.
  useTerminalCheckIn();
  const label = binding?.kind === 'label';
  useEffect(() => {
    if (!label) update({ role: 'off' });
  }, [label]);
  if (!label) return null;
  return <StationLoop terminalId={binding.terminalId} token={binding.token} />;
}

/** A job whose print failed is tried again after this long, not at once (D-900's review). */
const RETRY_AFTER_MS = 30_000;

/** The most labels in one print (one dialog); the rest go in the next (D-976). */
export const BATCH_MAX = 50;

/** Pictures asked for at once: each is a render on the server. */
const FETCH_AT_ONCE = 4;

/** The longest one picture may take to arrive, its bytes included (D-1051). */
const PICTURE_FETCH_MS = 30_000;

/** `run` over every item, at most `size` at a time, the results in the items' order. */
export async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += size) {
    results.push(...(await Promise.all(items.slice(at, at + size).map(run))));
  }
  return results;
}

/**
 * The jobs this tab prints next: waiting, or this computer's own being sent that this tab has
 * not started (a tab closed, reloaded or frozen mid-print left it; the lock says no tab is
 * printing it now). A job this tab started and the server still lists as being sent is never
 * started again by it: its word did not reach the server, and printing it again would print it
 * twice. One printer a print: one dialog goes to one printer (D-976).
 */
export function nextBatch(
  items: readonly PrintJob[],
  started: ReadonlySet<string>,
): readonly PrintJob[] {
  const ready = items.filter(
    (job) => job.state === 'queued' || (job.state === 'sending' && !started.has(job.id)),
  );
  const head = ready[0];
  if (head === undefined) return [];
  return ready.filter((job) => job.printer.id === head.printer.id).slice(0, BATCH_MAX);
}

/** The station's word on a job, said again after a moment when it did not reach the server. */
async function tell(jobId: string, result: 'printed' | 'failed', error?: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await stationResult(jobId, result, error);
      return true;
    } catch (cause) {
      // The server answered no (finished, cancelled, not this computer's): saying it again won't help.
      if (cause instanceof ApiError && cause.status < 500) return false;
      if (attempt >= 3) return false;
      await new Promise((resolve) => window.setTimeout(resolve, attempt * 2000));
    }
  }
}

function StationLoop({
  terminalId,
  token,
}: {
  readonly terminalId: string;
  readonly token: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const frame = useRef<HTMLIFrameElement>(null);
  const { paused } = useStationState();
  const visible = usePageVisible();
  const silent = printsSilently();
  const able = visible || silent;
  /*
   * The jobs this tab has started: never started again while the server still lists them as
   * being sent, so a job whose word did not reach the server is not printed twice, and a job the
   * server refuses is not asked for in a loop. A job leaves this set when the server stops
   * listing it (printed, failed, cancelled); one put back by Print again is waiting, so it
   * prints; one that failed here is tried again after `RETRY_AFTER_MS`.
   */
  const started = useRef(new Set<string>());
  // One print at a time in this tab; the lock keeps the other tabs out (D-1051).
  const running = useRef(false);
  // Bumped when the next print may start: a print finished, or a failed job may be tried again.
  const [round, setRound] = useState(0);
  const queryKey = ['labels', 'station', token] as const;
  const jobs = useQuery({
    queryKey,
    queryFn: stationJobs,
    refetchInterval: 15_000,
    // A tab behind asks only on a computer that prints silently: it will not print otherwise.
    refetchIntervalInBackground: silent,
    retry: false,
  });
  useEffect(() => {
    if (jobs.data === undefined) return;
    const listed = new Set(jobs.data.items.map((job) => job.id));
    for (const id of started.current) if (!listed.has(id)) started.current.delete(id);
  }, [jobs.data]);
  const onEvent = useCallback(
    (_name: string, payload: unknown) => {
      const event = payload as { terminalId?: unknown; state?: unknown } | null;
      if (event?.terminalId === terminalId && event?.state === 'queued') {
        void queryClient.invalidateQueries({ queryKey: ['labels', 'station'] });
      }
    },
    [terminalId, queryClient],
  );
  useRealtime({ events: ['labels.job_changed'], onEvent });

  useEffect(() => {
    if (current.busy === null) update({ role: able ? 'here' : 'behind' });
  }, [able]);

  // Nothing prints here any more once this loop is gone (a sign-out, another brand).
  useEffect(() => () => update({ busy: null, batch: [], role: 'off' }), []);

  useEffect(() => {
    // A ref, not this render's copy: React's development double effects see the print started.
    if (paused || !able || running.current || frame.current === null) return;
    if (nextBatch(jobs.data?.items ?? [], started.current).length === 0) return;
    running.current = true;
    const target = frame.current;

    const failedOne = async (job: PrintJob, error: unknown) => {
      const message = error instanceof Error ? error.message : t('lb.failed');
      update({ failure: message });
      await tell(job.id, 'failed', message);
      window.setTimeout(() => {
        started.current.delete(job.id);
        setRound((count) => count + 1);
      }, RETRY_AFTER_MS);
    };

    /** One print: the fresh list, its next batch, the pictures, the print, the word. */
    const print = async (): Promise<boolean> => {
      // The list now, not the one from before the lock: another tab may have just printed it.
      const fresh = await stationJobs();
      queryClient.setQueryData(queryKey, fresh);
      if (current.paused || !mayPrintNow()) return false;
      const batch = nextBatch(fresh.items, started.current);
      const head = batch[0];
      if (head === undefined) return false;
      for (const job of batch) started.current.add(job.id);
      update({ busy: head.id, batch: batch.map((job) => job.id), failure: null, role: 'here' });
      const urls: string[] = [];
      try {
        // Each job's picture (fetching it claims the job for this computer), a few at a time.
        const fetched = await inBatches(batch, FETCH_AT_ONCE, async (job) => {
          try {
            return { job, picture: await stationPicture(job.id, PICTURE_FETCH_MS) };
          } catch (error) {
            await failedOne(job, error);
            return null;
          }
        });
        const ok = fetched.filter(
          (entry): entry is { job: PrintJob; picture: StationPicture } => entry !== null,
        );
        if (ok.length < batch.length) playTone('error');
        if (ok.length === 0) return true;
        const pages = ok.map(({ job, picture }) => {
          const url = URL.createObjectURL(picture.blob);
          urls.push(url);
          return {
            url,
            widthUm: picture.widthUm,
            heightUm: picture.heightUm,
            copies: job.copies,
          };
        });
        let printed: { readonly dialog: boolean };
        try {
          printed = await printSheet(target, pages, mayPrintNow);
        } catch (error) {
          if (error instanceof NotPrintedNow) {
            // Claimed but not printed: a tab in front prints them, or this one when it is again.
            for (const { job } of ok) started.current.delete(job.id);
            update({ role: 'behind' });
            return false;
          }
          playTone('error');
          for (const { job } of ok) await failedOne(job, error);
          return true;
        }
        writeStored(SILENT_KEY, printed.dialog ? '0' : '1');
        await Promise.all(ok.map(({ job }) => tell(job.id, 'printed')));
        update({ last: ok[ok.length - 1]?.job ?? null, dialog: printed.dialog });
        playTone('sent');
        return true;
      } finally {
        // Out of the frame before the pictures go, so a late print never reads a revoked one.
        target.srcdoc = '';
        for (const url of urls) URL.revokeObjectURL(url);
        update({ busy: null, batch: [] });
      }
    };

    void (async () => {
      let printedSome = false;
      try {
        const ours = await withStationLock(`erp.print-station:${terminalId}`, async () => {
          printedSome = await print();
        });
        // Held by another tab: it is printing, or its dialog is open. The next look tries again.
        if (!ours) update({ role: 'elsewhere' });
      } catch {
        // The list could not be read (the network, a session that ended): the next look tries
        // again, and nothing was claimed.
      } finally {
        running.current = false;
        if (printedSome) {
          // The fresh list, then the next print.
          await queryClient.invalidateQueries({ queryKey: ['labels'] });
          setRound((count) => count + 1);
        }
      }
    })();
    // `dataUpdatedAt`, not `data`: a list unchanged since the last look is the same object, and a
    // tab that found the lock held must look again when it is let go.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, able, jobs.dataUpdatedAt, round, queryClient, t, terminalId]);

  // The frame the labels print from: off-screen, never shown.
  return (
    <iframe
      ref={frame}
      title={t('lb.station.title')}
      aria-hidden="true"
      tabIndex={-1}
      className="pointer-events-none fixed size-1 opacity-0"
    />
  );
}
