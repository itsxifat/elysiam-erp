/**
 * Lots (M46, D-805 to D-808): one order packed in several bags. A gift order of four boxes is
 * one order with one consignment and four lots, each with its own slip and label ("Lot 2 of
 * 4") and its own barcode. An order starts as one lot; above the brand's limit the person who
 * confirms it says how many (M52, D-941); the label printer or the packer may change it after.
 *
 * The rules, pure, for the server to judge by and the console to show with:
 *
 * - **The count** is 1 to 20 and never more than the order's pieces can fill, set while the order
 *   is confirmed and fixed once it is packed (D-944). While it is being packed it never drops below
 *   the lots already closed.
 * - **Packing** fills lot 1, then lot 2, …: each scan goes into the open lot. A lot closes
 *   with at least one piece in it and only if enough pieces are left for the lots after it to
 *   have one each. The last lot closes with Finish, which M38b's rule still decides (every piece
 *   of the order in, nothing extra). So the order is packed only when every lot is closed.
 * - **The handover** scans every lot's label; the order goes to the courier only when each of
 *   its lots has been scanned once.
 */

/** The most bags one order goes in. */
export const LOT_COUNT_MAX = 20;

/** Above how many pieces Confirm asks how many lots, until a brand chooses (D-949). */
export const LOT_ASK_ABOVE_PIECES_DEFAULT = 5;

/** The orders a lot count may be set on: confirmed, not yet packed (M52, D-944). */
const LOT_OPEN_STATUSES: readonly string[] = ['confirmed'];

/**
 * A lot's barcode value (D-806): the order number and the lot, `ELY-2610-00042-L2`. An order
 * number never ends in `-L<digits>` (its last part is the five-digit sequence), so the code
 * reads back to exactly one order and one lot.
 */
export function lotCode(orderNo: string, lot: number): string {
  if (!Number.isInteger(lot) || lot < 1 || lot > LOT_COUNT_MAX) {
    throw new RangeError(`A lot is 1 to ${String(LOT_COUNT_MAX)}.`);
  }
  return `${orderNo}-L${String(lot)}`;
}

const LOT_SUFFIX = /^(.+)-L([1-9]\d?)$/i;

/** The order code and lot a scanned lot code names, or null for any other code. */
export function parseLotCode(
  code: string,
): { readonly orderCode: string; readonly lot: number } | null {
  const match = LOT_SUFFIX.exec(code.trim());
  if (match === null) return null;
  const lot = Number(match[2]);
  const orderCode = match[1] ?? '';
  if (lot > LOT_COUNT_MAX || orderCode === '') return null;
  return { orderCode, lot };
}

export type LotCountRefusal = 'out_of_range' | 'not_open' | 'below_closed' | 'more_than_pieces';

/**
 * The most lots an order of so many pieces can go in: every lot holds a piece (D-807), so a count
 * above this could never be packed. A closed bag keeps what is in it, so only the pieces left can
 * fill the lots after it (M52, D-943).
 */
export function lotCountLimit(
  pieces: number,
  closed: { readonly lots: number; readonly pieces: number } = { lots: 0, pieces: 0 },
): number {
  return Math.max(1, Math.min(LOT_COUNT_MAX, closed.lots + pieces - closed.pieces));
}

export type ConfirmLotsVerdict = 'one_lot' | 'ask' | 'answered' | 'out_of_range';

/**
 * A person confirming an order (M52, D-941). With no answer the order is one lot, unless it has
 * more pieces than the brand's limit, when the person is asked; no limit asks nobody. An answer
 * is taken at any size, as long as it could be packed.
 */
export function judgeConfirmLots(input: {
  readonly pieces: number;
  /** The brand's limit; null asks nobody. */
  readonly askAbovePieces: number | null;
  /** What the person answered, if they were asked. */
  readonly lots: number | undefined;
}): ConfirmLotsVerdict {
  if (input.lots === undefined) {
    return input.askAbovePieces !== null && input.pieces > input.askAbovePieces ? 'ask' : 'one_lot';
  }
  if (!Number.isInteger(input.lots) || input.lots < 1 || input.lots > lotCountLimit(input.pieces)) {
    return 'out_of_range';
  }
  return 'answered';
}

/**
 * Whether an order's lot count may become `count` now. While it is being packed the count must
 * leave a lot open after the closed ones (a scan always has a bag to go in). Once it is packed it
 * is fixed: nothing checks the labels again after Pack, so a later change would send an order with
 * labels for the wrong count, or with bags left at the hub (M52, D-944). It is never more than the
 * order's pieces can fill, whoever says so (M52, D-943).
 */
export function judgeLotCount(input: {
  readonly count: number;
  readonly orderStatus: string;
  /** Lots closed at the packing station. */
  readonly closedLots: number;
  /** The order's pieces. */
  readonly pieces: number;
  /** The pieces sealed in those closed lots. */
  readonly piecesInClosedLots: number;
}): LotCountRefusal | 'ok' {
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > LOT_COUNT_MAX) {
    return 'out_of_range';
  }
  if (!LOT_OPEN_STATUSES.includes(input.orderStatus)) return 'not_open';
  if (input.closedLots > 0 && input.count <= input.closedLots) return 'below_closed';
  const closed = { lots: input.closedLots, pieces: input.piecesInClosedLots };
  if (input.count > lotCountLimit(input.pieces, closed)) return 'more_than_pieces';
  return 'ok';
}

/** The lot being filled at the station: the one after the closed ones, or null when all are. */
export function openLot(lotCount: number, closedLots: number): number | null {
  return closedLots >= lotCount ? null : closedLots + 1;
}

/**
 * Whether one more piece may go into the open lot (D-1049). Every lot after it still needs a
 * piece of its own (D-807), so the piece that would leave them fewer than one each is refused
 * before it goes in: the packer closes this lot (its label again) and the piece starts the next,
 * or makes fewer lots. Without this every piece could go into lot 1 of 2, and then lot 1 could
 * not close (`too_few_left`) and the order could not finish (`lots_open`), with no way forward
 * at the table but taking pieces back out.
 */
export function judgeLotPiece(input: {
  readonly lotCount: number;
  readonly closedLots: number;
  readonly unitsRequired: number;
  /** Pieces in the box across every lot, before this one. */
  readonly unitsPacked: number;
}): 'ok' | 'later_lots_need_pieces' {
  const open = openLot(input.lotCount, input.closedLots);
  if (open === null) return 'ok';
  const lotsAfter = input.lotCount - open;
  if (lotsAfter <= 0) return 'ok';
  const leftAfterThis = input.unitsRequired - input.unitsPacked - 1;
  return leftAfterThis < lotsAfter ? 'later_lots_need_pieces' : 'ok';
}

export type LotCloseRefusal = 'all_closed' | 'last_lot' | 'empty' | 'too_few_left';

/**
 * Whether the open lot may be closed (so the packer starts the next bag). The last lot is not
 * closed this way: Finish closes it, under M38b's whole-order rule.
 */
export function judgeLotClose(input: {
  readonly lotCount: number;
  readonly closedLots: number;
  /** Pieces in the open lot now (accepted less taken out). */
  readonly piecesInLot: number;
  readonly unitsRequired: number;
  /** Pieces in the box across every lot. */
  readonly unitsPacked: number;
}): LotCloseRefusal | 'ok' {
  if (input.closedLots >= input.lotCount) return 'all_closed';
  if (input.closedLots === input.lotCount - 1) return 'last_lot';
  if (input.piecesInLot < 1) return 'empty';
  // Every lot still to fill needs a piece of its own.
  const lotsAfter = input.lotCount - input.closedLots - 1;
  if (input.unitsRequired - input.unitsPacked < lotsAfter) return 'too_few_left';
  return 'ok';
}

export type LotFinishRefusal = 'lots_open' | 'empty';

/**
 * Whether Finish may close the last lot (D-807). One lot is M38b's order and has no rule of
 * its own; with several, every lot but the last must be closed and the last must hold a piece.
 */
export function judgeLotFinish(input: {
  readonly lotCount: number;
  readonly closedLots: number;
  readonly piecesInLot: number;
}): LotFinishRefusal | 'ok' {
  if (input.lotCount <= 1) return 'ok';
  if (input.closedLots < input.lotCount - 1) return 'lots_open';
  if (input.piecesInLot < 1) return 'empty';
  return 'ok';
}

/**
 * Whether an order's lots let it be packed now (D-1050), asked by every Pack: the order page's,
 * the bulk one and the station's own Finish. An order in several lots that the packing station
 * has started is packed there, lot by lot, and only when every lot is closed: the station's Finish
 * closes the last one before it packs. A Pack from anywhere else in the middle would leave the
 * station's lots half done for good: the station refuses every scan of a packed order, the count
 * is fixed once packed (D-944), and the handover still waits for a label of every lot (D-808).
 * One lot, or an order the station never started, is packed from anywhere, as before.
 */
export function judgePackLots(input: {
  readonly lotCount: number;
  /** The order's open session at the station, if it has started (a lot's label or a piece). */
  readonly station: { readonly closedLots: number } | null;
}): 'ok' | 'being_packed' {
  if (input.lotCount <= 1 || input.station === null) return 'ok';
  return input.station.closedLots >= input.lotCount ? 'ok' : 'being_packed';
}

/** Pieces per lot from the station's scans (accepted adds one, removed takes one away). */
export function piecesByLot(
  scans: readonly { readonly lot: number; readonly outcome: string }[],
): Map<number, number> {
  const counts = new Map<number, number>();
  for (const scan of scans) {
    if (scan.outcome === 'accepted') counts.set(scan.lot, (counts.get(scan.lot) ?? 0) + 1);
    if (scan.outcome === 'removed') counts.set(scan.lot, (counts.get(scan.lot) ?? 0) - 1);
  }
  return counts;
}

/**
 * What each lot holds, from the station's scans: lot, then SKU, then pieces (accepted adds one,
 * removed takes one away). What the order page shows bag by bag, and what fills a partial delivery
 * from the lots that were delivered (M53, D-948).
 */
export function lotContents(
  scans: readonly {
    readonly lot: number;
    readonly skuId: string | null;
    readonly outcome: string;
  }[],
): Map<number, Map<string, number>> {
  const contents = new Map<number, Map<string, number>>();
  for (const scan of scans) {
    if (scan.skuId === null) continue;
    const change = scan.outcome === 'accepted' ? 1 : scan.outcome === 'removed' ? -1 : 0;
    if (change === 0) continue;
    const lot = contents.get(scan.lot) ?? new Map<string, number>();
    const pieces = (lot.get(scan.skuId) ?? 0) + change;
    if (pieces > 0) lot.set(scan.skuId, pieces);
    else lot.delete(scan.skuId);
    contents.set(scan.lot, lot);
  }
  return contents;
}

/**
 * What a partial delivery delivered, from the lots that were (M53, D-948): each line's quantity is
 * what the chosen lots hold of it, never more than the order has. The person can still change them.
 */
export function deliveredFromLots(
  lots: readonly {
    readonly lot: number;
    readonly items?: readonly { readonly skuId: string; readonly qty: number }[];
  }[],
  chosen: ReadonlySet<number>,
  lines: readonly { readonly skuId: string; readonly qty: number }[],
): Map<string, number> {
  const inChosen = new Map<string, number>();
  for (const lot of lots) {
    if (!chosen.has(lot.lot)) continue;
    for (const item of lot.items ?? []) {
      inChosen.set(item.skuId, (inChosen.get(item.skuId) ?? 0) + item.qty);
    }
  }
  return new Map(
    lines.map((line) => [line.skuId, Math.min(inChosen.get(line.skuId) ?? 0, line.qty)]),
  );
}

export type HandoverScanOutcome = 'accepted' | 'already' | 'no_such_lot';

/** One label scanned at the handover. */
export function judgeHandoverScan(input: {
  readonly lotCount: number;
  readonly scanned: ReadonlySet<number>;
  readonly lot: number;
}): HandoverScanOutcome {
  if (!Number.isInteger(input.lot) || input.lot < 1 || input.lot > input.lotCount) {
    return 'no_such_lot';
  }
  return input.scanned.has(input.lot) ? 'already' : 'accepted';
}

/** The lots not scanned yet, in order. Empty means the order may go. */
export function handoverMissing(input: {
  readonly lotCount: number;
  readonly scanned: ReadonlySet<number>;
}): number[] {
  const missing: number[] = [];
  for (let lot = 1; lot <= input.lotCount; lot += 1) {
    if (!input.scanned.has(lot)) missing.push(lot);
  }
  return missing;
}

export function handoverComplete(input: {
  readonly lotCount: number;
  readonly scanned: ReadonlySet<number>;
}): boolean {
  return handoverMissing(input).length === 0;
}
