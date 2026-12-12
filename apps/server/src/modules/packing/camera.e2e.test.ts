import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { withSystem } from '@elysium/db';
import { internalEan13 } from '@elysium/domain/barcode';
import {
  PACKING_CAMERA_MAX_MS,
  PACKING_CAMERA_PREROLL_MS,
  PACKING_RESUME_LEAD_MS,
} from '@elysium/domain/packing';
import { sql } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { AuditService } from '../../platform/audit/audit.service.js';
import { JobsRuntime } from '../../platform/jobs/jobs.runtime.js';
import { fakeFfmpeg } from '../../testing/fake-ffmpeg.js';
import {
  ORG_A,
  ORG_B,
  startHttpHarness,
  type HttpHarness,
  type RoleClient,
} from '../../testing/http-harness.js';
import { printLabelsForTest } from '../../testing/labels.js';
import { FILES_API, type FilesApi } from '../files/files.api.js';
import { resetFilesEnv } from '../files/files.config.js';
import { FILES_QUEUE_DEFINITIONS } from '../files/files.queues.js';
import { seedProductWithSkus } from '../inventory/inventory.testing.js';
import { applyOrderMigrations, seedCustomer, seedOrder } from '../orders/orders.testing.js';
import {
  CameraProcessService,
  type CameraProcessOptions,
} from './camera/camera-process.service.js';
import type { RecorderLog } from './camera/camera-recorder.js';
import { previewFile } from './camera/camera-preview.js';
import { segmentName } from './camera/segment-buffer.js';
import { PACKING_QUEUE_DEFINITIONS } from './packing.queues.js';

/**
 * The packing table's IP camera on real Postgres (M38c, D-668 to D-676).
 *
 * The camera's password is sealed and never returned, and only an org admin sets it; the
 * station chooses a camera when it opens an order; **only the first accepted scan** starts the
 * recording, two seconds before it, and no refused scan ever does; the finish ends it and
 * enqueues the cut in the same transaction; a recording left open is closed at fifteen
 * minutes; the camera process records with the opened password and never logs it, and cuts
 * the window into a private packing video filed as the session's camera part, which plays
 * and is kept and deleted like any other.
 */

const PASSWORD = 'Tapo!pa:ss w0rd';

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let admin: RoleClient;
let packer: RoleClient;
let sales: RoleClient;
let adminB: RoleClient;
let customerId = '';
let fake: Awaited<ReturnType<typeof fakeFfmpeg>>;
const suffix = randomUUID().slice(0, 6);
let barcodeSeq = 72_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

interface Sku {
  readonly id: string;
  readonly code: string;
  readonly barcode: string;
}
let shirtM: Sku;
let shirtL: Sku;
let cap: Sku;

type Json = Record<string, unknown>;

async function call(
  actor: RoleClient,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Json }> {
  const response = await actor.client.request(method, url, body === undefined ? {} : { body });
  return {
    status: response.statusCode,
    body: response.body === '' ? {} : (JSON.parse(response.body) as Json),
  };
}

async function withBarcodes(skus: readonly { id: string; code: string }[]): Promise<Sku[]> {
  const out: Sku[] = [];
  for (const sku of skus) {
    barcodeSeq += 1;
    const barcode = internalEan13(barcodeSeq);
    await withSystem(
      (tx) =>
        tx.execute(
          sql`update catalog.skus set barcode = ${barcode} where org_id = ${ORG_A} and id = ${sku.id}`,
        ),
      { orgId: ORG_A },
    );
    out.push({ ...sku, barcode });
  }
  return out;
}

async function confirmedOrder(lines: readonly { sku: Sku; qty: number }[]) {
  const order = await seedOrder(ORG_A, {
    status: 'confirmed',
    customerId,
    createdBy: admin.userId,
    lines: lines.map((line) => ({
      skuId: line.sku.id,
      skuCode: line.sku.code,
      productName: `Product ${line.sku.code}`,
      qty: line.qty,
      unitPricePoisha: 150_000n,
    })),
  });
  // The hub's order of work (D-928): the station opens an order whose label was printed.
  await printLabelsForTest({ orgId: ORG_A, orderId: order.id, userId: admin.userId });
  return order;
}

const scan = (actor: RoleClient, sessionId: string, code: string) =>
  call(actor, 'POST', `/v1/packing/sessions/${sessionId}/scans`, { scanId: randomUUID(), code });

/**
 * Opens an order at the table. Since M51 (D-930) the parcel's label starts the lot's recording
 * before any piece is taken: an order opened by its id has the label (its order number) scanned
 * next, as the packer does.
 */
async function openAt(actor: RoleClient, input: Record<string, unknown>) {
  const opened = await call(actor, 'POST', '/v1/packing/sessions', input);
  const body = opened.body as Record<string, unknown>;
  const session = body.session as { id: string; status: string; orderNo: string } | undefined;
  if ('orderId' in input && opened.status === 200 && session?.status === 'open') {
    const scans = (body.scans as { outcome: string }[] | undefined) ?? [];
    if (!scans.some((entry) => entry.outcome === 'label')) {
      await scan(actor, session.id, session.orderNo);
    }
  }
  return opened;
}

/** Switch off every camera of the brand (the brand records with at most eight at once). */
async function switchOffCameras(): Promise<void> {
  await withSystem(
    (tx) =>
      tx.execute(
        sql`update packing.cameras set enabled = false where org_id = ${ORG_A} and enabled`,
      ),
    { orgId: ORG_A },
  );
}

async function addCamera(name: string, password: string | null = PASSWORD): Promise<string> {
  // Each test's camera is the brand's one camera in use: the cap of eight is its own test.
  await switchOffCameras();
  const added = await call(admin, 'POST', '/v1/packing/cameras', {
    name,
    rtspUrl: 'rtsp://192.168.20.111:554/stream1',
    username: 'packing',
    ...(password === null ? {} : { password }),
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return String(added.body.id);
}

interface SessionWindow {
  camera_id: string | null;
  recording_from: Date | null;
  recording_to: Date | null;
  recording_by: string | null;
  completed_at: Date | null;
}

async function windowOf(sessionId: string): Promise<SessionWindow> {
  return withSystem(
    async (tx) => {
      const [row] = await tx.execute<SessionWindow & Record<string, unknown>>(sql`
        select camera_id, recording_from, recording_to, recording_by, completed_at
        from packing.sessions where id = ${sessionId}
      `);
      if (row === undefined) throw new Error('no session');
      return row;
    },
    { orgId: ORG_A },
  );
}

async function cutJobs(sessionId: string): Promise<number> {
  return withSystem(async (tx) => {
    const [row] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from pgboss.job
      where name = 'packing.camera_cut' and data -> 'payload' ->> 'sessionId' = ${sessionId}
    `);
    return row?.n ?? 0;
  });
}

async function firstAcceptedAt(sessionId: string): Promise<Date> {
  return withSystem(
    async (tx) => {
      const [row] = await tx.execute<{ at: Date }>(sql`
        select scanned_at as at from packing.scans
        where session_id = ${sessionId} and outcome = 'accepted' order by scanned_at limit 1
      `);
      if (row === undefined) throw new Error('no accepted scan');
      return new Date(row.at);
    },
    { orgId: ORG_A },
  );
}

interface LotRecording {
  readonly id: string;
  readonly cameraId: string | null;
  readonly fromMs: number;
  readonly toMs: number | null;
  readonly by: string;
  readonly stopReason: string | null;
}

/**
 * Lot 1's recording (M51, D-930, D-936): the parcel's label starts it, never a piece; Finish,
 * the label again or the fifteen minutes stop it. Since M51 no session gets M38c's window.
 */
async function recordingOf(sessionId: string): Promise<LotRecording> {
  return withSystem(
    async (tx) => {
      const [row] = await tx.execute<{
        id: string;
        camera_id: string | null;
        started_at: Date;
        stopped_at: Date | null;
        started_by: string;
        stop_reason: string | null;
      }>(sql`
        select id, camera_id, started_at, stopped_at, started_by, stop_reason
        from packing.recordings where session_id = ${sessionId} and lot_no = 1
        order by take desc limit 1
      `);
      if (row === undefined) throw new Error('no recording');
      return {
        id: row.id,
        cameraId: row.camera_id,
        fromMs: new Date(row.started_at).getTime(),
        toMs: row.stopped_at === null ? null : new Date(row.stopped_at).getTime(),
        by: row.started_by,
        stopReason: row.stop_reason,
      };
    },
    { orgId: ORG_A },
  );
}

async function labelScanAt(sessionId: string): Promise<Date> {
  return withSystem(
    async (tx) => {
      const [row] = await tx.execute<{ at: Date }>(sql`
        select scanned_at as at from packing.scans
        where session_id = ${sessionId} and outcome = 'label' order by scanned_at limit 1
      `);
      if (row === undefined) throw new Error('no label scan');
      return new Date(row.at);
    },
    { orgId: ORG_A },
  );
}

/** A camera process of the test's own, its ffmpeg the stand-in. */
function cameraProcess(
  options: {
    bufferRoot: string;
    mode?: 'segments' | 'auth' | 'concat';
    record?: string;
    now?: () => number;
    files?: FilesApi;
  } & Partial<
    Pick<
      CameraProcessOptions,
      | 'brandSlug'
      | 'freeBytes'
      | 'minFreeBytes'
      | 'maxBufferBytes'
      | 'partMaxBytes'
      | 'previewRoot'
      | 'previewFfmpeg'
    >
  >,
  log: RecorderLog = { info: () => undefined, warn: () => undefined, error: () => undefined },
): CameraProcessService {
  const service = new CameraProcessService(
    options.files ?? harness.app.get<FilesApi>(FILES_API, { strict: false }),
    new AuditService(),
  );
  const { bufferRoot, mode, record, now, files: _files, ...rest } = options;
  service.configure({
    bufferRoot,
    ffmpeg: fake.command(mode ?? 'concat', record),
    log,
    cutPollMs: 100,
    // Plenty of disk unless a test says otherwise.
    freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
    ...(now === undefined ? {} : { now }),
    ...rest,
  });
  return service;
}

/** Footage in a camera's buffer: one-second segments covering [from, to]. */
async function footage(
  service: CameraProcessService,
  cameraId: string,
  fromMs: number,
  toMs: number,
): Promise<void> {
  const buffer = service.bufferFor(ORG_A, cameraId);
  await buffer.ensure();
  for (let start = fromMs; start < toMs; start += 1000) {
    await writeFile(path.join(buffer.dir, segmentName(start, start + 1000)), Buffer.alloc(2048, 9));
  }
}

const processes: CameraProcessService[] = [];
afterEach(async () => {
  for (const service of processes.splice(0)) await service.stopAll();
});

let previewRoot = '';

beforeAll(async () => {
  // Before the harness parses the server's environment: where the API reads preview frames.
  previewRoot = await mkdtemp(path.join(tmpdir(), 'elysium-camera-preview-'));
  process.env.CAMERA_PREVIEW_DIR = previewRoot;
  process.env.STORAGE_DRIVER = 'local';
  process.env.STORAGE_LOCAL_ROOT = await mkdtemp(path.join(tmpdir(), 'elysium-camera-files-'));
  resetFilesEnv();
  fake = await fakeFfmpeg();

  harness = await startHttpHarness('pack-camera');
  await applyOrderMigrations();
  jobs = await JobsRuntime.start({
    role: 'worker',
    connectionString: harness.database.ownerUrl,
    appRole: 'erp_app',
    queues: [...FILES_QUEUE_DEFINITIONS, ...PACKING_QUEUE_DEFINITIONS],
    logger: pino({ level: 'silent' }),
    pollingIntervalSeconds: 0.5,
  });

  admin = await harness.asRole('org_admin', ORG_A);
  packer = await harness.asRole('warehouse', ORG_A);
  sales = await harness.asRole('sales', ORG_A);
  adminB = await harness.asRole('org_admin', ORG_B);

  const shirt = await seedProductWithSkus(ORG_A, `cs${suffix}`, 2);
  [shirtM, shirtL] = (await withBarcodes(shirt.skus)) as [Sku, Sku];
  const caps = await seedProductWithSkus(ORG_A, `cc${suffix}`, 1);
  [cap] = (await withBarcodes(caps.skus)) as [Sku];
  customerId = await seedCustomer(ORG_A, { phoneE164: '+8801711000444', name: 'Rahim Uddin' });
}, 300_000);

afterAll(async () => {
  await jobs?.stop();
  await harness?.close();
}, 60_000);

describe('IP camera settings (D-668, D-669)', () => {
  it('seals the password, never returns it, and shows only that it is set', async () => {
    const id = await addCamera(`Table ${suffix}`);
    const listed = await call(admin, 'GET', '/v1/packing/cameras');
    expect(listed.status).toBe(200);
    const camera = (listed.body.cameras as Json[]).find((entry) => entry.id === id);
    expect(camera).toMatchObject({
      name: `Table ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      enabled: true,
      passwordSet: true,
      state: 'offline',
    });
    expect(String(camera?.passwordFingerprint)).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(listed.body)).not.toContain(PASSWORD);

    // At rest: ciphertext, not the password.
    const stored = await withSystem(
      async (tx) =>
        (
          await tx.execute<{ sealed: Buffer; key_id: string }>(sql`
            select password_sealed as sealed, key_id from packing.cameras where id = ${id}
          `)
        )[0],
      { orgId: ORG_A },
    );
    expect(Buffer.from(stored?.sealed ?? []).includes(Buffer.from(PASSWORD))).toBe(false);
    expect(stored?.key_id).toBeTruthy();

    // The audit says a password was set; it never says which.
    const audit = await withSystem(
      async (tx) =>
        tx.execute<{ entry: string }>(sql`
          select row_to_json(a)::text as entry from audit.audit_log a
          where org_id = ${ORG_A} and entity_id = ${id}
        `),
      { orgId: ORG_A },
    );
    expect(audit.length).toBeGreaterThan(0);
    for (const row of audit) expect(row.entry).not.toContain(PASSWORD);

    // Keep, replace, remove.
    const kept = await call(admin, 'PUT', `/v1/packing/cameras/${id}`, {
      name: `Table ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream2',
      username: 'packing',
      enabled: true,
    });
    expect(kept.body).toMatchObject({
      passwordSet: true,
      rtspUrl: 'rtsp://192.168.20.111:554/stream2',
    });
    expect(kept.body.passwordFingerprint).toBe(camera?.passwordFingerprint);
    const replaced = await call(admin, 'PUT', `/v1/packing/cameras/${id}`, {
      name: `Table ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      password: 'another one',
      enabled: true,
    });
    expect(replaced.body.passwordFingerprint).not.toBe(camera?.passwordFingerprint);
    const removed = await call(admin, 'PUT', `/v1/packing/cameras/${id}`, {
      name: `Table ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      password: null,
      enabled: false,
    });
    expect(removed.body).toMatchObject({
      passwordSet: false,
      passwordFingerprint: null,
      enabled: false,
    });
  });

  it('lets only an org admin change cameras, shows packers names and states only, and keeps brands apart', async () => {
    const id = await addCamera(`Desk ${suffix}`);
    const body = { name: 'X', rtspUrl: 'rtsp://10.0.0.9/stream1', enabled: true };
    expect((await call(packer, 'POST', '/v1/packing/cameras', body)).status).toBe(403);
    expect((await call(packer, 'PUT', `/v1/packing/cameras/${id}`, body)).status).toBe(403);
    expect((await call(sales, 'POST', '/v1/packing/cameras', body)).status).toBe(403);

    const seen = await call(packer, 'GET', '/v1/packing/cameras');
    expect(seen.status).toBe(200);
    const camera = (seen.body.cameras as Json[]).find((entry) => entry.id === id);
    expect(camera).toMatchObject({ id, name: `Desk ${suffix}`, state: 'offline' });
    expect(camera).not.toHaveProperty('rtspUrl');
    expect(camera).not.toHaveProperty('username');
    expect(camera).not.toHaveProperty('passwordFingerprint');
    expect(seen.body.canEdit).toBe(false);

    // Another brand neither sees nor changes it.
    const other = await call(adminB, 'GET', '/v1/packing/cameras');
    expect((other.body.cameras as Json[]).some((entry) => entry.id === id)).toBe(false);
    expect((await call(adminB, 'PUT', `/v1/packing/cameras/${id}`, body)).status).toBe(404);
  });

  it('refuses credentials inside the address and a name already used', async () => {
    const inside = await call(admin, 'POST', '/v1/packing/cameras', {
      name: `Leak ${suffix}`,
      rtspUrl: 'rtsp://admin:secret@192.168.20.111:554/stream1',
    });
    expect(inside.status).toBe(400);
    expect(JSON.stringify(inside.body)).toMatch(/own fields/);
    await addCamera(`Twin ${suffix}`, null);
    const twin = await call(admin, 'POST', '/v1/packing/cameras', {
      name: `Twin ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.112/stream1',
    });
    expect(twin.status).toBe(409);
  });
});

describe('the recording window (D-670, D-671): the owner’s catch', () => {
  // M51 (D-930, D-936) moved the start from the first accepted piece to the parcel's label: a
  // lot's recording, not M38c's session window, which no session opened since gets.
  it('starts at the label that opens the order, never at a piece, and the finish stops it and enqueues its cut', async () => {
    const cameraId = await addCamera(`Window ${suffix}`);
    const order = await confirmedOrder([{ sku: shirtM, qty: 2 }]);
    // The parcel's label opens the order at the table, and starts lot 1's recording.
    const opened = await openAt(packer, {
      code: order.orderNo,
      cameraId,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const sessionId = String((opened.body.session as Json).id);
    expect(opened.body.session).toMatchObject({ cameraId, recordingFrom: null });
    const started = await recordingOf(sessionId);
    expect(started).toMatchObject({ cameraId, by: packer.userId, toMs: null });
    expect(started.fromMs).toBe((await labelScanAt(sessionId)).getTime());

    // Refused pieces and the pieces themselves never move it; the old window is never used.
    expect((await scan(packer, sessionId, shirtL.barcode)).body.outcome).toBe('wrong_variant');
    expect((await scan(packer, sessionId, cap.barcode)).body.outcome).toBe('wrong_item');
    expect((await scan(packer, sessionId, 'NO-SUCH-CODE')).body.outcome).toBe('unknown_code');
    expect((await scan(packer, sessionId, shirtM.barcode)).body.outcome).toBe('accepted');
    expect((await scan(packer, sessionId, shirtM.barcode)).body.outcome).toBe('accepted');
    expect((await scan(packer, sessionId, shirtM.barcode)).body.outcome).toBe('over');
    expect(await recordingOf(sessionId)).toEqual(started);
    expect((await windowOf(sessionId)).recording_from).toBeNull();

    // The camera is fixed now.
    const other = await addCamera(`Other ${suffix}`);
    const reopened = await openAt(packer, {
      orderId: order.id,
      cameraId: other,
    });
    expect(reopened.body.session).toMatchObject({ cameraId });

    // The finish stops it and enqueues the cut, in the same transaction.
    expect(await cutJobs(sessionId)).toBe(0);
    const done = await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const ended = await recordingOf(sessionId);
    expect(ended.stopReason).toBe('finished');
    expect(ended.toMs).toBe(new Date((await windowOf(sessionId)).completed_at ?? 0).getTime());
    expect(await cutJobs(sessionId)).toBe(1);
  });

  it('never records a packing whose only scans were refused, and enqueues nothing for it', async () => {
    const cameraId = await addCamera(`Refused ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    for (const code of [shirtM.barcode, shirtL.barcode, 'NOPE'])
      await scan(packer, sessionId, code);
    expect((await windowOf(sessionId)).recording_from).toBeNull();
    expect(await cutJobs(sessionId)).toBe(0);
  });

  it('records with the desk’s own camera when none is chosen, and refuses a camera that is off', async () => {
    const off = await addCamera(`Off ${suffix}`);
    await call(admin, 'PUT', `/v1/packing/cameras/${off}`, {
      name: `Off ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      enabled: false,
    });
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const refused = await openAt(packer, {
      orderId: order.id,
      cameraId: off,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PACKING_CAMERA_INVALID');
    const own = await openAt(packer, {
      orderId: order.id,
      cameraId: null,
    });
    const sessionId = String((own.body.session as Json).id);
    await scan(packer, sessionId, cap.barcode);
    expect((await windowOf(sessionId)).recording_from).toBeNull();
    expect((await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`)).status).toBe(
      200,
    );
    expect(await cutJobs(sessionId)).toBe(0);
  });

  it('holds the recording in the database: its start and camera fixed, inside fifteen minutes, no window by hand', async () => {
    const cameraId = await addCamera(`Triggers ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    const refusal = async (statement: ReturnType<typeof sql>) => {
      try {
        await withSystem((tx) => tx.execute(statement), { orgId: ORG_A });
      } catch (error) {
        const words: string[] = [];
        for (let current: unknown = error; current instanceof Error; current = current.cause) {
          words.push(current.message);
        }
        return words.join(' | ');
      }
      return 'not refused';
    };
    const { id } = await recordingOf(sessionId);
    expect(
      await refusal(
        sql`update packing.recordings set started_at = started_at - interval '1 minute' where id = ${id}`,
      ),
    ).toMatch(/start are fixed/);
    expect(
      await refusal(sql`update packing.recordings set camera_id = null where id = ${id}`),
    ).toMatch(/start are fixed/);
    expect(
      await refusal(sql`
        update packing.recordings
           set stopped_at = started_at + interval '20 minutes', stopped_by = ${packer.userId},
               stop_reason = 'finished'
         where id = ${id}
      `),
    ).toMatch(/packing_recordings_stop/);
    // Nor does M38c's window start by hand beside it.
    expect(
      await refusal(sql`
        update packing.sessions set recording_from = now(), recording_by = ${packer.userId}
         where id = ${sessionId}
      `),
    ).not.toBe('not refused');
  });
});

describe('the camera process (D-672, D-673)', () => {
  it('closes a recording left open at fifteen minutes and enqueues its cut', async () => {
    const cameraId = await addCamera(`Timeout ${suffix}`);
    const order = await confirmedOrder([{ sku: shirtM, qty: 2 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, shirtM.barcode);
    const from = (await recordingOf(sessionId)).fromMs;

    const early = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      now: () => from + PACKING_CAMERA_MAX_MS - 1_000,
    });
    await early.closeTimedOut();
    expect((await recordingOf(sessionId)).toMs).toBeNull();

    const late = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      now: () => from + PACKING_CAMERA_MAX_MS + 60_000,
    });
    expect(await late.closeTimedOut()).toBeGreaterThanOrEqual(1);
    expect(await recordingOf(sessionId)).toMatchObject({
      toMs: from + PACKING_CAMERA_MAX_MS,
      stopReason: 'timed_out',
    });
    expect(await cutJobs(sessionId)).toBe(1);
    // Finishing afterwards keeps the fifteen minutes and enqueues nothing more.
    await scan(packer, sessionId, shirtM.barcode);
    const done = await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await recordingOf(sessionId)).toMs).toBe(from + PACKING_CAMERA_MAX_MS);
    expect(await cutJobs(sessionId)).toBe(1);
  });

  it('cuts the window into a private packing video, filed under the packer, that plays like any other', async () => {
    const cameraId = await addCamera(`Cut ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    const recording = await recordingOf(sessionId);
    const from = recording.fromMs;
    const to = recording.toMs ?? 0;

    const bufferRoot = await mkdtemp(path.join(tmpdir(), 'erp-cam-'));
    const service = cameraProcess({ bufferRoot });
    processes.push(service);
    // The buffer holds from ten seconds before the recording to five after it.
    await footage(service, cameraId, from - 10_000, to + 5_000);
    expect(await service.cut(ORG_A, sessionId, undefined, recording.id)).toBe('cut');
    // Done once: a retried job changes nothing.
    expect(await service.cut(ORG_A, sessionId, undefined, recording.id)).toBe('already');

    const record = await call(admin, 'GET', `/v1/packing/orders/${order.id}`);
    expect(record.status).toBe(200);
    const videos = record.body.videos as Json[];
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({
      state: 'uploaded',
      mime: 'video/mp4',
      source: 'camera',
      cameraId,
      recordedBy: { id: packer.userId },
    });
    expect(new Date(String(videos[0]?.startedAt)).getTime()).toBeLessThanOrEqual(from);
    expect(record.body.video).toBe('uploaded');

    // The file is a private packing video, owned by the packer, played through a signed URL.
    const fileRow = await withSystem(
      async (tx) =>
        (
          await tx.execute<{ purpose: string; visibility: string; status: string; owner: string }>(
            sql`
              select f.purpose, f.visibility::text as visibility, f.status::text as status,
                     f.owner_user_id as owner
              from packing.videos v join files.objects f on f.org_id = v.org_id and f.id = v.file_id
              where v.session_id = ${sessionId}
            `,
          )
        )[0],
      { orgId: ORG_A },
    );
    expect(fileRow).toEqual({
      purpose: 'packing-video',
      visibility: 'private',
      status: 'stored',
      owner: packer.userId,
    });
    const played = await call(admin, 'GET', `/v1/packing/videos/${String(videos[0]?.id)}/url`);
    expect(played.status, JSON.stringify(played.body)).toBe(200);
    expect(played.body.mime).toBe('video/mp4');
    expect(
      (await call(sales, 'GET', `/v1/packing/videos/${String(videos[0]?.id)}/url`)).status,
    ).toBe(404);

    // The cut is audited, and the window's footage is free to go now.
    const audits = await withSystem(
      async (tx) =>
        tx.execute<{ action: string }>(sql`
          select action from audit.audit_log where entity_id = ${sessionId}
            and action = 'packing.camera_video_cut'
        `),
      { orgId: ORG_A },
    );
    expect(audits).toHaveLength(1);
    // Cut and filed, the window waits for nothing: five minutes on, its footage is gone.
    const later = cameraProcess({ bufferRoot, now: () => to + 5 * 60_000 });
    later.bufferFor(ORG_A, cameraId);
    expect(await later.prune()).toBeGreaterThan(0);
    expect(await later.bufferFor(ORG_A, cameraId).segments()).toEqual([]);
  });

  it('keeps a waiting window’s footage when it prunes, and says so when there is none to cut', async () => {
    const cameraId = await addCamera(`Prune ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    const recording = await recordingOf(sessionId);
    const from = recording.fromMs;

    // Ten minutes on, the recording still running: the buffer keeps it from the lead before
    // its start (D-931).
    const service = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      now: () => from + 10 * 60_000,
    });
    processes.push(service);
    await footage(service, cameraId, from - 120_000, from + 10 * 60_000);
    await service.prune();
    const kept = await service.bufferFor(ORG_A, cameraId).segments();
    expect(kept.some((segment) => segment.startMs <= from && segment.endMs > from)).toBe(true);
    expect(kept.every((segment) => segment.endMs >= from - PACKING_RESUME_LEAD_MS)).toBe(true);
    expect(kept.length).toBeLessThan(700);

    // A finished packing whose camera filmed nothing: the cut says so and files nothing.
    await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    // The cut waits for footage a few seconds; a clock that runs fast keeps the test short.
    let skew = 0;
    const empty = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      now: () => Date.now() + (skew += 2_000),
    });
    processes.push(empty);
    const waited = Date.now();
    expect(await empty.cut(ORG_A, sessionId, undefined, recording.id)).toBe('no_footage');
    expect(Date.now() - waited).toBeLessThan(10_000);
    const record = await call(admin, 'GET', `/v1/packing/orders/${order.id}`);
    expect(record.body.videos).toEqual([]);
  });

  it('records each enabled camera with its opened password, reports it ready, and never logs the password', async () => {
    const cameraId = await addCamera(`Live ${suffix}`);
    const argsFile = path.join(fake.dir, `args-live-${suffix}.jsonl`);
    const lines: string[] = [];
    const keep = (fields: Record<string, unknown>, message: string) => {
      lines.push(`${message} ${JSON.stringify(fields)}`);
    };
    const service = cameraProcess(
      {
        bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
        mode: 'segments',
        record: argsFile,
      },
      { info: keep, warn: keep, error: keep },
    );
    processes.push(service);
    await service.reload();
    expect(service.recording()).toContain(cameraId);
    const deadline = Date.now() + 10_000;
    for (;;) {
      await service.reportAll();
      const listed = await call(packer, 'GET', '/v1/packing/cameras');
      const state = (listed.body.cameras as Json[]).find((entry) => entry.id === cameraId)?.state;
      if (state === 'ready') break;
      if (Date.now() > deadline) throw new Error(`camera never became ready (${String(state)})`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // The opened password reached ffmpeg through its private list, never its command line.
    const given = (await readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; address: string });
    expect(given.map((run) => run.address)).toContain(
      `rtsp://packing:${encodeURIComponent(PASSWORD)}@192.168.20.111:554/stream1`,
    );
    for (const run of given) expect(run.args.join(' ')).not.toContain(encodeURIComponent(PASSWORD));
    expect(lines.join('\n')).not.toContain(PASSWORD);
    expect(lines.join('\n')).not.toContain(encodeURIComponent(PASSWORD));

    // Switched off in the settings: the next reload stops it.
    await call(admin, 'PUT', `/v1/packing/cameras/${cameraId}`, {
      name: `Live ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      enabled: false,
    });
    await service.reload();
    expect(service.recording()).not.toContain(cameraId);
  });
});

describe('the IP camera after the ledger audit (M38c)', () => {
  const moved = (id: string, body: Json) => call(admin, 'PUT', `/v1/packing/cameras/${id}`, body);

  it('asks for the password again when the address moves to another host or port (W2)', async () => {
    const id = await addCamera(`Move ${suffix}`);
    const base = { name: `Move ${suffix}`, username: 'packing', enabled: true };
    // Another stream on the same camera keeps the password; so does the default port written out.
    for (const rtspUrl of [
      'rtsp://192.168.20.111:554/stream2',
      'rtsp://192.168.20.111/stream2',
      'rtsp://192.168.20.111:554/stream1',
    ]) {
      const kept = await moved(id, { ...base, rtspUrl });
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
      expect(kept.body.passwordSet).toBe(true);
    }
    // Another host or another port: refused unless the password comes with it.
    for (const rtspUrl of [
      'rtsp://192.168.20.99:554/stream1',
      'rtsp://192.168.20.111:8554/stream1',
      'rtsp://cam.elsewhere.example/stream1',
    ]) {
      const refused = await moved(id, { ...base, rtspUrl });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('PACKING_CAMERA_PASSWORD_REQUIRED');
    }
    const still = ((await call(admin, 'GET', '/v1/packing/cameras')).body.cameras as Json[]).find(
      (entry) => entry.id === id,
    );
    expect(still?.rtspUrl).toBe('rtsp://192.168.20.111:554/stream1');
    // Typed again, or removed: the move is made.
    const retyped = await moved(id, {
      ...base,
      rtspUrl: 'rtsp://192.168.20.99:554/stream1',
      password: 'typed again',
    });
    expect(retyped.status).toBe(200);
    expect(retyped.body.passwordSet).toBe(true);
    const removed = await moved(id, {
      ...base,
      rtspUrl: 'rtsp://192.168.20.98:554/stream1',
      password: null,
    });
    expect(removed.body).toMatchObject({ passwordSet: false });
    // With no password stored there is nothing to carry: a move needs nothing.
    expect((await moved(id, { ...base, rtspUrl: 'rtsp://192.168.20.97/stream1' })).status).toBe(
      200,
    );
  });

  it('records with at most eight cameras per brand (W6)', async () => {
    await switchOffCameras();
    const add = (name: string, enabled: boolean) =>
      call(admin, 'POST', '/v1/packing/cameras', {
        name,
        rtspUrl: 'rtsp://192.168.20.111:554/stream1',
        enabled,
      });
    const ids: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const added = await add(`Cap ${String(index)} ${suffix}`, true);
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      ids.push(String(added.body.id));
    }
    const ninth = await add(`Cap 8 ${suffix}`, true);
    expect(ninth.status).toBe(409);
    expect(ninth.body.code).toBe('PACKING_CAMERA_LIMIT');
    const spare = await add(`Cap 8 ${suffix}`, false);
    expect(spare.status).toBe(201);
    const on = {
      name: `Cap 8 ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      enabled: true,
    };
    expect((await moved(String(spare.body.id), on)).body.code).toBe('PACKING_CAMERA_LIMIT');
    await moved(ids[0] ?? '', {
      name: `Cap 0 ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      enabled: false,
    });
    expect((await moved(String(spare.body.id), on)).status).toBe(200);
    await switchOffCameras();
  });

  it('keeps a packing’s camera once a piece is in the box, and the database holds it (N1)', async () => {
    const cameraId = await addCamera(`Late ${suffix}`);
    const order = await confirmedOrder([{ sku: shirtM, qty: 2 }]);
    const own = await openAt(packer, {
      orderId: order.id,
      cameraId: null,
    });
    const sessionId = String((own.body.session as Json).id);
    expect((own.body.session as Json).cameraLocked).toBe(false);
    expect((await scan(packer, sessionId, shirtM.barcode)).body.outcome).toBe('accepted');
    const late = await openAt(packer, {
      orderId: order.id,
      cameraId,
    });
    expect(late.body.session).toMatchObject({ cameraId: null, cameraLocked: true });
    await expect(
      withSystem(
        (tx) =>
          tx.execute(
            sql`update packing.sessions set camera_id = ${cameraId} where id = ${sessionId}`,
          ),
        { orgId: ORG_A },
      ),
    ).rejects.toThrow();
    expect((await windowOf(sessionId)).camera_id).toBeNull();
  });

  it('records only from the first accepted scan, on a camera that is on (N2, N4)', async () => {
    const cameraId = await addCamera(`Off then on ${suffix}`);
    const order = await confirmedOrder([{ sku: shirtM, qty: 2 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    const settings = (enabled: boolean) => ({
      name: `Off then on ${suffix}`,
      rtspUrl: 'rtsp://192.168.20.111:554/stream1',
      username: 'packing',
      enabled,
    });
    // Switched off before the first piece: that piece goes in unfilmed.
    await moved(cameraId, settings(false));
    expect((await scan(packer, sessionId, shirtM.barcode)).body.outcome).toBe('accepted');
    expect((await windowOf(sessionId)).recording_from).toBeNull();
    // On again: the second piece is not the first, so nothing starts, and the scan is taken.
    await moved(cameraId, settings(true));
    const second = await scan(packer, sessionId, shirtM.barcode);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.outcome).toBe('accepted');
    expect((await windowOf(sessionId)).recording_from).toBeNull();
    // Nor can the database be told otherwise: a start not 2 s before the first accepted scan,
    // or by someone else than who scanned it.
    await expect(
      withSystem(
        (tx) =>
          tx.execute(sql`
            update packing.sessions
               set recording_from = now() - interval '1 minute', recording_by = ${packer.userId}
             where id = ${sessionId}
          `),
        { orgId: ORG_A },
      ),
    ).rejects.toThrow();
    const first = await firstAcceptedAt(sessionId);
    const twoBefore = new Date(first.getTime() - PACKING_CAMERA_PREROLL_MS).toISOString();
    await expect(
      withSystem(
        (tx) =>
          tx.execute(sql`
            update packing.sessions
               set recording_from = ${twoBefore}::timestamptz, recording_by = ${admin.userId}
             where id = ${sessionId}
          `),
        { orgId: ORG_A },
      ),
    ).rejects.toThrow();
    await switchOffCameras();
  });

  it('records only the deployment’s own brand, and only active brands (N3)', async () => {
    const cameraId = await addCamera(`Brand ${suffix}`);
    const slugOf = async (orgId: string) =>
      withSystem(
        async (tx) =>
          (
            await tx.execute<{ slug: string }>(
              sql`select slug from org.organizations where id = ${orgId}`,
            )
          )[0]?.slug ?? '',
      );
    const other = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      mode: 'segments',
      brandSlug: await slugOf(ORG_B),
    });
    processes.push(other);
    await other.reload();
    expect(other.recording()).not.toContain(cameraId);
    const own = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      mode: 'segments',
      brandSlug: await slugOf(ORG_A),
    });
    processes.push(own);
    await own.reload();
    expect(own.recording()).toContain(cameraId);
    await switchOffCameras();
  });

  it('stops buffering when the disk is low and says so on the camera (W6)', async () => {
    const cameraId = await addCamera(`Disk ${suffix}`);
    let free = 1024 * 1024 * 1024;
    const service = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      mode: 'segments',
      freeBytes: () => Promise.resolve(free),
      minFreeBytes: 5 * 1024 * 1024 * 1024,
    });
    processes.push(service);
    await service.reload();
    expect(service.recording()).not.toContain(cameraId);
    const listed = (await call(admin, 'GET', '/v1/packing/cameras')).body.cameras as Json[];
    expect(listed.find((entry) => entry.id === cameraId)).toMatchObject({
      state: 'offline',
      lastErrorCode: 'disk_low',
    });
    free = 50 * 1024 * 1024 * 1024;
    await service.reload();
    expect(service.recording()).toContain(cameraId);
    await switchOffCameras();
  });

  it('keeps a buffer under its byte cap without dropping a waiting window, and clears a dead cut’s files (W6)', async () => {
    const cameraId = await addCamera(`Cap bytes ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    const from = (await recordingOf(sessionId)).fromMs;
    const bufferRoot = await mkdtemp(path.join(tmpdir(), 'erp-cam-'));
    const service = cameraProcess({
      bufferRoot,
      now: () => from + 20_000,
      maxBufferBytes: 10 * 2048,
    });
    processes.push(service);
    // Footage from five minutes before the window to now: far over ten segments' worth.
    await footage(service, cameraId, from - 300_000, from + 20_000);
    // A dead cut's leftover.
    const cuts = path.join(bufferRoot, '.cuts');
    await mkdir(cuts, { recursive: true });
    await writeFile(path.join(cuts, 'cut-dead.mp4'), 'x');
    await utimes(path.join(cuts, 'cut-dead.mp4'), new Date(0), new Date(0));
    await service.prune();
    const kept = await service.bufferFor(ORG_A, cameraId).segments();
    // The waiting recording from the lead before its start is all kept, even over the cap;
    // older footage went.
    expect(kept.some((segment) => segment.startMs <= from && segment.endMs > from)).toBe(true);
    expect(kept.every((segment) => segment.endMs >= from - PACKING_RESUME_LEAD_MS)).toBe(true);
    expect(await readdir(cuts)).toEqual([]);
    await switchOffCameras();
  });

  it('files a part it cannot store as never arrived, once, and leaves no copies when a cut fails (N5)', async () => {
    const cameraId = await addCamera(`Big ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    const recording = await recordingOf(sessionId);
    const from = recording.fromMs;
    const to = recording.toMs ?? 0;

    // A cut that fails after storing its first part leaves no file behind for the retry.
    const real = harness.app.get<FilesApi>(FILES_API, { strict: false });
    let stores = 0;
    const failing: FilesApi = {
      isPublicAsset: real.isPublicAsset.bind(real),
      fileFacts: real.fileFacts.bind(real),
      signCheckedDownload: real.signCheckedDownload.bind(real),
      forget: real.forget.bind(real),
      filesOfPurposeBefore: real.filesOfPurposeBefore.bind(real),
      publicImage: real.publicImage.bind(real),
      storedBytes: real.storedBytes.bind(real),
      storeProduced: async (input) => {
        stores += 1;
        if (stores === 2) throw new Error('storage went away');
        return real.storeProduced(input);
      },
    };
    const bufferRoot = await mkdtemp(path.join(tmpdir(), 'erp-cam-'));
    const flaky = cameraProcess({ bufferRoot, files: failing, partMaxBytes: 3 * 2048 });
    processes.push(flaky);
    await footage(flaky, cameraId, from - 3_000, to + 5_000);
    const filesBefore = await packingVideoFiles();
    await expect(flaky.cut(ORG_A, sessionId, undefined, recording.id)).rejects.toThrow(
      /storage went away/,
    );
    expect(await packingVideoFiles()).toEqual(filesBefore);

    // One segment over the ceiling: that part is filed as never arrived, the rest as video.
    const big = cameraProcess({ bufferRoot, partMaxBytes: 3 * 2048 });
    processes.push(big);
    const buffer = big.bufferFor(ORG_A, cameraId);
    const segments = await buffer.segments();
    const middle = segments.find((segment) => segment.startMs > from);
    expect(middle).toBeDefined();
    if (middle !== undefined) await writeFile(buffer.pathOf(middle), Buffer.alloc(4 * 2048, 9));
    expect(await big.cut(ORG_A, sessionId, undefined, recording.id)).toBe('cut');
    expect(await big.cut(ORG_A, sessionId, undefined, recording.id)).toBe('already');
    const record = (await call(admin, 'GET', `/v1/packing/orders/${order.id}`)).body;
    const parts = record.videos as Json[];
    expect(parts.some((part) => part.state === 'waiting')).toBe(true);
    expect(parts.some((part) => part.state === 'uploaded')).toBe(true);
    const audit = await withSystem(
      async (tx) =>
        (
          await tx.execute<{ after: { parts: { skipped: string | null }[] } }>(sql`
            select after from audit.audit_log
            where entity_id = ${sessionId} and action = 'packing.camera_video_cut'
          `)
        )[0],
      { orgId: ORG_A },
    );
    expect(audit?.after.parts.map((part) => part.skipped)).toContain('segment_too_large');
    await switchOffCameras();
  });
});

/** Every packing video file of the brand, by id. */
async function packingVideoFiles(): Promise<string[]> {
  return withSystem(
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select id from files.objects where org_id = ${ORG_A} and purpose = 'packing-video'
          order by id
        `)
      ).map((row) => row.id),
    { orgId: ORG_A },
  );
}

describe('deleting a camera and its live preview (D-683, D-684)', () => {
  const settingsOf = (name: string) => ({
    name,
    rtspUrl: 'rtsp://192.168.20.111:554/stream1',
    username: 'packing',
    enabled: true,
  });

  it('deletes a camera for good and keeps its past videos playing; refused while it records', async () => {
    const cameraId = await addCamera(`Gone ${suffix}`);
    const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const sessionId = String(
      ((await openAt(packer, { orderId: order.id, cameraId })).body.session as Json).id,
    );
    await scan(packer, sessionId, cap.barcode);
    // Recording now: refused.
    const busy = await call(admin, 'DELETE', `/v1/packing/cameras/${cameraId}`);
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('PACKING_CAMERA_IN_USE');
    expect((await call(packer, 'DELETE', `/v1/packing/cameras/${cameraId}`)).status).toBe(403);

    // Finished and cut: its video is there.
    await call(packer, 'POST', `/v1/packing/sessions/${sessionId}/complete`);
    const recording = await recordingOf(sessionId);
    const from = recording.fromMs;
    const to = recording.toMs ?? 0;
    const service = cameraProcess({ bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')) });
    processes.push(service);
    await footage(service, cameraId, from - 3_000, to + 5_000);
    expect(await service.cut(ORG_A, sessionId, undefined, recording.id)).toBe('cut');

    // An idle packing that chose it, its label not yet scanned, falls back to the desk's own
    // camera.
    const idleOrder = await confirmedOrder([{ sku: cap, qty: 1 }]);
    const idle = String(
      (
        (await call(packer, 'POST', '/v1/packing/sessions', { orderId: idleOrder.id, cameraId }))
          .body.session as Json
      ).id,
    );

    const deleted = await call(admin, 'DELETE', `/v1/packing/cameras/${cameraId}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body).toEqual({ id: cameraId, deleted: true });
    const listed = (await call(admin, 'GET', '/v1/packing/cameras')).body.cameras as Json[];
    expect(listed.some((entry) => entry.id === cameraId)).toBe(false);
    const row = await withSystem(
      async (tx) =>
        (
          await tx.execute<{
            enabled: boolean;
            sealed: Buffer | null;
            deleted_at: Date | null;
            deleted_by: string | null;
          }>(sql`
            select enabled, password_sealed as sealed, deleted_at, deleted_by
            from packing.cameras where id = ${cameraId}
          `)
        )[0],
      { orgId: ORG_A },
    );
    expect(row).toMatchObject({ enabled: false, sealed: null, deleted_by: admin.userId });
    expect(row?.deleted_at).not.toBeNull();
    expect((await windowOf(idle)).camera_id).toBeNull();
    // Gone from every use: not chosen, not changed, not deleted twice, not undeleted.
    const chosen = await openAt(packer, {
      orderId: idleOrder.id,
      cameraId,
    });
    expect(chosen.body.code).toBe('PACKING_CAMERA_INVALID');
    expect(
      (await call(admin, 'PUT', `/v1/packing/cameras/${cameraId}`, settingsOf(`Gone ${suffix}`)))
        .status,
    ).toBe(404);
    expect((await call(admin, 'DELETE', `/v1/packing/cameras/${cameraId}`)).status).toBe(404);
    await expect(
      withSystem(
        (tx) =>
          tx.execute(
            sql`update packing.cameras set deleted_at = null, deleted_by = null where id = ${cameraId}`,
          ),
        { orgId: ORG_A },
      ),
    ).rejects.toThrow();
    // Its name is free again, and the deletion is audited.
    expect(
      (await call(admin, 'POST', '/v1/packing/cameras', settingsOf(`Gone ${suffix}`))).status,
    ).toBe(201);
    const audits = await withSystem(
      async (tx) =>
        tx.execute<{ action: string; after: { sessionsReleased: string[] } }>(sql`
          select action, after from audit.audit_log
          where entity_id = ${cameraId} and action = 'packing.camera_deleted'
        `),
      { orgId: ORG_A },
    );
    // N3: the packings that fell back are named.
    expect(audits[0]?.after.sessionsReleased).toEqual([idle]);
    expect(audits).toHaveLength(1);
    // Its past video still plays.
    const record = await call(admin, 'GET', `/v1/packing/orders/${order.id}`);
    const part = (record.body.videos as Json[])[0];
    expect(part).toMatchObject({ source: 'camera', state: 'uploaded' });
    expect((await call(admin, 'GET', `/v1/packing/videos/${String(part?.id)}/url`)).status).toBe(
      200,
    );
    await switchOffCameras();
  });

  it('serves the newest live frame to whoever packs, keeps the preview wanted, and refuses a stale one', async () => {
    const cameraId = await addCamera(`Live view ${suffix}`);
    const url = `/v1/packing/cameras/${cameraId}/preview`;
    const accounts = await harness.asRole('accounts', ORG_A);
    expect((await call(accounts, 'GET', url)).status).toBe(403);

    // No frame yet: 204, no body (an answer, not an error), and the demand is written.
    const none = await call(packer, 'GET', url);
    expect(none.status).toBe(204);
    expect(none.body).toEqual({});
    const wanted = async () =>
      withSystem(
        async (tx) =>
          (
            await tx.execute<{ until: Date | null }>(sql`
              select preview_wanted_until as until from packing.cameras where id = ${cameraId}
            `)
          )[0]?.until ?? null,
        { orgId: ORG_A },
      );
    const first = await wanted();
    expect(first).not.toBeNull();
    expect(new Date(first ?? 0).getTime()).toBeGreaterThan(Date.now() + 10_000);
    await call(packer, 'GET', url);
    expect(await wanted()).toEqual(first);

    // A whole, fresh JPEG: served as it is, never cached.
    const file = previewFile(previewRoot, ORG_A, cameraId);
    await mkdir(path.dirname(file), { recursive: true });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    await writeFile(file, jpeg);
    const response = await packer.client.request('GET', url);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(Number(response.headers['content-length'])).toBe(jpeg.length);
    expect((await sales.client.request('GET', url)).statusCode).toBe(200);
    // Half-written, or older than five seconds: not live.
    await writeFile(file, jpeg.subarray(0, 6));
    expect((await call(packer, 'GET', url)).status).toBe(204);
    await writeFile(file, jpeg);
    const old = new Date(Date.now() - 10_000);
    await utimes(file, old, old);
    expect((await call(packer, 'GET', url)).status).toBe(204);
    // An unknown camera stays a 404.
    expect((await call(packer, 'GET', `/v1/packing/cameras/${randomUUID()}/preview`)).status).toBe(
      404,
    );
    // Another brand cannot see it.
    expect((await call(adminB, 'GET', url)).status).toBe(404);
    await switchOffCameras();
  });

  it('runs a camera’s preview while it is wanted and stops it twenty seconds after', async () => {
    const cameraId = await addCamera(`Preview run ${suffix}`);
    let clock = Date.now();
    const root = await mkdtemp(path.join(tmpdir(), 'erp-cam-preview-'));
    const service = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      mode: 'segments',
      previewRoot: root,
      previewFfmpeg: fake.command('frames'),
      now: () => clock,
    });
    processes.push(service);
    await service.reload();
    // Nobody looking: no preview.
    await service.syncPreviews();
    expect(service.previewing()).not.toContain(cameraId);
    // A station looks: it starts, and its frame appears.
    await call(packer, 'GET', `/v1/packing/cameras/${cameraId}/preview`);
    await service.syncPreviews();
    expect(service.previewing()).toContain(cameraId);
    const file = previewFile(root, ORG_A, cameraId);
    const deadline = Date.now() + 8_000;
    while (!existsSync(file)) {
      if (Date.now() > deadline) throw new Error('no preview frame');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Twenty seconds after the demand lapsed it stops, and its frame goes.
    clock = Date.now() + 15_000 + 19_000;
    await service.syncPreviews();
    expect(service.previewing()).toContain(cameraId);
    clock = Date.now() + 15_000 + 21_000;
    await service.syncPreviews();
    expect(service.previewing()).not.toContain(cameraId);
    expect(existsSync(file)).toBe(false);
    // The recording never stopped.
    expect(service.recording()).toContain(cameraId);
    await switchOffCameras();
  });
});

describe('the live view after its ledger audit', () => {
  // M51 (D-930): the label, not the first piece, is what starts the recording now.
  it('never lets a delete and the label that starts a recording both win (W1)', async () => {
    for (let round = 0; round < 6; round += 1) {
      const cameraId = await addCamera(`Race ${String(round)} ${suffix}`);
      const order = await confirmedOrder([{ sku: cap, qty: 1 }]);
      const sessionId = String(
        (
          (await call(packer, 'POST', '/v1/packing/sessions', { orderId: order.id, cameraId })).body
            .session as Json
        ).id,
      );
      const [scanned, deleted] = await Promise.all([
        scan(packer, sessionId, order.orderNo),
        call(admin, 'DELETE', `/v1/packing/cameras/${cameraId}`),
      ]);
      expect(scanned.status, JSON.stringify(scanned.body)).toBe(200);
      const recording = (await recordingOf(sessionId)).cameraId === cameraId;
      if (deleted.status === 200) {
        // The delete went first: the packing fell back and never records on a deleted camera.
        expect(recording).toBe(false);
      } else {
        expect(deleted.status, JSON.stringify(deleted.body)).toBe(409);
        expect(deleted.body.code).toBe('PACKING_CAMERA_IN_USE');
        expect(recording).toBe(true);
      }
      const camera = await withSystem(
        async (tx) =>
          (
            await tx.execute<{ deleted: boolean }>(sql`
              select deleted_at is not null as deleted from packing.cameras where id = ${cameraId}
            `)
          )[0],
        { orgId: ORG_A },
      );
      expect(camera?.deleted === true && recording).toBe(false);
    }
    await switchOffCameras();
  });

  it('leaves no list or frame of a deleted camera with the camera process (W3)', async () => {
    const cameraId = await addCamera(`Clean ${suffix}`);
    const root = await mkdtemp(path.join(tmpdir(), 'erp-cam-preview-'));
    const service = cameraProcess({
      bufferRoot: await mkdtemp(path.join(tmpdir(), 'erp-cam-')),
      mode: 'segments',
      previewRoot: root,
      previewFfmpeg: fake.command('frames'),
    });
    processes.push(service);
    await service.reload();
    const dir = service.bufferFor(ORG_A, cameraId).dir;
    await writeFile(path.join(dir, 'input-1.ffconcat'), 'rtsp://user:secret@host/x');
    await writeFile(path.join(dir, 'preview-input-2.ffconcat'), 'rtsp://user:secret@host/x');
    const frame = previewFile(root, ORG_A, cameraId);
    await mkdir(path.dirname(frame), { recursive: true });
    await writeFile(frame, 'frame');
    expect((await call(admin, 'DELETE', `/v1/packing/cameras/${cameraId}`)).status).toBe(200);
    await service.reload();
    expect(service.recording()).not.toContain(cameraId);
    expect((await readdir(dir)).filter((name) => name.endsWith('.ffconcat'))).toEqual([]);
    expect(existsSync(frame)).toBe(false);
    await switchOffCameras();
  });
});
