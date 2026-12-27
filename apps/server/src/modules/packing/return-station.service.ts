import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type ErrorCode,
  type PackingRemovalInput,
  type PackingScanInput,
  type PackingSessionsQuery,
} from '@elysium/contracts';
import type {
  PackingReturnAdditionInput,
  PackingReturnBagInput,
  PackingReturnOpenInput,
  PackingReturnReceiveInput,
} from '@elysium/contracts/packing-returns';
import { withOrg, type Tx } from '@elysium/db';
import { isReturnReasonCode } from '@elysium/domain';
import { normaliseScannedCode } from '@elysium/domain/barcode';
import {
  isLabelReread,
  isPackScanRefusal,
  judgePackRemoval,
  judgePackScan,
  judgeReturnLabelScan,
  packNeeds,
  packedCounts,
  packingVideoState,
  piecesByLot,
  readOrderLabel,
  returnInspectionFinished,
  type LabelVerdict,
  type PackScanOutcome,
} from '@elysium/domain/packing';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { scopeWhere } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { CATALOG_API, type CatalogApi } from '../catalog/catalog.api.js';
import { COURIER_API, type CourierApi } from '../courier/courier.api.js';
import { IAM_API, type IamApi } from '../iam/iam.api.js';
import {
  TakebackStationRegistry,
  type TakebackInspection,
  type TakebackStation,
} from '../orders/ports/takeback-station.port.js';
import {
  ORDERS_API,
  type OrdersApi,
  type PackingFacts,
  type StationTakeback,
} from '../orders/orders.api.js';
import * as cameras from './camera.repository.js';
import * as labels from './labels.repository.js';
import {
  recordingViews,
  startLotRecording,
  idlePauseMsOf,
  stopLotIfRunning,
} from './lot-recording.js';
import * as rec from './recording.repository.js';
import { ordersForScannedCode, ScannerService } from './scanner.service.js';
import { mapPackingErrors, PackingError } from './station.errors.js';
import * as repo from './station.repository.js';
import {
  labelFactsOf,
  labelRefusalWords,
  lastLabelOf,
  PackStationService,
} from './station.service.js';
import { TerminalsService } from './terminals.service.js';

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/** The orders a returned parcel is received from: on its way back, or partly delivered. */
const RETURNABLE: readonly string[] = ['return_in_transit', 'partially_delivered'];

const STATUS_WORDS: Readonly<Record<string, string>> = {
  pending: 'not confirmed yet',
  confirmed: 'not sent yet',
  on_hold: 'on hold',
  packed: 'packed and not sent yet',
  shipped: 'still with the courier, not marked as returning',
  delivered: 'delivered',
  returned: 'already received back',
  cancelled: 'cancelled',
  exchange: 'exchanged',
};

/** What a refused piece says at the return table. */
const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  unknown_code: 'This code is no product of this brand. Scan the piece’s own sticker.',
  wrong_item: 'This product did not go out in this parcel.',
  wrong_variant: 'Wrong size or colour: this parcel went out with another variant of this product.',
  over: 'One too many: every piece of this item that went out is already scanned back.',
};

/** What a label scan did at the return table (D-934). */
export interface ReturnLabelAnswer {
  /** `ignored`: the scanner read the same label again at once; nothing changed. */
  readonly action: 'started' | 'stopped' | 'refused' | 'ignored';
  readonly lot: number | null;
  readonly message: string | null;
}

/**
 * The return station (M51, D-934): a parcel that came back is opened on camera, label to label,
 * every piece scanned against what went out, and received into stock in one transaction.
 *
 * A return is a packing session of kind `return` (one per order): its label scan starts a lot's
 * recording, which pauses after the brand's idle time with no scan (D-931) and stops at the
 * label scanned again; the bags of a multi-lot order come back in any order, one recording each
 * (D-932). The pieces are judged by M38b's own rule against what can still come back (no more of
 * a SKU than went out). Receive books the courier module's receipt (`COURIER_API.receiveReturn`:
 * the receipt, `receive_return`, the stock back at the dispatch cost and the journal) and
 * completes the session, all in one transaction (invariants 2, 3, 6, 12). No cost field reaches
 * the station (invariant 5).
 */
@Injectable()
export class ReturnStationService implements TakebackStation, OnModuleInit {
  constructor(
    @Inject(ORDERS_API) private readonly orders: OrdersApi,
    @Inject(CATALOG_API) private readonly catalog: CatalogApi,
    @Inject(IAM_API) private readonly iam: IamApi,
    @Inject(COURIER_API) private readonly courier: CourierApi,
    private readonly scanner: ScannerService,
    private readonly audit: AuditService,
    private readonly terminals: TerminalsService,
    private readonly station: PackStationService,
    private readonly takebackStation: TakebackStationRegistry,
  ) {}

  onModuleInit(): void {
    this.takebackStation.register(this);
  }

  /**
   * How far this station got with a take-back's pieces (D-1071): finished once every piece is
   * scanned back and the bag closed, so the agent may no longer cancel it. Read in the agent's
   * transaction, under the order lock every station route takes first, so a scan racing the
   * cancel is either counted here or refused after it.
   */
  async inspectionOf(
    tx: Tx,
    input: Parameters<TakebackStation['inspectionOf']>[1],
  ): Promise<TakebackInspection> {
    const session = await repo.sessionByOrder(
      tx,
      input.orgId,
      input.orderId,
      'return',
      input.takebackId,
    );
    if (session === undefined) return { state: 'none', piecesScanned: 0 };
    // The session, then its recordings, locked as the station's own routes take them: the
    // camera's fifteen-minute stop (which locks only the recording) waits or is waited for.
    const locked = await repo.sessionById(tx, input.orgId, session.id, { forUpdate: true });
    if (locked === undefined || locked.status === 'cancelled') {
      return { state: 'none', piecesScanned: 0 };
    }
    const scans = await repo.scansOf(tx, input.orgId, locked.id);
    const piecesScanned = [
      ...packedCounts(
        scans.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
      ).values(),
    ].reduce((sum, qty) => sum + qty, 0);
    if (locked.status === 'completed') return { state: 'finished', piecesScanned };
    const recordings = await rec.recordingsOf(tx, input.orgId, locked.id, { forUpdate: true });
    const finished = returnInspectionFinished({
      expected: input.lines,
      scans: scans.map((row) => ({ skuId: row.sku_id, outcome: row.outcome })),
      recordings: recordings.map((row) => ({ stopped: row.stopped_at !== null })),
    });
    return { state: finished ? 'finished' : 'unfinished', piecesScanned };
  }

  /**
   * What the table scanned back of an order's own courier return and has not received (D-1073).
   * Read under the caller's order lock, which every scan takes first.
   */
  async unreceivedPieces(
    tx: Tx,
    input: Parameters<TakebackStation['unreceivedPieces']>[1],
  ): Promise<{ skuId: string; qty: number }[]> {
    const session = await repo.sessionByOrder(tx, input.orgId, input.orderId, 'return');
    if (session?.status !== 'open') return [];
    const scans = await repo.scansOf(tx, input.orgId, session.id);
    return [
      ...packedCounts(
        scans.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
      ),
    ]
      .map(([skuId, qty]) => ({ skuId, qty }))
      .filter((entry) => entry.qty > 0);
  }

  /**
   * A take-back cancelled before its inspection finished (D-1071): the bag being opened stops
   * recording and the inspection is cancelled, in the agent's transaction. Its scans and video
   * stay, as the record of what the table saw.
   */
  async cancelInspection(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    input: Parameters<TakebackStation['cancelInspection']>[3],
  ): Promise<void> {
    const found = await repo.sessionByOrder(
      tx,
      context.orgId,
      input.orderId,
      'return',
      input.takebackId,
    );
    if (found === undefined) return;
    const session = await repo.sessionById(tx, context.orgId, found.id, { forUpdate: true });
    if (session?.status !== 'open') return;
    for (const row of await rec.recordingsOf(tx, context.orgId, session.id)) {
      if (row.stopped_at !== null) continue;
      await stopLotIfRunning(tx, this.audit, {
        orgId: context.orgId,
        userId: context.userId,
        request,
        session,
        lot: row.lot_no,
        reason: 'closed',
      });
    }
    if (!(await repo.cancelSession(tx, context.orgId, session.id))) {
      throw new Error('a return inspection locked open was not cancelled');
    }
    await this.audit.record(tx, {
      orgId: context.orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'packing.takeback_inspection_cancelled',
      entityType: 'packing_session',
      entityId: session.id,
      before: { status: 'open' },
      after: {
        status: 'cancelled',
        orderId: session.order_id,
        takebackId: input.takebackId,
        // Scanned in, never received: they stay on the hub's table, out of stock (D-1071).
        piecesScanned: input.piecesScanned,
      },
      request,
    });
  }

  /** Open the return station on a parcel that came back, or resume its inspection. */
  async open(
    context: ActiveContext,
    request: AuditableRequest,
    input: PackingReturnOpenInput,
    token: string | null = null,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const here = await this.terminals.resolve(tx, context, token, 'packing');
        const orderId = await this.findOrder(tx, context.orgId, request, input);
        // M59 (D-1054): a delivered order's customer return is received here too, as its own
        // inspection; an order has one open at a time, and never while a courier return is due.
        const takeback = await this.orders.openTakebackForStation(tx, context.orgId, orderId);
        // M59 (D-1057): an exchange's old pieces come with its parcel's rider, after its delivery.
        if (takeback?.kind === 'exchange' && !takeback.swapped) {
          throw new PackingError('PACKING_NOT_RETURNABLE', exchangeNotYet(takeback));
        }
        let session = await repo.sessionByOrder(
          tx,
          context.orgId,
          // An exchange opened by its parcel's label is the original's inspection.
          takeback?.orderId ?? orderId,
          'return',
          takeback?.id ?? null,
        );
        if (session === undefined && takeback !== undefined) {
          session = await this.openTakebackSession(tx, context, request, takeback, here);
        } else if (session === undefined) {
          const [facts] = await this.orders.packingFacts(tx, context.orgId, [orderId]);
          if (facts === undefined) throw new PackingError('NOT_FOUND', 'No such order.');
          // M58 (D-1042): a parcel the courier called partly delivered waits for its review.
          const pending = await this.courier.reviewPendingAtStation(tx, context.orgId, orderId);
          if (pending !== null) throw new PackingError('PACKING_NOT_RETURNABLE', pending);
          this.assertReturnable(facts);
          if ((await this.courier.parcelOfOrder(tx, context.orgId, orderId)) === null) {
            throw new PackingError(
              'PACKING_NOT_RETURNABLE',
              `Order ${facts.orderNo} has no courier parcel to receive back here.`,
            );
          }
          const settings = await repo.settingsOf(tx, context.orgId);
          const { row, created } = await repo.openSession(tx, {
            orgId: context.orgId,
            orderId,
            orderNo: facts.orderNo,
            videoRequired: settings?.video_enabled ?? true,
            startedBy: context.userId,
            terminalId: here?.terminal.id ?? null,
            kind: 'return',
          });
          if (created) {
            await this.audit.record(tx, {
              orgId: context.orgId,
              actorUserId: context.userId,
              operation: 'create',
              action: 'packing.return_opened',
              entityType: 'packing_session',
              entityId: row.id,
              after: { orderId, orderNo: facts.orderNo, videoRequired: row.video_required },
              request,
            });
          }
          session = row;
        }
        if (here !== null && input.cameraId === undefined) {
          session = await this.station.terminalCameras(tx, context, request, session, here);
        } else if (input.cameraId !== undefined) {
          session = await this.station.chooseCamera(tx, context, request, session, input.cameraId);
        }
        if ('code' in input && session.status === 'open') {
          await this.startFromOpeningScan(tx, context, request, session, input.code);
        }
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  /** The order page's return record: its inspection, or none (the order checked first). */
  async forOrder(context: ActiveContext, request: object, orderId: string) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        if (!(await this.orders.orderVisibleTo(tx, context.orgId, orderId, request))) {
          throw new PackingError('NOT_FOUND', 'No such order.');
        }
        const session = await repo.sessionByOrder(tx, context.orgId, orderId, 'return');
        if (session === undefined) return { session: null };
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  async get(context: ActiveContext, request: object, sessionId: string) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const session = await this.sessionInScope(tx, context.orgId, request, sessionId, false);
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  /** One scan at the return table: the parcel's label starts or stops a bag; else a piece. */
  async scan(
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingScanInput,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const { session, facts, takeback } = await this.locked(
          tx,
          context.orgId,
          request,
          sessionId,
        );
        const again = await repo.scanByScanId(tx, context.orgId, sessionId, input.scanId);
        if (again !== undefined) {
          return this.answer(again.outcome as PackScanOutcome, again.sku_id, null, {
            view: await this.view(tx, context.orgId, session, context.userId),
            repeated: true,
          });
        }
        this.assertOpen(session);
        this.assertReceivable(facts, takeback);
        const code = normaliseScannedCode(input.code);
        const label = await this.bagLabel(tx, context.orgId, facts, takeback, code);
        if (label !== null) {
          const answer = await this.labelScan(tx, context, request, session, {
            scanId: input.scanId,
            code,
            // A take-back comes back as one bag, whichever of the parcel's labels it carries.
            lot: takeback === null ? label.lot : null,
          });
          return this.answer('label', null, answer, {
            view: await this.view(tx, context.orgId, session, context.userId),
            repeated: false,
          });
        }
        const recordings = await rec.recordingsOf(tx, context.orgId, sessionId);
        const running = recordings.find((row) => row.stopped_at === null);
        if (running === undefined) {
          const lotCount = await this.lotCountFor(tx, context.orgId, session);
          throw new PackingError(
            'PACKING_LABEL_FIRST',
            lotCount > 1
              ? 'Scan the label of the bag you are opening first: it starts that bag’s recording.'
              : 'Scan the parcel label first: it starts the recording.',
          );
        }
        const found =
          code === '' ? undefined : await this.catalog.lookupCode(tx, context.orgId, code);
        const earlier = await repo.scansOf(tx, context.orgId, sessionId);
        const outcome = judgePackScan({
          needs: (await this.needsOf(tx, context.orgId, facts, takeback)).needs,
          packed: packedCounts(
            earlier.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
          ),
          scanned: found === undefined ? null : { skuId: found.skuId, productId: found.productId },
        });
        await repo.insertScan(tx, {
          orgId: context.orgId,
          sessionId,
          scanId: input.scanId,
          code: code.slice(0, 120),
          skuId: found?.skuId ?? null,
          outcome,
          scannedBy: context.userId,
          lotNo: running.lot_no,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: outcome === 'accepted' ? 'packing.return_scanned' : 'packing.return_scan_refused',
          entityType: 'packing_session',
          entityId: sessionId,
          after: {
            orderId: session.order_id,
            skuId: found?.skuId ?? null,
            outcome,
            lot: running.lot_no,
          },
          request,
        });
        return this.answer(outcome, found?.skuId ?? null, null, {
          view: await this.view(tx, context.orgId, session, context.userId),
          repeated: false,
        });
      }),
    );
  }

  /** Take one piece scanned back out again (a scan by mistake): from the bag being opened first. */
  async remove(
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingRemovalInput,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const { session, facts, takeback } = await this.locked(
          tx,
          context.orgId,
          request,
          sessionId,
        );
        const again = await repo.scanByScanId(tx, context.orgId, sessionId, input.scanId);
        if (again !== undefined) return this.view(tx, context.orgId, session, context.userId);
        this.assertOpen(session);
        this.assertReceivable(facts, takeback);
        const scans = await repo.scansOf(tx, context.orgId, sessionId);
        const running = (await rec.recordingsOf(tx, context.orgId, sessionId)).find(
          (row) => row.stopped_at === null,
        );
        const lots = [...new Set(scans.map((row) => row.lot_no))].sort((a, b) => b - a);
        const ordered =
          running === undefined
            ? lots
            : [running.lot_no, ...lots.filter((lot) => lot !== running.lot_no)];
        const lot = ordered.find(
          (candidate) =>
            judgePackRemoval(
              packedCounts(
                scans
                  .filter((row) => row.lot_no === candidate)
                  .map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
              ),
              input.skuId,
            ) === 'removed',
        );
        if (lot === undefined) {
          throw new PackingError(
            'PACKING_NOTHING_TO_REMOVE',
            'No piece of that item was scanned back to take out.',
          );
        }
        await repo.insertScan(tx, {
          orgId: context.orgId,
          sessionId,
          scanId: input.scanId,
          code: '',
          skuId: input.skuId,
          outcome: 'removed',
          scannedBy: context.userId,
          lotNo: lot,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'packing.return_piece_removed',
          entityType: 'packing_session',
          entityId: sessionId,
          after: { orderId: session.order_id, skuId: input.skuId, lot },
          request,
        });
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  /**
   * A bag opened or closed by hand (D-1027): the buyer tore the parcel's label off with the
   * packet, so there is nothing to scan. Opening starts the bag's recording as its label would
   * (a `label` row with no code: "opened by hand"), in the order the labels would (the bag named,
   * else the first not opened yet); closing stops it.
   */
  async bag(
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingReturnBagInput,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const { session, facts, takeback } = await this.locked(
          tx,
          context.orgId,
          request,
          sessionId,
        );
        const again = await repo.scanByScanId(tx, context.orgId, sessionId, input.scanId);
        if (again !== undefined) return this.view(tx, context.orgId, session, context.userId);
        this.assertOpen(session);
        this.assertReceivable(facts, takeback);
        const lotCount = await this.lotCountFor(tx, context.orgId, session);
        const recordings = await rec.recordingsOf(tx, context.orgId, sessionId);
        const running = recordings.find((row) => row.stopped_at === null)?.lot_no ?? null;
        let lot: number | null = running;
        if (input.action === 'close') {
          // A press repeated after the bag closed (a retry writes no row to find): nothing to do.
          if (running === null) return this.view(tx, context.orgId, session, context.userId);
          await stopLotIfRunning(tx, this.audit, {
            orgId: context.orgId,
            userId: context.userId,
            request,
            session,
            lot: running,
            reason: 'closed',
          });
        } else {
          const verdict = judgeReturnLabelScan({
            lotCount,
            scannedLot: input.lot ?? null,
            recordingLot: running,
            doneLots: new Set(
              recordings.filter((row) => row.stopped_at !== null).map((row) => row.lot_no),
            ),
          });
          if (verdict.kind === 'stop') {
            throw new PackingError(
              'CONFLICT',
              `Bag ${String(verdict.lot)} is open: close it before opening another.`,
            );
          }
          if (verdict.kind === 'refused') {
            throw new PackingError(
              'CONFLICT',
              verdict.reason === 'all_done'
                ? 'Every bag of this parcel is done: receive the return, or choose a bag to open again.'
                : returnRefusal(verdict, lotCount),
            );
          }
          lot = verdict.lot;
          const written = await repo.insertScan(tx, {
            orgId: context.orgId,
            sessionId,
            scanId: input.scanId,
            code: '',
            skuId: null,
            outcome: 'label',
            scannedBy: context.userId,
            lotNo: verdict.lot,
          });
          await startLotRecording(tx, this.audit, {
            orgId: context.orgId,
            userId: context.userId,
            request,
            session,
            lot: verdict.lot,
            labelScan: written,
          });
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action:
            input.action === 'open'
              ? 'packing.return_bag_opened_by_hand'
              : 'packing.return_bag_closed_by_hand',
          entityType: 'packing_session',
          entityId: sessionId,
          after: { orderId: session.order_id, lot },
          request,
        });
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  /**
   * One piece counted by hand (D-1027): its sticker is gone, so the person picks the item from
   * the parcel's list instead of scanning it. Judged by the scan's own rule (no more of an item
   * than may come back) and recorded as an accepted piece with no code, in the bag being opened,
   * so the video, the count and the receipt treat it as a scan. A piece the rule refuses is not
   * recorded: the button is the person's own choice, not a code the scanner read.
   */
  async addByHand(
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingReturnAdditionInput,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const { session, facts, takeback } = await this.locked(
          tx,
          context.orgId,
          request,
          sessionId,
        );
        const again = await repo.scanByScanId(tx, context.orgId, sessionId, input.scanId);
        if (again !== undefined) return this.view(tx, context.orgId, session, context.userId);
        this.assertOpen(session);
        this.assertReceivable(facts, takeback);
        const running = (await rec.recordingsOf(tx, context.orgId, sessionId)).find(
          (row) => row.stopped_at === null,
        );
        if (running === undefined) {
          throw new PackingError(
            'PACKING_LABEL_FIRST',
            'Open the bag first: scan its label, or open it without the label.',
          );
        }
        const earlier = await repo.scansOf(tx, context.orgId, sessionId);
        const { needs } = await this.needsOf(tx, context.orgId, facts, takeback);
        const need = needs.find((entry) => entry.skuId === input.skuId);
        const outcome = judgePackScan({
          needs,
          packed: packedCounts(
            earlier.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
          ),
          scanned: { skuId: input.skuId, productId: need?.productId ?? null },
        });
        if (outcome !== 'accepted') {
          throw new PackingError(
            'CONFLICT',
            REFUSAL_WORDS[outcome] ?? 'That piece cannot be added to this return.',
          );
        }
        await repo.insertScan(tx, {
          orgId: context.orgId,
          sessionId,
          scanId: input.scanId,
          code: '',
          skuId: input.skuId,
          outcome,
          scannedBy: context.userId,
          lotNo: running.lot_no,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'packing.return_piece_added_by_hand',
          entityType: 'packing_session',
          entityId: sessionId,
          after: { orderId: session.order_id, skuId: input.skuId, lot: running.lot_no },
          request,
        });
        return this.view(tx, context.orgId, session, context.userId);
      }),
    );
  }

  /**
   * Receive the return into stock: the pieces scanned back, sellable but for the ones marked
   * damaged, with the reason. The courier module's receipt and the order's `receive_return`
   * (stock back, the journal) run in this transaction, and the session completes with them.
   */
  async receive(
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingReturnReceiveInput,
  ) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const peek = await this.sessionInScope(tx, context.orgId, request, sessionId, false);
        this.assertOpen(peek);
        if (peek.takeback_id !== null) {
          return this.receiveTakeback(tx, context, request, sessionId, input);
        }
        // The consignment first, as every receipt takes it (N1): two routes at one parcel wait.
        const parcel = await this.courier.parcelOfOrder(tx, context.orgId, peek.order_id, {
          forUpdate: true,
        });
        if (parcel === null) {
          throw new PackingError(
            'PACKING_NOT_RETURNABLE',
            `Order ${peek.order_no} has no courier parcel to receive back.`,
          );
        }
        const { session, facts } = await this.locked(tx, context.orgId, request, sessionId);
        this.assertOpen(session);
        this.assertReturnable(facts);
        if (!isReturnReasonCode(input.returnReason)) {
          throw new PackingError('RETURN_RECEIPT_INVALID', 'Choose why the parcel came back.');
        }
        const scans = await repo.scansOf(tx, context.orgId, sessionId);
        const back = packedCounts(
          scans.map((row) => ({
            skuId: row.sku_id,
            outcome: row.outcome as PackScanOutcome,
          })),
        );
        if (back.size === 0) {
          throw new PackingError(
            'RETURN_RECEIPT_INVALID',
            'Scan or add at least one piece that came back before receiving the return.',
          );
        }
        const damaged = new Map<string, number>();
        for (const entry of input.damaged) {
          damaged.set(entry.skuId, (damaged.get(entry.skuId) ?? 0) + entry.qty);
        }
        for (const [skuId, qty] of damaged) {
          if (qty > (back.get(skuId) ?? 0)) {
            throw new PackingError(
              'RETURN_RECEIPT_INVALID',
              'More pieces are marked damaged than were scanned back for one item.',
            );
          }
        }
        // What this receipt leaves out can never be booked in later (a parcel has one receipt),
        // so it is said out loud first (D-939).
        const missing = await this.missingWords(tx, context.orgId, facts, back, null);
        const opened = new Set(
          (await rec.recordingsOf(tx, context.orgId, sessionId)).map((row) => row.lot_no),
        );
        const lotCount = await labels.lotCountOf(tx, context.orgId, session.order_id);
        const unopened = Array.from({ length: lotCount }, (_, index) => index + 1).filter(
          (lot) => !opened.has(lot),
        );
        const unopenedWords =
          unopened.length === 0 ? '' : `Bags not opened: ${unopened.map(String).join(', ')}`;
        if ((missing !== '' || unopened.length > 0) && input.acknowledgeShort !== true) {
          throw new PackingError(
            'RETURN_RECEIPT_INVALID',
            `${[missing, unopenedWords].filter((part) => part !== '').join('. ')}. A parcel has one receipt: confirm this, or scan them first.`,
          );
        }
        // Every bag still being opened stops with the receipt (D-932).
        for (const row of await rec.recordingsOf(tx, context.orgId, sessionId)) {
          if (row.stopped_at !== null) continue;
          await stopLotIfRunning(tx, this.audit, {
            orgId: context.orgId,
            userId: context.userId,
            request,
            session,
            lot: row.lot_no,
            reason: 'received',
          });
        }
        // What did not come back first: the note is cut at the receipt's 1,000 (N3).
        const note = [missing, unopenedWords, input.inspectionNote ?? '']
          .filter((part) => part !== '')
          .join('\n');
        let received: { readonly receiptId: string; readonly orderStatus: string };
        try {
          received = await this.courier.receiveReturn(tx, context, request, parcel.consignmentId, {
            reason: input.reason,
            returnReason: input.returnReason,
            ...(note === '' ? {} : { inspectionNote: note.slice(0, 1000) }),
            ...(input.damagedLocationId === undefined
              ? {}
              : { damagedLocationId: input.damagedLocationId }),
            lines: [...back].map(([skuId, qty]) => ({
              skuId,
              sellableQty: qty - (damaged.get(skuId) ?? 0),
              damagedQty: damaged.get(skuId) ?? 0,
            })),
          });
        } catch (error) {
          // The courier module's own refusal, in its words (a receipt already booked, a shelf).
          if (error instanceof Error && error.name === 'CourierError') {
            throw new PackingError((error as unknown as { code: ErrorCode }).code, error.message);
          }
          throw error;
        }
        if (received.orderStatus !== 'returned') {
          throw new PackingError(
            'PACKING_NOT_RETURNABLE',
            `Order ${facts.orderNo} did not move to returned; receive it from the order page.`,
          );
        }
        // `orderReturned` closed it in the receipt's own transaction (D-938); should its listener
        // have failed, it closes here, or nothing of this receipt stands.
        if (!(await repo.completeSession(tx, context.orgId, sessionId, context.userId))) {
          const closed = await repo.sessionById(tx, context.orgId, sessionId);
          if (closed?.status !== 'completed') {
            throw new PackingError('CONFLICT', 'This return changed; open it again.');
          }
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'packing.return_received',
          entityType: 'packing_session',
          entityId: sessionId,
          before: { status: 'open', orderStatus: facts.status },
          after: {
            status: 'completed',
            orderStatus: received.orderStatus,
            receiptId: received.receiptId,
            pieces: [...back.values()].reduce((sum, qty) => sum + qty, 0),
            damaged: [...damaged.values()].reduce((sum, qty) => sum + qty, 0),
            // M53 (D-948): what came back in which bag.
            lots: Object.fromEntries(
              piecesByLot(scans.map((row) => ({ lot: row.lot_no, outcome: row.outcome }))),
            ),
          },
          request,
        });
        const done = await repo.sessionById(tx, context.orgId, sessionId);
        return this.view(tx, context.orgId, done ?? session, context.userId);
      }),
    );
  }

  /**
   * M59 (D-1054): a customer return's pieces received into stock, in the station's transaction:
   * the order's `receiveTakeback` (stock back at the dispatch cost, the journal, what the buyer is
   * owed, the order `returned` once every delivered piece is back), then the session completes.
   * The take-back keeps its own reason: the agent chose it with the buyer on the phone.
   */
  private async receiveTakeback(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    sessionId: string,
    input: PackingReturnReceiveInput,
  ) {
    const { session, facts, takeback } = await this.locked(tx, context.orgId, request, sessionId);
    this.assertOpen(session);
    this.assertReceivable(facts, takeback);
    if (takeback === null) throw new PackingError('NOT_FOUND', 'No such return.');
    const scans = await repo.scansOf(tx, context.orgId, sessionId);
    const back = packedCounts(
      scans.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
    );
    // An exchange's bag with none of the old pieces in it is still received: every piece is then
    // a claim on the courier (D-1057). A customer return with nothing back is cancelled instead.
    if (back.size === 0 && !(takeback?.kind === 'exchange' && input.acknowledgeShort === true)) {
      throw new PackingError(
        'RETURN_RECEIPT_INVALID',
        'Scan or add at least one piece that came back before receiving the return.',
      );
    }
    const damaged = new Map<string, number>();
    for (const entry of input.damaged) {
      damaged.set(entry.skuId, (damaged.get(entry.skuId) ?? 0) + entry.qty);
    }
    for (const [skuId, qty] of damaged) {
      if (qty > (back.get(skuId) ?? 0)) {
        throw new PackingError(
          'RETURN_RECEIPT_INVALID',
          'More pieces are marked damaged than were scanned back for one item.',
        );
      }
    }
    // A take-back has one receipt too: what is not here now stays with the buyer (D-939).
    const missing = await this.missingWords(tx, context.orgId, facts, back, takeback);
    if (missing !== '' && input.acknowledgeShort !== true) {
      throw new PackingError(
        'RETURN_RECEIPT_INVALID',
        `${missing}. A return has one receipt: confirm this, or scan them first.`,
      );
    }
    for (const row of await rec.recordingsOf(tx, context.orgId, sessionId)) {
      if (row.stopped_at !== null) continue;
      await stopLotIfRunning(tx, this.audit, {
        orgId: context.orgId,
        userId: context.userId,
        request,
        session,
        lot: row.lot_no,
        reason: 'received',
      });
    }
    const received = await this.orders.receiveTakeback(tx, context, request, takeback.id, {
      lines: [...back].map(([skuId, qty]) => ({
        skuId,
        sellableQty: qty - (damaged.get(skuId) ?? 0),
        damagedQty: damaged.get(skuId) ?? 0,
      })),
      ...(input.damagedLocationId === undefined
        ? {}
        : { damagedLocationId: input.damagedLocationId }),
    });
    if (!(await repo.completeSession(tx, context.orgId, sessionId, context.userId))) {
      throw new PackingError('CONFLICT', 'This return changed; open it again.');
    }
    await this.audit.record(tx, {
      orgId: context.orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'packing.takeback_received',
      entityType: 'packing_session',
      entityId: sessionId,
      before: { status: 'open', orderStatus: facts.status },
      after: {
        status: 'completed',
        takebackId: takeback.id,
        orderStatus: received.orderStatus,
        journalId: received.journalId,
        pieces: [...back.values()].reduce((sum, qty) => sum + qty, 0),
        damaged: [...damaged.values()].reduce((sum, qty) => sum + qty, 0),
        ...(missing === '' ? {} : { missing }),
        ...(input.inspectionNote === undefined ? {} : { note: input.inspectionNote }),
      },
      request,
    });
    const done = await repo.sessionById(tx, context.orgId, sessionId);
    return this.view(tx, context.orgId, done ?? session, context.userId);
  }

  /** M59: a customer return's inspection, opened at the station by its order's number or label. */
  private async openTakebackSession(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    takeback: StationTakeback,
    here: Awaited<ReturnType<TerminalsService['resolve']>>,
  ): Promise<repo.SessionRow> {
    const settings = await repo.settingsOf(tx, context.orgId);
    const { row, created } = await repo.openSession(tx, {
      orgId: context.orgId,
      orderId: takeback.orderId,
      orderNo: takeback.orderNo,
      videoRequired: settings?.video_enabled ?? true,
      startedBy: context.userId,
      terminalId: here?.terminal.id ?? null,
      kind: 'return',
      takebackId: takeback.id,
    });
    if (created) {
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'create',
        action: 'packing.takeback_opened',
        entityType: 'packing_session',
        entityId: row.id,
        after: {
          orderId: takeback.orderId,
          orderNo: takeback.orderNo,
          takebackId: takeback.id,
          videoRequired: row.video_required,
        },
        request,
      });
    }
    return row;
  }

  /** The newest return inspections of orders the caller may see. */
  async list(context: ActiveContext, request: object, query: PackingSessionsQuery) {
    return mapPackingErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const shown = await repo.recentSessions(tx, context.orgId, {
          limit: query.limit,
          status: query.status,
          kind: 'return',
          orderInScope: this.orders.orderInScopeSql(context.orgId, sql`s.order_id`, request),
        });
        const [videos, names] = await Promise.all([
          repo.videosOf(
            tx,
            context.orgId,
            shown.map((row) => row.id),
          ),
          this.iam.nameBook(tx, context.orgId),
        ]);
        const nameOf = new Map(names);
        const now = new Date();
        return {
          items: shown.map((row) => {
            const parts = videos.filter((video) => video.session_id === row.id);
            return {
              id: row.id,
              orderId: row.order_id,
              orderNo: row.order_no,
              status: row.status,
              startedAt: iso(row.started_at),
              startedBy: { id: row.started_by, name: nameOf.get(row.started_by) ?? null },
              completedAt: iso(row.completed_at),
              pieces: row.accepted - row.removed,
              mismatches: row.mismatches,
              lots: new Set(parts.map((part) => part.lot_no)).size,
              video: packingVideoState({
                videoRequired: row.video_required,
                sessionOpen: row.status === 'open',
                completedAt: row.completed_at === null ? null : new Date(row.completed_at),
                parts: parts.map((part) => ({
                  attached: part.file_id !== null,
                  deleted: part.deleted_at !== null,
                })),
                now,
              }),
            };
          }),
        };
      }),
    );
  }

  // --- the parts --------------------------------------------------------------------------

  /** A label at the return table (D-934): a bag starts, stops, or the scan is refused. */
  private async labelScan(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    session: repo.SessionRow,
    scan: { readonly scanId: string; readonly code: string; readonly lot: number | null },
  ): Promise<ReturnLabelAnswer> {
    const orgId = context.orgId;
    const lotCount = await this.lotCountFor(tx, orgId, session);
    const recordings = await rec.recordingsOf(tx, orgId, session.id);
    const running = recordings.find((row) => row.stopped_at === null)?.lot_no ?? null;
    const reread = isLabelReread({
      code: scan.code,
      last: lastLabelOf(await repo.scansOf(tx, orgId, session.id)),
      nowMs: (await cameras.transactionNow(tx)).getTime(),
    });
    const verdict = judgeReturnLabelScan({
      lotCount,
      scannedLot: scan.lot,
      recordingLot: running,
      doneLots: new Set(
        recordings.filter((row) => row.stopped_at !== null).map((row) => row.lot_no),
      ),
    });
    const written = await repo.insertScan(tx, {
      orgId,
      sessionId: session.id,
      scanId: scan.scanId,
      code: scan.code.slice(0, 120),
      skuId: null,
      outcome: 'label',
      scannedBy: context.userId,
      lotNo: reread || verdict.kind === 'refused' ? (running ?? 1) : verdict.lot,
    });
    let answer: ReturnLabelAnswer;
    if (reread) {
      answer = { action: 'ignored', lot: running, message: null };
    } else if (verdict.kind === 'start') {
      await startLotRecording(tx, this.audit, {
        orgId,
        userId: context.userId,
        request,
        session,
        lot: verdict.lot,
        labelScan: written,
      });
      answer = { action: 'started', lot: verdict.lot, message: null };
    } else if (verdict.kind === 'stop') {
      await stopLotIfRunning(tx, this.audit, {
        orgId,
        userId: context.userId,
        request,
        session,
        lot: verdict.lot,
        reason: 'label',
        scanId: written.id,
      });
      answer = { action: 'stopped', lot: verdict.lot, message: null };
    } else {
      answer = { action: 'refused', lot: verdict.lot, message: returnRefusal(verdict, lotCount) };
    }
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'packing.return_label_scanned',
      entityType: 'packing_session',
      entityId: session.id,
      after: { orderId: session.order_id, lot: answer.lot, action: answer.action },
      request,
    });
    return answer;
  }

  /** The scan that opened the return, when it is the parcel's label: it starts that bag. */
  private async startFromOpeningScan(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    opened: repo.SessionRow,
    typed: string,
  ): Promise<void> {
    const orgId = context.orgId;
    const session = await repo.sessionById(tx, orgId, opened.id, { forUpdate: true });
    if (session?.status !== 'open') return;
    const [facts] = await this.orders.packingFacts(tx, orgId, [session.order_id]);
    if (facts === undefined) return;
    if (session.takeback_id === null) {
      if (!RETURNABLE.includes(facts.status)) return;
    }
    const takeback =
      session.takeback_id === null
        ? null
        : ((await this.orders.takebackForStation(tx, orgId, session.takeback_id)) ?? null);
    if (session.takeback_id !== null && takeback?.status !== 'open') return;
    const code = normaliseScannedCode(typed);
    const label = await this.bagLabel(tx, orgId, facts, takeback, code);
    if (label === null) return;
    // A take-back comes back as one bag, whichever of the parcel's labels it carries.
    const scannedLot = session.takeback_id === null ? label.lot : null;
    const recordings = await rec.recordingsOf(tx, orgId, session.id);
    if (recordings.some((row) => row.stopped_at === null)) return;
    // Opening again only resumes the return: a done bag reopens at the station's own scan.
    if (recordings.length > 0 && scannedLot === null) return;
    const verdict = judgeReturnLabelScan({
      lotCount: await this.lotCountFor(tx, orgId, session),
      scannedLot,
      recordingLot: null,
      doneLots: new Set(recordings.map((row) => row.lot_no)),
    });
    if (verdict.kind !== 'start') return;
    const written = await repo.insertScan(tx, {
      orgId,
      sessionId: session.id,
      scanId: randomUUID(),
      code: code.slice(0, 120),
      skuId: null,
      outcome: 'label',
      scannedBy: context.userId,
      lotNo: verdict.lot,
    });
    await startLotRecording(tx, this.audit, {
      orgId,
      userId: context.userId,
      request,
      session,
      lot: verdict.lot,
      labelScan: written,
    });
  }

  /**
   * The bag's label: the order's own, or for an exchange (M59, D-1057) its parcel's, which is the
   * label on the rider's bag that brings the old pieces back.
   */
  private async bagLabel(
    tx: Tx,
    orgId: string,
    facts: PackingFacts,
    takeback: StationTakeback | null,
    code: string,
  ): Promise<ReturnType<typeof readOrderLabel>> {
    const own = readOrderLabel(code, labelFactsOf(facts));
    const exchangeOrderId = takeback?.exchangeOrderId ?? null;
    if (own !== null || exchangeOrderId === null) return own;
    const [parcel] = await this.orders.packingFacts(tx, orgId, [exchangeOrderId]);
    return parcel === undefined ? null : readOrderLabel(code, labelFactsOf(parcel));
  }

  /** The order a code or id names, inside the caller's scope; one answer for none and hidden. */
  private async findOrder(
    tx: Tx,
    orgId: string,
    request: object,
    input: PackingReturnOpenInput,
  ): Promise<string> {
    const candidates =
      'orderId' in input
        ? [input.orderId]
        : (await ordersForScannedCode(this.orders, tx, orgId, normaliseScannedCode(input.code)))
            .orderIds;
    for (const id of candidates) {
      if (await this.orders.orderVisibleTo(tx, orgId, id, request)) return id;
    }
    scopeWhere(request, { createdBy: sql`null`, assignedTo: sql`null`, branchId: sql`null` });
    throw new PackingError('SHIPMENT_NOT_FOUND', 'No order you can receive has this code.');
  }

  private async sessionInScope(
    tx: Tx,
    orgId: string,
    request: object,
    sessionId: string,
    forUpdate: boolean,
  ): Promise<repo.SessionRow> {
    const session = await repo.sessionById(tx, orgId, sessionId, { forUpdate });
    if (
      session?.kind !== 'return' ||
      !(await this.orders.orderVisibleTo(tx, orgId, session.order_id, request))
    ) {
      if (session === undefined) {
        scopeWhere(request, { createdBy: sql`null`, assignedTo: sql`null`, branchId: sql`null` });
      }
      throw new PackingError('NOT_FOUND', 'No such return.');
    }
    return session;
  }

  /**
   * The session and its order, locked in the order a receipt from any route locks them: the
   * order, then this session through `orderReturned` (N1). A scan racing a receipt from another
   * page waits for it and is then told, rather than deadlocking with it.
   */
  private async locked(
    tx: Tx,
    orgId: string,
    request: object,
    sessionId: string,
  ): Promise<{
    readonly session: repo.SessionRow;
    readonly facts: PackingFacts;
    /** M59: the customer return this inspection receives, or null for a courier's parcel. */
    readonly takeback: StationTakeback | null;
  }> {
    const peek = await this.sessionInScope(tx, orgId, request, sessionId, false);
    const facts = await this.lockedFacts(tx, orgId, peek.order_id);
    const session = (await repo.sessionById(tx, orgId, sessionId, { forUpdate: true })) ?? peek;
    return { session, facts, takeback: await this.takebackOf(tx, orgId, session) };
  }

  /** The customer return a session receives (M59), or null for a courier's parcel. */
  private async takebackOf(
    tx: Tx,
    orgId: string,
    session: repo.SessionRow,
  ): Promise<StationTakeback | null> {
    if (session.takeback_id === null) return null;
    const takeback = await this.orders.takebackForStation(tx, orgId, session.takeback_id);
    if (takeback === undefined) throw new PackingError('NOT_FOUND', 'No such return.');
    return takeback;
  }

  /** A take-back comes back as one bag (M59); a courier's parcel in as many as it went out in. */
  private async lotCountFor(tx: Tx, orgId: string, session: repo.SessionRow): Promise<number> {
    return session.takeback_id === null ? labels.lotCountOf(tx, orgId, session.order_id) : 1;
  }

  /** Whether the session's return may still be received: the take-back's, or the parcel's. */
  private assertReceivable(facts: PackingFacts, takeback: StationTakeback | null): void {
    if (takeback === null) {
      this.assertReturnable(facts);
      return;
    }
    if (takeback.status !== 'open') {
      throw new PackingError(
        'PACKING_NOT_RETURNABLE',
        `The ${takeback.kind === 'exchange' ? 'exchange' : 'customer return'} of order ${takeback.orderNo} is already ${takeback.status.replaceAll('_', ' ')}.`,
      );
    }
    if (takeback.kind === 'exchange' && !takeback.swapped) {
      throw new PackingError('PACKING_NOT_RETURNABLE', exchangeNotYet(takeback));
    }
  }

  private async lockedFacts(tx: Tx, orgId: string, orderId: string): Promise<PackingFacts> {
    await this.orders.bookingSnapshot(tx, orgId, orderId, { forUpdate: true });
    const [facts] = await this.orders.packingFacts(tx, orgId, [orderId]);
    if (facts === undefined) throw new PackingError('NOT_FOUND', 'No such order.');
    return facts;
  }

  private assertReturnable(facts: PackingFacts): void {
    if (!RETURNABLE.includes(facts.status)) {
      throw new PackingError(
        'PACKING_NOT_RETURNABLE',
        `Order ${facts.orderNo} is ${STATUS_WORDS[facts.status] ?? facts.status}, so it is not received as a return now.`,
      );
    }
  }

  private assertOpen(session: repo.SessionRow): void {
    if (session.status !== 'open') {
      throw new PackingError(
        'PACKING_NOT_RETURNABLE',
        session.status === 'cancelled'
          ? `The return of order ${session.order_no} was cancelled before its pieces were all back.`
          : `The return of order ${session.order_no} is already received.`,
      );
    }
  }

  /**
   * What may come back, per SKU, with each SKU's product (to tell a wrong size): the pieces still
   * with the courier, and on a partly delivered order the ones counted as kept too (D-1028).
   */
  private async needsOf(
    tx: Tx,
    orgId: string,
    facts: PackingFacts,
    takeback: StationTakeback | null,
  ) {
    if (takeback !== null) {
      // M59: a customer return expects the pieces its agent named, and no more of any.
      const skuFacts = await this.catalog.webSkuFacts(
        tx,
        orgId,
        takeback.lines.map((line) => line.skuId),
      );
      const productOf = new Map(skuFacts.map((fact) => [fact.id, fact.productId]));
      return {
        needs: packNeeds(
          takeback.lines.map((line) => ({
            skuId: line.skuId,
            productId: productOf.get(line.skuId) ?? null,
            qty: line.qty,
          })),
        ),
        expected: new Map(takeback.lines.map((line) => [line.skuId, line.qty])),
      };
    }
    const returnable = await this.orders.returnableLines(tx, orgId, facts.id);
    const skuFacts = await this.catalog.webSkuFacts(
      tx,
      orgId,
      returnable.map((line) => line.skuId),
    );
    const productOf = new Map(skuFacts.map((fact) => [fact.id, fact.productId]));
    // Quantities only: the dispatch cost on these lines never leaves this function (invariant 5).
    return {
      needs: packNeeds(
        returnable.map((line) => ({
          skuId: line.skuId,
          productId: productOf.get(line.skuId) ?? null,
          qty: line.returnableQty,
        })),
      ),
      /** What should come back: the pieces still with the courier. */
      expected: new Map(returnable.map((line) => [line.skuId, line.outstandingQty])),
    };
  }

  /** "Not in the parcel: 1 × SKU" for the receipt's note, when pieces did not come back. */
  private async missingWords(
    tx: Tx,
    orgId: string,
    facts: PackingFacts,
    back: ReadonlyMap<string, number>,
    takeback: StationTakeback | null,
  ): Promise<string> {
    const { expected } = await this.needsOf(tx, orgId, facts, takeback);
    const codeOf = new Map([
      ...facts.lines.map((line) => [line.skuId, line.skuCode] as const),
      // D-1072: the exchange parcel's own pieces, by the take-back's lines.
      ...(takeback?.lines.map((line) => [line.skuId, line.skuCode] as const) ?? []),
    ]);
    const missing = [...expected]
      .filter(([skuId, qty]) => qty > (back.get(skuId) ?? 0))
      .map(
        ([skuId, qty]) => `${String(qty - (back.get(skuId) ?? 0))} × ${codeOf.get(skuId) ?? skuId}`,
      );
    return missing.length === 0 ? '' : `Not in the parcel: ${missing.join(', ')}`;
  }

  private answer<T>(
    outcome: PackScanOutcome | 'label',
    skuId: string | null,
    label: ReturnLabelAnswer | null,
    rest: { readonly view: T; readonly repeated: boolean },
  ) {
    const refused = outcome !== 'label' && isPackScanRefusal(outcome);
    return {
      outcome,
      accepted: outcome === 'accepted',
      skuId,
      message: label?.message ?? (refused ? (REFUSAL_WORDS[outcome] ?? null) : null),
      repeated: rest.repeated,
      label,
      view: rest.view,
    };
  }

  /** Everything the return station and the order page show about one return. */
  private async view(tx: Tx, orgId: string, session: repo.SessionRow, callerId: string) {
    const [facts] = await this.orders.packingFacts(tx, orgId, [session.order_id]);
    if (facts === undefined) throw new PackingError('NOT_FOUND', 'No such order.');
    const takeback = await this.takebackOf(tx, orgId, session);
    const [list, scans, videos, nameBook, recordings, lotCount, extraCameras, idleMs] =
      await Promise.all([
        this.scanner.packingList(tx, orgId, facts),
        repo.scansOf(tx, orgId, session.id),
        repo.videosOf(tx, orgId, [session.id]),
        this.iam.nameBook(tx, orgId),
        rec.recordingsOf(tx, orgId, session.id),
        this.lotCountFor(tx, orgId, session),
        cameras.extraCamerasOf(tx, orgId, session.id),
        idlePauseMsOf(tx, orgId),
      ]);
    const names = new Map(nameBook);
    const open = session.status === 'open';
    const { needs, expected: stillOut } = open
      ? await this.needsOf(tx, orgId, facts, takeback)
      : { needs: [], expected: new Map<string, number>() };
    const back = packedCounts(
      scans.map((row) => ({ skuId: row.sku_id, outcome: row.outcome as PackScanOutcome })),
    );
    const scannedSkuIds = [
      ...new Set(scans.map((row) => row.sku_id).filter((id): id is string => id !== null)),
    ];
    const words = new Map(
      (await this.catalog.stickerData(tx, orgId, scannedSkuIds)).map((fact) => [
        fact.skuId,
        { sku: fact.skuCode, name: fact.productName, variant: fact.variantLabel },
      ]),
    );
    const items = new Map<string, (typeof list.items)[number]>();
    for (const item of list.items) if (!items.has(item.skuId)) items.set(item.skuId, item);
    // D-1072: an exchange settled at the door brings back pieces of its exchange parcel too.
    const parcelId = takeback?.exchangeOrderId ?? null;
    if (parcelId !== null && takeback?.lines.some((line) => line.orderId === parcelId) === true) {
      const [parcelFacts] = await this.orders.packingFacts(tx, orgId, [parcelId]);
      if (parcelFacts !== undefined) {
        const parcelList = await this.scanner.packingList(tx, orgId, parcelFacts);
        for (const item of parcelList.items)
          if (!items.has(item.skuId)) items.set(item.skuId, item);
      }
    }
    const maxOf = new Map(needs.map((need) => [need.skuId, need.required]));
    const skuIds = [...new Set([...items.keys()])].filter(
      (skuId) => (maxOf.get(skuId) ?? 0) > 0 || (back.get(skuId) ?? 0) > 0,
    );
    const lines = skuIds.map((skuId) => {
      const item = items.get(skuId);
      const got = back.get(skuId) ?? 0;
      // Once received, what came back is what was expected of this parcel.
      const expected = open ? (stillOut.get(skuId) ?? 0) : got;
      // D-1028: on a partly delivered order the pieces counted as kept may come back too.
      const max = open ? Math.max(maxOf.get(skuId) ?? 0, expected) : got;
      return {
        skuId,
        name: item?.name ?? words.get(skuId)?.name ?? '',
        image: item?.image ?? '',
        sku: item?.sku ?? words.get(skuId)?.sku ?? '',
        barcode: item?.barcode ?? null,
        size: item?.size ?? '',
        color: item?.color ?? '',
        expected,
        max,
        back: got,
        state:
          got > max
            ? ('over' as const)
            : got >= expected
              ? ('done' as const)
              : got === 0
                ? ('todo' as const)
                : ('partial' as const),
      };
    });
    const running = recordings.find((row) => row.stopped_at === null)?.lot_no ?? null;
    // A bag reopened (D-934) is being opened, not done.
    const doneLots = new Set(recordings.map((row) => row.lot_no).filter((lot) => lot !== running));
    const lotPieces = piecesByLot(scans.map((row) => ({ lot: row.lot_no, outcome: row.outcome })));
    const unitsExpected = lines.reduce((sum, line) => sum + line.expected, 0);
    const unitsBack = lines.reduce((sum, line) => sum + line.back, 0);
    // M53 (D-948): what the packer put in each bag, when it went through the station. A
    // customer return (M59) is one bag of the buyer's own, so the parcel's bags say nothing.
    const packing =
      takeback === null
        ? await repo.sessionByOrder(tx, orgId, session.order_id, 'pack')
        : undefined;
    const wentOut =
      packing === undefined
        ? new Map<number, number>()
        : piecesByLot(
            (await repo.scansOf(tx, orgId, packing.id)).map((row) => ({
              lot: row.lot_no,
              outcome: row.outcome,
            })),
          );
    return {
      kind: 'return' as const,
      /** M59: the customer return this inspection receives; null for a courier's parcel. */
      takeback:
        takeback === null
          ? null
          : {
              id: takeback.id,
              kind: takeback.kind,
              how: takeback.how,
              status: takeback.status,
              returnReason: takeback.returnReason,
              /** M59 (D-1057): "Exchange: old pieces of A", brought by parcel B's rider. */
              orderNo: takeback.orderNo,
              exchangeOrderNo: takeback.exchangeOrderNo,
            },
      idlePauseMs: idleMs,
      recordings: recordingViews(recordings, scans, names, new Date()),
      labelNeeded: open && running === null && doneLots.size < lotCount,
      lots: {
        count: lotCount,
        recording: running,
        done: [...doneLots].sort((a, b) => a - b),
        pieces: Array.from({ length: lotCount }, (_, index) => ({
          lot: index + 1,
          pieces: lotPieces.get(index + 1) ?? 0,
          expected: wentOut.get(index + 1) ?? null,
        })),
      },
      cameraIds: [...(session.camera_id === null ? [] : [session.camera_id]), ...extraCameras],
      you: { id: callerId, name: names.get(callerId) ?? null },
      session: {
        id: session.id,
        orderId: session.order_id,
        orderNo: session.order_no,
        status: session.status,
        videoRequired: session.video_required,
        startedAt: iso(session.started_at),
        startedBy: { id: session.started_by, name: names.get(session.started_by) ?? null },
        completedAt: iso(session.completed_at),
        completedBy:
          session.completed_by === null
            ? null
            : { id: session.completed_by, name: names.get(session.completed_by) ?? null },
        cameraId: session.camera_id,
        cameraLocked: recordings.length > 0,
      },
      order: {
        id: list.id,
        orderNumber: list.orderNumber,
        status: list.status,
        courier: list.courier,
        consignmentId: list.consignmentId,
        trackingCode: list.trackingCode,
        recipient: { name: list.recipient.name, address: list.recipient.address },
        notes: list.notes,
      },
      lines,
      progress: {
        unitsExpected,
        unitsBack,
        missing: lines.reduce((sum, line) => sum + Math.max(0, line.expected - line.back), 0),
      },
      scans: [...scans].reverse().map((row) => ({
        id: row.id,
        code: row.code,
        skuId: row.sku_id,
        sku: row.sku_id === null ? null : (words.get(row.sku_id)?.sku ?? null),
        name: row.sku_id === null ? null : (words.get(row.sku_id)?.name ?? null),
        variant: row.sku_id === null ? null : (words.get(row.sku_id)?.variant ?? null),
        outcome: row.outcome,
        at: iso(row.scanned_at),
        by: { id: row.scanned_by, name: names.get(row.scanned_by) ?? null },
        lot: row.lot_no,
      })),
      videos: videos.map((video) => ({
        id: video.id,
        part: video.part,
        state:
          video.deleted_at !== null
            ? ('deleted' as const)
            : video.file_id !== null
              ? ('uploaded' as const)
              : ('waiting' as const),
        mime: video.mime,
        startedAt: iso(video.started_at),
        durationMs: video.duration_ms,
        sizeBytes: video.size_bytes === null ? null : Number(video.size_bytes),
        source: video.source,
        cameraId: video.camera_id,
        recordingId: video.recording_id,
        lot: video.lot_no,
      })),
      video: packingVideoState({
        videoRequired: session.video_required,
        sessionOpen: open,
        completedAt: session.completed_at === null ? null : new Date(session.completed_at),
        parts: videos.map((video) => ({
          attached: video.file_id !== null,
          deleted: video.deleted_at !== null,
        })),
        now: new Date(),
      }),
    };
  }
}

/** A refused label at the return table, in words. */
function returnRefusal(verdict: Extract<LabelVerdict, { kind: 'refused' }>, lotCount: number) {
  if (verdict.reason === 'other_lot') {
    return `Bag ${String(verdict.expected ?? '')} is being opened: scan its label again to finish it first.`;
  }
  if (verdict.reason === 'all_done') {
    return 'Every bag of this parcel is done: receive the return, or scan a bag’s own label to reopen it.';
  }
  return labelRefusalWords(verdict, lotCount);
}

/** Why an exchange's old pieces are not received yet (D-1057): its parcel is not delivered. */
function exchangeNotYet(takeback: StationTakeback): string {
  return `These are the old pieces of exchange ${takeback.orderNo}. Exchange parcel ${takeback.exchangeOrderNo ?? ''} is not delivered yet, so they are received only after it is.`.replace(
    '  ',
    ' ',
  );
}
