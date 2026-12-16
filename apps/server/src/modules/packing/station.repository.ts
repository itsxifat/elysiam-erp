import type { Tx } from '@elysium/db';
import { sql, type SQL } from 'drizzle-orm';

/**
 * The SQL behind the packing station and the packing video (M38b, D-610 to D-615). Its own
 * schema only; orders, the catalog and files are asked through their interfaces (invariant 12).
 * Every statement runs inside the caller's `withOrg()`.
 */

export type SessionStatus = 'open' | 'completed' | 'cancelled';

export interface SessionRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly order_no: string;
  /** D-1071: `cancelled` only for a customer return's inspection, cancelled with the return. */
  readonly status: SessionStatus;
  readonly video_required: boolean;
  readonly started_by: string;
  readonly started_at: Date | string;
  readonly completed_by: string | null;
  readonly completed_at: Date | string | null;
  /** M38c (D-670, D-671): the IP camera filming it, and the recording's window. */
  readonly camera_id: string | null;
  readonly recording_from: Date | string | null;
  readonly recording_to: Date | string | null;
  readonly recording_by: string | null;
  /** M46 (D-802): the packing terminal it was opened at. */
  readonly terminal_id: string | null;
  /** M51 (D-934): the packing station's (`pack`) or the return station's (`return`). */
  readonly kind: SessionKind;
  /** M59 (D-1054): the customer return or exchange it receives, or null for the order's own. */
  readonly takeback_id: string | null;
}

export type SessionKind = 'pack' | 'return';

const SESSION_COLUMNS = sql`id, order_id, order_no, status, video_required, started_by, started_at,
  completed_by, completed_at, camera_id, recording_from, recording_to, recording_by, terminal_id,
  kind, takeback_id`;

export async function sessionById(
  tx: Tx,
  orgId: string,
  id: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<SessionRow | undefined> {
  const rows = await tx.execute<SessionRow>(sql`
    select ${SESSION_COLUMNS} from packing.sessions where org_id = ${orgId} and id = ${id}
    ${options.forUpdate === true ? sql`for update` : sql``}
  `);
  return rows[0];
}

/**
 * The order's own session of this kind. A take-back's return session (M59) is not the order's own:
 * pass its `takebackId` to find that one instead.
 */
export async function sessionByOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
  kind: SessionKind = 'pack',
  takebackId: string | null = null,
): Promise<SessionRow | undefined> {
  const rows = await tx.execute<SessionRow>(sql`
    select ${SESSION_COLUMNS} from packing.sessions
    where org_id = ${orgId} and order_id = ${orderId} and kind = ${kind}
      and ${takebackId === null ? sql`takeback_id is null` : sql`takeback_id = ${takebackId}`}
  `);
  return rows[0];
}

/** Open the order's session, or find the one another packer opened a moment ago. */
export async function openSession(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly orderNo: string;
    readonly videoRequired: boolean;
    readonly startedBy: string;
    readonly terminalId?: string | null;
    readonly kind?: SessionKind;
    /** M59: the take-back this return session receives (kind `return` only). */
    readonly takebackId?: string | null;
  },
): Promise<{ readonly row: SessionRow; readonly created: boolean }> {
  const kind = input.kind ?? 'pack';
  const takebackId = input.takebackId ?? null;
  // One session per order and kind for the order's own (a partial unique index since M59), and one
  // per take-back for a customer return's or an exchange's.
  const conflict =
    takebackId === null
      ? sql`(org_id, order_id, kind) where takeback_id is null`
      : sql`(org_id, takeback_id) where takeback_id is not null`;
  const inserted = await tx.execute<SessionRow>(sql`
    insert into packing.sessions
      (org_id, order_id, order_no, video_required, started_by, terminal_id, kind, takeback_id)
    values (${input.orgId}, ${input.orderId}, ${input.orderNo}, ${input.videoRequired},
            ${input.startedBy}, ${input.terminalId ?? null}::uuid, ${kind}, ${takebackId}::uuid)
    on conflict ${conflict} do nothing
    returning ${SESSION_COLUMNS}
  `);
  const row = inserted[0];
  if (row !== undefined) return { row, created: true };
  const existing = await sessionByOrder(tx, input.orgId, input.orderId, kind, takebackId);
  if (existing === undefined) throw new Error('a packing session was neither written nor found');
  return { row: existing, created: false };
}

export async function completeSession(
  tx: Tx,
  orgId: string,
  id: string,
  userId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update packing.sessions
       set status = 'completed', completed_by = ${userId}, completed_at = now(), updated_at = now()
     where org_id = ${orgId} and id = ${id} and status = 'open'
    returning id
  `);
  return rows.length === 1;
}

/**
 * A customer return's unfinished inspection, cancelled with its return (D-1071): it takes no more
 * scans or recordings, and the trigger lets it go only once the take-back is cancelled.
 */
export async function cancelSession(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update packing.sessions set status = 'cancelled', updated_at = now()
     where org_id = ${orgId} and id = ${id} and status = 'open' and takeback_id is not null
    returning id
  `);
  return rows.length === 1;
}

export interface ScanRow extends Record<string, unknown> {
  readonly id: string;
  readonly scan_id: string;
  readonly code: string;
  readonly sku_id: string | null;
  readonly outcome: string;
  readonly scanned_by: string;
  readonly scanned_at: Date | string;
  /** M46 (D-807): the lot the piece went into. */
  readonly lot_no: number;
}

const SCAN_COLUMNS = sql`id, scan_id, code, sku_id, outcome, scanned_by, scanned_at, lot_no`;

/** Every scan of a session, oldest first. */
export async function scansOf(tx: Tx, orgId: string, sessionId: string): Promise<ScanRow[]> {
  const rows = await tx.execute<ScanRow>(sql`
    select ${SCAN_COLUMNS} from packing.scans
    where org_id = ${orgId} and session_id = ${sessionId}
    order by scanned_at, id
  `);
  return [...rows];
}

export async function scanByScanId(
  tx: Tx,
  orgId: string,
  sessionId: string,
  scanId: string,
): Promise<ScanRow | undefined> {
  const rows = await tx.execute<ScanRow>(sql`
    select ${SCAN_COLUMNS} from packing.scans
    where org_id = ${orgId} and session_id = ${sessionId} and scan_id = ${scanId}
  `);
  return rows[0];
}

export async function insertScan(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly scanId: string;
    readonly code: string;
    readonly skuId: string | null;
    readonly outcome: string;
    readonly scannedBy: string;
    readonly lotNo?: number;
  },
): Promise<ScanRow> {
  const rows = await tx.execute<ScanRow>(sql`
    insert into packing.scans
      (org_id, session_id, scan_id, code, sku_id, outcome, scanned_by, lot_no)
    values (${input.orgId}, ${input.sessionId}, ${input.scanId}, ${input.code}, ${input.skuId},
            ${input.outcome}, ${input.scannedBy}, ${input.lotNo ?? 1})
    returning ${SCAN_COLUMNS}
  `);
  const row = rows[0];
  if (row === undefined) throw new Error('a packing scan was not written');
  return row;
}

/**
 * How many packing scans name any of these SKUs (M38b audit, D-621): a scan is the record of
 * what went into a box, so a SKU that was scanned keeps its row.
 */
export async function scansForSkus(
  tx: Tx,
  orgId: string,
  skuIds: readonly string[],
): Promise<number> {
  if (skuIds.length === 0) return 0;
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from packing.scans
    where org_id = ${orgId} and sku_id = any (${sql.param([...skuIds])}::uuid[])
  `);
  return rows[0]?.n ?? 0;
}

export interface VideoRow extends Record<string, unknown> {
  readonly id: string;
  readonly session_id: string;
  readonly part: number;
  readonly recorded_by: string;
  readonly started_at: Date | string;
  readonly mime: string;
  readonly file_id: string | null;
  readonly duration_ms: number | null;
  readonly size_bytes: string | null;
  readonly uploaded_at: Date | string | null;
  readonly deleted_at: Date | string | null;
  readonly deleted_reason: string | null;
  readonly deleted_file_id: string | null;
  /** M38c (D-674): `browser` or `camera`, and which camera. */
  readonly source: 'browser' | 'camera';
  readonly camera_id: string | null;
  /** M51 (D-932): the lot's recording it films, and its lot. */
  readonly recording_id: string | null;
  readonly lot_no: number;
}

const VIDEO_COLUMNS = sql`id, session_id, part, recorded_by, started_at, mime, file_id, duration_ms,
  size_bytes::text as size_bytes, uploaded_at, deleted_at, deleted_reason, deleted_file_id, source,
  camera_id, recording_id, lot_no`;

export async function videosOf(
  tx: Tx,
  orgId: string,
  sessionIds: readonly string[],
): Promise<VideoRow[]> {
  if (sessionIds.length === 0) return [];
  const rows = await tx.execute<VideoRow>(sql`
    select ${VIDEO_COLUMNS} from packing.videos
    where org_id = ${orgId} and session_id = any (${sql.param([...sessionIds])}::uuid[])
    order by session_id, part
  `);
  return [...rows];
}

export async function videoById(
  tx: Tx,
  orgId: string,
  id: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<VideoRow | undefined> {
  const rows = await tx.execute<VideoRow>(sql`
    select ${VIDEO_COLUMNS} from packing.videos where org_id = ${orgId} and id = ${id}
    ${options.forUpdate === true ? sql`for update` : sql``}
  `);
  return rows[0];
}

/** Register a part under the browser's id, numbered after the session's others. */
export async function insertVideo(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly sessionId: string;
    readonly recordedBy: string;
    readonly startedAt: Date;
    readonly mime: string;
    /** M51 (D-932): the lot's recording, or null for a part filmed before M51. */
    readonly recordingId?: string | null;
    readonly lotNo?: number;
  },
): Promise<VideoRow> {
  const rows = await tx.execute<VideoRow>(sql`
    insert into packing.videos
      (id, org_id, session_id, part, recorded_by, started_at, mime, recording_id, lot_no)
    values (
      ${input.id}, ${input.orgId}, ${input.sessionId},
      (select coalesce(max(part), 0) + 1 from packing.videos
        where org_id = ${input.orgId} and session_id = ${input.sessionId}),
      ${input.recordedBy}, ${input.startedAt.toISOString()}::timestamptz, ${input.mime},
      ${input.recordingId ?? null}::uuid, ${input.lotNo ?? 1}
    )
    returning ${VIDEO_COLUMNS}
  `);
  const row = rows[0];
  if (row === undefined) throw new Error('a packing video was not registered');
  return row;
}

export async function attachVideoFile(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly fileId: string;
    readonly durationMs: number;
    readonly sizeBytes: number;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update packing.videos
       set file_id = ${input.fileId}, duration_ms = ${input.durationMs},
           size_bytes = ${input.sizeBytes}, uploaded_at = now(), updated_at = now()
     where org_id = ${input.orgId} and id = ${input.id} and file_id is null and deleted_at is null
    returning id
  `);
  return rows.length === 1;
}

/** The retention job's record: the file gone, which file and why (D-612). */
export async function markVideoDeleted(
  tx: Tx,
  input: { readonly orgId: string; readonly id: string; readonly reason: string },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update packing.videos
       set deleted_file_id = file_id, file_id = null, deleted_at = now(),
           deleted_reason = ${input.reason}, updated_at = now()
     where org_id = ${input.orgId} and id = ${input.id} and file_id is not null
    returning id
  `);
  return rows.length === 1;
}

/** Every part that still holds a file, with its session's order: what retention looks at. */
export async function attachedVideos(
  tx: Tx,
  orgId: string,
): Promise<
  {
    readonly id: string;
    readonly file_id: string;
    readonly order_id: string;
    readonly session_id: string;
    /** M51 (D-935): a return's video is kept from its receipt. */
    readonly kind: SessionKind;
    readonly completed_at: Date | string | null;
  }[]
> {
  const rows = await tx.execute<{
    id: string;
    file_id: string;
    order_id: string;
    session_id: string;
    kind: SessionKind;
    completed_at: Date | string | null;
  }>(sql`
    select v.id, v.file_id, s.order_id, v.session_id, s.kind, s.completed_at
    from packing.videos v
    join packing.sessions s on s.org_id = v.org_id and s.id = v.session_id
    where v.org_id = ${orgId} and v.file_id is not null
    order by v.created_at
  `);
  return [...rows];
}

/**
 * Of these files, the ones a part still names: attached, or deleted by retention (M38b audit,
 * the orphan sweep). Whatever is not returned belongs to no recording.
 */
export async function referencedFileIds(
  tx: Tx,
  orgId: string,
  fileIds: readonly string[],
): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set();
  const ids = sql`(${sql.param([...fileIds])}::uuid[])`;
  const rows = await tx.execute<{ id: string }>(sql`
    select file_id as id from packing.videos
    where org_id = ${orgId} and file_id = any ${ids}
    union
    select deleted_file_id as id from packing.videos
    where org_id = ${orgId} and deleted_file_id = any ${ids}
  `);
  return new Set(rows.map((row) => row.id));
}

export interface SessionSummaryRow extends SessionRow {
  readonly scans: number;
  readonly accepted: number;
  readonly removed: number;
  readonly mismatches: number;
}

/**
 * The newest sessions with their scan counts, for the recent list, of orders `orderInScope`
 * admits: the orders module's condition on `s.order_id` (the caller's scope), applied before
 * the limit so a sales agent sees their own newest, not their share of everyone's.
 */
export async function recentSessions(
  tx: Tx,
  orgId: string,
  options: {
    readonly limit: number;
    readonly status: SessionStatus | undefined;
    readonly orderInScope: SQL;
    readonly kind?: SessionKind;
  },
): Promise<SessionSummaryRow[]> {
  const rows = await tx.execute<SessionSummaryRow>(sql`
    select s.id, s.order_id, s.order_no, s.status, s.video_required, s.started_by, s.started_at,
           s.completed_by, s.completed_at, s.camera_id, s.recording_from, s.recording_to,
           s.recording_by, s.terminal_id, s.kind,
           count(c.id)::int as scans,
           count(c.id) filter (where c.outcome = 'accepted')::int as accepted,
           count(c.id) filter (where c.outcome = 'removed')::int as removed,
           count(c.id) filter (
             where c.outcome in ('unknown_code', 'wrong_item', 'wrong_variant', 'over')
           )::int as mismatches
    from packing.sessions s
    left join packing.scans c on c.org_id = s.org_id and c.session_id = s.id
    where s.org_id = ${orgId} and s.kind = ${options.kind ?? 'pack'}
      and ${options.orderInScope}
      ${options.status === undefined ? sql`` : sql`and s.status = ${options.status}`}
    group by s.id
    order by s.started_at desc, s.id
    limit ${options.limit}
  `);
  return [...rows];
}

export interface SettingsRow extends Record<string, unknown> {
  readonly video_enabled: boolean;
  /** M51 (D-931): how long with no scan before a lot's video pauses. */
  readonly idle_pause_ms: number;
  /** M52 (D-941): above this many pieces a person confirming says how many lots; null never. */
  readonly lot_ask_above_pieces: number | null;
  readonly updated_by: string;
  readonly updated_at: Date | string;
}

export async function settingsOf(tx: Tx, orgId: string): Promise<SettingsRow | undefined> {
  const rows = await tx.execute<SettingsRow>(sql`
    select video_enabled, idle_pause_ms, lot_ask_above_pieces, updated_by, updated_at
    from packing.settings
    where org_id = ${orgId}
  `);
  return rows[0];
}

export async function saveSettings(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly videoEnabled: boolean;
    readonly idlePauseMs: number;
    readonly lotAskAbovePieces: number | null;
    readonly userId: string;
  },
): Promise<SettingsRow> {
  const rows = await tx.execute<SettingsRow>(sql`
    insert into packing.settings
      (org_id, video_enabled, idle_pause_ms, lot_ask_above_pieces, updated_by)
    values (${input.orgId}, ${input.videoEnabled}, ${input.idlePauseMs},
            ${input.lotAskAbovePieces}, ${input.userId})
    on conflict (org_id) do update
       set video_enabled = excluded.video_enabled, idle_pause_ms = excluded.idle_pause_ms,
           lot_ask_above_pieces = excluded.lot_ask_above_pieces,
           updated_by = excluded.updated_by, updated_at = now()
    returning video_enabled, idle_pause_ms, lot_ask_above_pieces, updated_by, updated_at
  `);
  const row = rows[0];
  if (row === undefined) throw new Error('the packing settings were not saved');
  return row;
}

/** Whether `userId` scanned any piece in this session (a participant of its packing). */
export async function scannedInSession(
  tx: Tx,
  orgId: string,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from packing.scans
      where org_id = ${orgId} and session_id = ${sessionId} and scanned_by = ${userId}
    ) as found
  `);
  return row?.found === true;
}
