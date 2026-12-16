import { api, request } from '../../api.js';
import { env } from '../../env.js';
import { terminalHeaders } from '../labels/api.js';

/**
 * The packing station's and the packing video's endpoints (M38b, D-610 to D-615), and the
 * packing tables' IP cameras (M38c, D-668 to D-676), typed to what the server returns.
 */

export type PackLineState = 'todo' | 'partial' | 'done' | 'over';
export type PackScanOutcome =
  'accepted' | 'removed' | 'unknown_code' | 'wrong_item' | 'wrong_variant' | 'over' | 'label';
export type PackingVideoState = 'off' | 'pending' | 'uploaded' | 'missing' | 'deleted';

export interface PersonRef {
  readonly id: string;
  readonly name: string | null;
}

export interface PackLine {
  readonly skuId: string;
  readonly name: string;
  readonly image: string;
  readonly sku: string;
  readonly barcode: string | null;
  readonly size: string;
  readonly color: string;
  readonly required: number;
  readonly packed: number;
  readonly state: PackLineState;
}

export interface PackScan {
  readonly id: string;
  readonly scanId: string;
  readonly code: string;
  readonly skuId: string | null;
  readonly sku: string | null;
  readonly name: string | null;
  readonly variant: string | null;
  readonly outcome: PackScanOutcome;
  readonly at: string;
  readonly by: PersonRef;
  /** M46 (D-807): the lot the piece went into. */
  readonly lot?: number;
}

export interface PackVideoPart {
  readonly id: string;
  readonly part: number;
  readonly state: 'waiting' | 'uploaded' | 'deleted';
  readonly mime: string;
  readonly startedAt: string;
  readonly durationMs: number | null;
  readonly sizeBytes: number | null;
  readonly uploadedAt: string | null;
  readonly deletedAt: string | null;
  readonly deletedReason: string | null;
  readonly recordedBy: PersonRef;
  /** M38c: the desk's camera (uploaded by the browser) or an IP camera (cut on the server). */
  readonly source?: 'browser' | 'camera';
  readonly cameraId?: string | null;
  /** M51 (D-932): the lot's recording it films, and its lot. */
  readonly recordingId?: string | null;
  readonly lot?: number;
}

export interface PackLots {
  readonly count: number;
  /** The lot being filled, or null once the order is packed. */
  readonly open: number | null;
  /** M51 (D-930): the lots whose label started them. */
  readonly started?: readonly number[];
  readonly closed: readonly { readonly lot: number; readonly at: string; readonly by: PersonRef }[];
  readonly pieces: readonly { readonly lot: number; readonly pieces: number }[];
}

/**
 * One lot's recording (M51, D-930 to D-933): started by its label, paused after the idle time
 * with no scan, stopped by the label again. `spans` are the stretches its video holds.
 */
export interface LotRecording {
  readonly id: string;
  readonly lot: number;
  readonly state: 'recording' | 'stopped';
  readonly videoRequired: boolean;
  readonly source: 'browser' | 'camera';
  readonly cameraId: string | null;
  readonly idleMs: number;
  readonly startedAt: string;
  readonly startedBy: PersonRef;
  readonly stoppedAt: string | null;
  readonly stopReason: 'label' | 'closed' | 'finished' | 'received' | 'timed_out' | null;
  readonly lastActivityAt: string;
  readonly spans: readonly { readonly from: string; readonly to: string }[];
  readonly recordedMs: number;
}

export interface PackView {
  /** M51: the brand's pause rule, each lot's recording, and whether the label is next. */
  readonly idlePauseMs?: number;
  readonly recordings?: readonly LotRecording[];
  readonly labelNeeded?: boolean;
  /** M52 (D-942): the lots a revised count's new labels are still to print for. */
  readonly labelsAwaited?: readonly number[];
  /** M46 (D-807, D-802, D-804): the lots, the terminal and every camera filming it. */
  readonly lots?: PackLots;
  readonly terminal?: { readonly id: string; readonly name: string } | null;
  readonly cameraIds?: readonly string[];
  readonly you: PersonRef;
  readonly session: {
    readonly id: string;
    readonly orderId: string;
    readonly orderNo: string;
    readonly status: 'open' | 'completed';
    readonly videoRequired: boolean;
    readonly startedAt: string;
    readonly startedBy: PersonRef;
    readonly completedAt: string | null;
    readonly completedBy: PersonRef | null;
    /** M38c (D-670, D-671): the IP camera filming it, and its recording's window. */
    readonly cameraId?: string | null;
    /** The source is fixed: recording started, or a piece is in the box (ledger audit N1). */
    readonly cameraLocked?: boolean;
    readonly recordingFrom?: string | null;
    readonly recordingTo?: string | null;
    readonly recordingBy?: PersonRef | null;
  };
  readonly order: {
    readonly id: string;
    readonly orderNumber: string;
    readonly status: string;
    readonly channel: string;
    readonly paid: boolean;
    readonly cod: { readonly poisha: string; readonly taka: string };
    readonly notes: string;
    readonly courier: string | null;
    readonly consignmentId: string | null;
    readonly trackingCode: string;
    readonly recipient: { readonly name: string; readonly address: string };
  };
  readonly lines: readonly PackLine[];
  readonly extra: readonly {
    readonly skuId: string;
    readonly packed: number;
    readonly sku: string;
    readonly name: string;
    readonly variant: string;
  }[];
  readonly progress: {
    readonly unitsRequired: number;
    readonly unitsPacked: number;
    readonly complete: boolean;
  };
  readonly scans: readonly PackScan[];
  readonly videos: readonly PackVideoPart[];
  readonly video: PackingVideoState;
}

/** What a label scan did (M51, D-930): started, closed the lot, finished, stopped or refused. */
export interface LabelAnswer {
  /** `ignored`: the scanner read the same label again at once; nothing changed. */
  readonly action: 'started' | 'lot_closed' | 'finished' | 'stopped' | 'refused' | 'ignored';
  readonly lot: number | null;
  readonly message: string | null;
}

export interface ScanAnswer {
  readonly outcome: PackScanOutcome;
  readonly accepted: boolean;
  readonly skuId: string | null;
  readonly message: string | null;
  readonly repeated: boolean;
  readonly label?: LabelAnswer | null;
  readonly view: PackView;
}

/**
 * Open the station on an order, or resume it. `cameraId` is this desk's recording source: an
 * IP camera's id, `null` for the desk's own camera, absent to leave the session's choice.
 */
export function openPacking(
  input: ({ code: string } | { orderId: string }) & { cameraId?: string | null },
): Promise<PackView> {
  // M46 (D-802): a computer bound to a packing terminal opens the order there.
  return request('/v1/packing/sessions', {
    method: 'POST',
    body: input,
    headers: terminalHeaders(),
  });
}

/** Close the lot being filled (M46, D-807): the next scans go into the next one. */
export function closeLot(sessionId: string): Promise<PackView> {
  return api.post(`/v1/packing/sessions/${sessionId}/lots/close`);
}

export function packingSession(id: string): Promise<PackView> {
  return api.get(`/v1/packing/sessions/${id}`);
}

export function scanPiece(sessionId: string, scanId: string, code: string): Promise<ScanAnswer> {
  return api.post(`/v1/packing/sessions/${sessionId}/scans`, { scanId, code });
}

export function takeOut(sessionId: string, scanId: string, skuId: string): Promise<PackView> {
  return api.post(`/v1/packing/sessions/${sessionId}/removals`, { scanId, skuId });
}

export function finishPacking(
  sessionId: string,
): Promise<PackView & { alreadyCompleted: boolean }> {
  return api.post(`/v1/packing/sessions/${sessionId}/complete`);
}

export interface PackSessionSummary {
  readonly id: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly orderStatus: string | null;
  readonly status: 'open' | 'completed';
  readonly startedAt: string;
  readonly startedBy: PersonRef;
  readonly completedAt: string | null;
  readonly completedBy: PersonRef | null;
  readonly durationMs: number | null;
  readonly pieces: number;
  readonly scans: number;
  readonly mismatches: number;
  readonly video: PackingVideoState;
}

export function recentPacking(): Promise<{ items: readonly PackSessionSummary[] }> {
  return api.get('/v1/packing/sessions?limit=30');
}

export function orderPacking(
  orderId: string,
): Promise<(PackView & { canPlay: boolean }) | { session: null; canPlay: boolean }> {
  return api.get(`/v1/packing/orders/${orderId}`);
}

export function videoUrl(videoId: string): Promise<{
  id: string;
  url: string;
  expiresAt: string;
  mime: string;
  durationMs: number | null;
}> {
  return api.get(`/v1/packing/videos/${videoId}/url`);
}

export interface PackingSettings {
  readonly videoEnabled: boolean;
  /** M51 (D-931): seconds with no scan before a lot's video pauses. */
  readonly idlePauseSeconds?: number;
  /** M52 (D-941): above how many pieces Confirm asks how many lots; null asks nobody. */
  readonly lotAskAbovePieces?: number | null;
  readonly updatedAt: string | null;
  readonly canEdit: boolean;
}

export function packingSettings(): Promise<PackingSettings> {
  return api.get('/v1/packing/settings');
}

export function savePackingSettings(
  videoEnabled: boolean,
  idlePauseSeconds?: number,
  lotAskAbovePieces?: number | null,
): Promise<PackingSettings> {
  return api.put('/v1/packing/settings', {
    videoEnabled,
    ...(idlePauseSeconds === undefined ? {} : { idlePauseSeconds }),
    ...(lotAskAbovePieces === undefined ? {} : { lotAskAbovePieces }),
  });
}

// --- the video's upload (the files module's ticket, PUT and finalize, §22) ------------------

export interface VideoPartAnswer {
  readonly id: string;
  readonly part: number;
  readonly state: 'waiting' | 'uploaded' | 'deleted';
  /** This person may bring the part's file: its recorder or an org admin. */
  readonly mayAttach?: boolean;
}

export function registerVideoPart(
  sessionId: string,
  input: {
    videoId: string;
    startedAt: string;
    mime: 'video/webm' | 'video/mp4';
    /** M51 (D-932): the lot's recording this part films. */
    recordingId?: string;
  },
): Promise<VideoPartAnswer> {
  return api.post(`/v1/packing/sessions/${sessionId}/videos`, input);
}

export function attachVideoFile(
  sessionId: string,
  videoId: string,
  input: { fileId: string; durationMs: number },
): Promise<VideoPartAnswer> {
  return api.post(`/v1/packing/sessions/${sessionId}/videos/${videoId}/file`, input);
}

export interface VideoUploadTicket {
  readonly fileId: string;
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly maxBytes: number;
}

export function videoUploadTicket(input: {
  contentType: string;
  sizeBytes: number;
  originalName: string;
}): Promise<VideoUploadTicket> {
  return api.post('/v1/files', { ...input, purpose: 'packing-video', visibility: 'private' });
}

export function finalizeVideoUpload(fileId: string): Promise<{ id: string; status: string }> {
  return api.post(`/v1/files/${fileId}/finalize`);
}

/** PUT the bytes where the ticket says, reporting progress (a fetch cannot). */
export function putVideo(
  ticket: VideoUploadTicket,
  blob: Blob,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(ticket.method, ticket.url);
    for (const [name, value] of Object.entries(ticket.headers)) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve();
      else reject(new Error(`The video upload was refused (${String(request.status)}).`));
    };
    request.onerror = () => reject(new Error('The video upload did not reach the server.'));
    request.onabort = () => reject(new Error('The video upload was stopped.'));
    request.send(blob);
  });
}

// --- the packing tables' IP cameras (M38c, D-668, D-669) ------------------------------------

export type PackCameraState = 'off' | 'ready' | 'offline';

export interface PackCamera {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly state: PackCameraState;
  readonly lastSegmentAt: string | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorAt: string | null;
  /** For an org admin only: the address (never with credentials) and the user name. */
  readonly rtspUrl?: string;
  readonly username?: string;
  /** The password itself never leaves the server: whether one is set, and its fingerprint. */
  readonly passwordSet?: boolean;
  readonly passwordFingerprint?: string | null;
  readonly updatedAt?: string | null;
}

export interface PackCameras {
  readonly cameras: readonly PackCamera[];
  readonly canEdit: boolean;
  /** Whether this server can keep a camera's password (its credentials key is set). */
  readonly credentialsKey: boolean;
}

export function packingCameras(): Promise<PackCameras> {
  return api.get('/v1/packing/cameras');
}

export interface PackCameraInput {
  readonly name: string;
  readonly rtspUrl: string;
  readonly username: string;
  /** Absent keeps the stored password, a string replaces it, null removes it. */
  readonly password?: string | null;
  readonly enabled: boolean;
}

export function addPackingCamera(input: PackCameraInput): Promise<PackCamera> {
  return api.post('/v1/packing/cameras', input);
}

export function updatePackingCamera(id: string, input: PackCameraInput): Promise<PackCamera> {
  return api.put(`/v1/packing/cameras/${id}`, input);
}

/** Delete a camera from use (D-684): past videos keep playing. */
export function deletePackingCamera(id: string): Promise<{ id: string; deleted: true }> {
  return api.delete(`/v1/packing/cameras/${id}`);
}

/** Where a camera's newest live preview frame is served (D-683), a JPEG. */
export function cameraPreviewUrl(id: string): string {
  return new URL(`/v1/packing/cameras/${id}/preview`, env.VITE_API_URL).toString();
}

// --- M51: the return station (D-934) ------------------------------------------------------------

export interface ReturnLine {
  readonly skuId: string;
  readonly name: string;
  readonly image: string;
  readonly sku: string;
  readonly barcode: string | null;
  readonly size: string;
  readonly color: string;
  /** How many should come back: what is still with the courier. */
  readonly expected: number;
  /**
   * How many may come back (D-1028): more than `expected` on a partly delivered order, whose
   * courier named no pieces, so what the buyer kept is known only when the parcel is opened.
   */
  readonly max: number;
  /** How many were scanned back. */
  readonly back: number;
  readonly state: PackLineState;
}

export interface ReturnView {
  readonly kind: 'return';
  /**
   * M59 (D-1054): the customer return this inspection receives; null for a courier's parcel. It
   * keeps the reason the agent chose with the buyer, so the station does not ask for one.
   */
  readonly takeback?: {
    readonly id: string;
    readonly kind: 'customer_return' | 'exchange';
    readonly how: string;
    readonly status: string;
    readonly returnReason: string;
    /** M59 (D-1057): the original's number and, for an exchange, its parcel's order. */
    readonly orderNo?: string;
    readonly exchangeOrderNo?: string | null;
  } | null;
  readonly idlePauseMs: number;
  readonly recordings: readonly LotRecording[];
  readonly labelNeeded: boolean;
  readonly lots: {
    readonly count: number;
    /** The bag being opened now, if any. */
    readonly recording: number | null;
    readonly done: readonly number[];
    /** M53 (D-948): `expected` is what went out in the bag, when the station packed it. */
    readonly pieces: readonly {
      readonly lot: number;
      readonly pieces: number;
      readonly expected?: number | null;
    }[];
  };
  readonly cameraIds: readonly string[];
  readonly you: PersonRef;
  readonly session: {
    readonly id: string;
    readonly orderId: string;
    readonly orderNo: string;
    readonly status: ReturnSessionStatus;
    readonly videoRequired: boolean;
    readonly startedAt: string;
    readonly startedBy: PersonRef;
    readonly completedAt: string | null;
    readonly completedBy: PersonRef | null;
    readonly cameraId: string | null;
    readonly cameraLocked: boolean;
  };
  readonly order: {
    readonly id: string;
    readonly orderNumber: string;
    readonly status: string;
    readonly courier: string | null;
    readonly consignmentId: string | null;
    readonly trackingCode: string;
    readonly recipient: { readonly name: string; readonly address: string };
    readonly notes: string;
  };
  readonly lines: readonly ReturnLine[];
  readonly progress: {
    readonly unitsExpected: number;
    readonly unitsBack: number;
    readonly missing: number;
  };
  readonly scans: readonly Omit<PackScan, 'scanId'>[];
  readonly videos: readonly Pick<
    PackVideoPart,
    | 'id'
    | 'part'
    | 'state'
    | 'mime'
    | 'startedAt'
    | 'durationMs'
    | 'sizeBytes'
    | 'source'
    | 'cameraId'
    | 'recordingId'
    | 'lot'
  >[];
  readonly video: PackingVideoState;
}

export interface ReturnScanAnswer {
  readonly outcome: PackScanOutcome;
  readonly accepted: boolean;
  readonly skuId: string | null;
  readonly message: string | null;
  readonly repeated: boolean;
  readonly label: LabelAnswer | null;
  readonly view: ReturnView;
}

/** Open the return station on a parcel by its scanned label or the order's id, or resume it. */
export function openReturn(
  input: ({ code: string } | { orderId: string }) & { cameraId?: string | null },
): Promise<ReturnView> {
  return request('/v1/packing/returns', {
    method: 'POST',
    body: input,
    headers: terminalHeaders(),
  });
}

export function scanReturn(
  sessionId: string,
  scanId: string,
  code: string,
): Promise<ReturnScanAnswer> {
  return api.post(`/v1/packing/returns/${sessionId}/scans`, { scanId, code });
}

export function takeOutReturn(
  sessionId: string,
  scanId: string,
  skuId: string,
): Promise<ReturnView> {
  return api.post(`/v1/packing/returns/${sessionId}/removals`, { scanId, skuId });
}

/** D-1027: open or close a bag by hand, for a parcel whose label is gone. */
export function bagReturn(
  sessionId: string,
  input: { readonly scanId: string } & (
    { readonly action: 'open'; readonly lot?: number } | { readonly action: 'close' }
  ),
): Promise<ReturnView> {
  return api.post(`/v1/packing/returns/${sessionId}/bag`, input);
}

/** D-1027: one piece counted by hand, for a piece whose sticker is gone. */
export function addReturnByHand(
  sessionId: string,
  scanId: string,
  skuId: string,
): Promise<ReturnView> {
  return api.post(`/v1/packing/returns/${sessionId}/additions`, { scanId, skuId });
}

export function receiveReturnInspection(
  sessionId: string,
  input: {
    readonly damaged: readonly { readonly skuId: string; readonly qty: number }[];
    readonly returnReason: string;
    readonly reason: string;
    readonly inspectionNote?: string;
    readonly damagedLocationId?: string;
    readonly acknowledgeShort?: boolean;
  },
): Promise<ReturnView> {
  return api.post(`/v1/packing/returns/${sessionId}/receive`, input);
}

/** D-1071: a customer return's inspection is cancelled with the return, before it finished. */
export type ReturnSessionStatus = 'open' | 'completed' | 'cancelled';

export interface ReturnSummary {
  readonly id: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly status: ReturnSessionStatus;
  readonly startedAt: string;
  readonly startedBy: PersonRef;
  readonly completedAt: string | null;
  readonly pieces: number;
  readonly mismatches: number;
  readonly lots: number;
  readonly video: PackingVideoState;
}

export function recentReturns(): Promise<{ items: readonly ReturnSummary[] }> {
  return api.get('/v1/packing/returns?limit=30');
}

export function orderReturn(orderId: string): Promise<ReturnView | { session: null }> {
  return api.get(`/v1/packing/returns/orders/${orderId}`);
}
