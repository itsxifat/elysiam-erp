import { packedCounts, type PackScanOutcome } from './scan.js';

/**
 * When a customer return's inspection at the return station counts as done (D-1071).
 *
 * The owner's rule (2026-12-16): a return is "opened at the hub" only once every piece the agent
 * named is scanned back and the bag is closed. Until then the agent may still cancel the return
 * (the buyer kept the pieces, or the wrong order was named), and the unfinished inspection is
 * cancelled with it. Once it is done, only the station's Receive ends it.
 *
 * Closed means a bag was opened and no bag is being opened now: its label scanned again, closed
 * by hand, or stopped at the recording's fifteen minutes, as the station itself counts a done bag.
 *
 * Pure (invariant 11): the server asks it before a cancel.
 */
export function returnInspectionFinished(input: {
  /** What the return expects back, per SKU (the take-back's lines). */
  readonly expected: readonly { readonly skuId: string; readonly qty: number }[];
  /** Every scan of the inspection, refused ones and labels included. */
  readonly scans: readonly { readonly skuId: string | null; readonly outcome: string }[];
  /** The inspection's bag recordings: whether each one has stopped. */
  readonly recordings: readonly { readonly stopped: boolean }[];
}): boolean {
  if (input.recordings.length === 0) return false;
  if (input.recordings.some((recording) => !recording.stopped)) return false;
  const want = new Map<string, number>();
  for (const line of input.expected) {
    if (!Number.isInteger(line.qty) || line.qty < 0) {
      throw new RangeError('A return expects a whole number of pieces.');
    }
    want.set(line.skuId, (want.get(line.skuId) ?? 0) + line.qty);
  }
  const back = packedCounts(
    input.scans.map((scan) => ({ skuId: scan.skuId, outcome: scan.outcome as PackScanOutcome })),
  );
  for (const [skuId, qty] of want) {
    if ((back.get(skuId) ?? 0) < qty) return false;
  }
  return true;
}
