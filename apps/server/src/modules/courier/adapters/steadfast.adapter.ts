import {
  assertParcelInput,
  codAmountAsTaka,
  STEADFAST_STATUS_MAP,
  type DeliveryRecord,
  type ParcelInput,
  type ParcelRef,
  type ParcelResult,
} from '@elysium/domain/courier';

import { courierEnv } from '../courier.config.js';
import { CourierError } from '../courier.errors.js';
import { secretMatches } from '../credentials.js';
import { parseCsvStatement } from './csv-statement.js';
import type {
  AdapterContext,
  CourierAdapter,
  RawCourierEvent,
  SettlementBatch,
} from './courier-adapter.js';

/**
 * Steadfast Courier Limited — the phase-1 primary courier (D-006).
 *
 * ## UNVERIFIED. Read this before enabling it.
 *
 * §21 and CLAUDE.md both say the same thing: build an adapter from the courier's
 * official documentation and real credentials, and never invent an endpoint or a field.
 * Steadfast's API document lives behind a merchant-portal login that this build had no
 * account for. What was reachable, and what this file is built from, is Steadfast's own
 * `steadfast-it/SteadFast-Courier-Laravel-Package` README — first-party in authorship,
 * second-hand as a specification — plus the fact that the two public sources disagree
 * about the base URL (`portal.packzy.com/api/v1` and `portal.steadfast.com.bd/api/v1`).
 *
 * So nothing here is presented as verified:
 *
 * - `verified` is **false**, and `AccountsService` refuses to activate an account on an
 *   unverified adapter unless `COURIER_STEADFAST_ENABLED=true` says an operator has
 *   decided to try it.
 * - The base URL, the header names and the statement's column names are all
 *   configuration, so the first person with real credentials corrects a wrong guess with
 *   an environment variable instead of a deploy.
 * - Every response is parsed defensively and a missing field is a refusal naming the
 *   field, not an `undefined` that travels into a consignment row.
 * - The status vocabulary is the README's eleven values and the mapping test enumerates
 *   exactly those (acceptance check 2). If the real list is longer, an unmapped word
 *   becomes `unknown` with the raw text kept (§9) — visible, and not a silent no-op.
 *
 * A decisions.md row (D-176) says all of this in the place the client will read it, and
 * the report for this milestone says it too. When credentials arrive, the live sandbox
 * smoke test in `courier.adapter.test.ts` is the thing to run first.
 *
 * Since D-916 and D-918 the owner has sent Steadfast's own API guide (base
 * `https://portal.packzy.com/api/v1`, the 18 endpoints, the status reference, the codes, the
 * characters Steadfast strips and the lengths it cuts to), and `get_balance` and
 * `fraud_check/score/{phone}` were read with real keys. What is still a guess is the body
 * `create_order` answers and the webhook's: both are parsed defensively as before.
 *
 * ## Why the fields are what they are
 *
 * `invoice`, `recipient_name`, `recipient_phone`, `recipient_address`, `cod_amount` and
 * `note` on create; `consignment_id`, `tracking_code` and `status` back. Those are the
 * names every published integration agrees on, which is weak evidence but consistent
 * evidence, and inventing better ones would be worse. `cod_amount` goes as **taka**, as
 * a string, because every Bangladeshi courier API takes taka — `codAmountAsTaka` is the
 * one boundary where poisha leaves the system, and it leaves as a string so no float can
 * get hold of it (invariant 1).
 */

interface SteadfastCredentials {
  readonly apiKey: string;
  readonly secretKey: string;
  /** The bearer token Steadfast presents on its webhook, when one is configured. */
  readonly webhookToken?: string;
}

function credentialsOf(context: AdapterContext): SteadfastCredentials {
  const apiKey = context.credentials.apiKey;
  const secretKey = context.credentials.secretKey;
  if (apiKey === undefined || secretKey === undefined) {
    throw new CourierError(
      'COURIER_CREDENTIALS_MISSING',
      'This Steadfast account is missing its API key or secret key.',
    );
  }
  return {
    apiKey,
    secretKey,
    ...(context.credentials.webhookToken === undefined
      ? {}
      : { webhookToken: context.credentials.webhookToken }),
  };
}

export class SteadfastCourierAdapter implements CourierAdapter {
  readonly code = 'steadfast';
  readonly name = 'Steadfast';
  /** See the file comment. Built from a first-party package README, not the API doc. */
  readonly verified = false;
  readonly statusMap = STEADFAST_STATUS_MAP;
  readonly supportsWebhook = true;
  readonly credentialFields = ['apiKey', 'secretKey', 'webhookToken'];

  /**
   * Whether Steadfast accepts these keys (D-913, D-916), asked with `GET /get_balance`: the call
   * Steadfast's API document lists under "Balance and payments", which needs the keys and
   * changes nothing. Before D-916 this asked about a consignment that cannot exist, and
   * Steadfast's document says a parcel that is not the caller's answers 401 whatever the keys,
   * so good keys were refused as bad. The document's codes: 200 the keys work; 401 wrong or
   * revoked keys; 403 an inactive account or ownership (KYC) details to resubmit; 429 too many
   * failures from one address and key, which locks even the right keys out for 60 minutes.
   */
  async verifyCredentials(context: AdapterContext): Promise<void> {
    const response = await this.send(context, 'get_balance', { method: 'GET' });
    if (response.ok) return;
    if (response.status === 401) {
      throw new CourierError(
        'COURIER_CREDENTIALS_REJECTED',
        'Steadfast did not accept these keys. Copy the API key and the secret key again from Steadfast’s merchant panel (Your API keys) and try once more.',
      );
    }
    if (response.status === 403) {
      throw new CourierError(
        'COURIER_CREDENTIALS_REJECTED',
        'Steadfast knows these keys but will not let the account use its API now: the account is inactive, or its ownership (KYC) details need resubmitting in Steadfast’s merchant panel.',
      );
    }
    if (response.status === 429) {
      // Refused for now, and said in words: a 503's own words are not shown to the person.
      throw new CourierError(
        'COURIER_CREDENTIALS_REJECTED',
        'Steadfast has paused these keys for an hour after too many failed tries. Wait 60 minutes, then connect again.',
      );
    }
    throw new CourierError(
      'COURIER_UNAVAILABLE',
      `Steadfast answered ${String(response.status)}. Try again in a few minutes.`,
      true,
    );
  }

  /** One request to Steadfast, its response whatever the status; a courier that does not answer is `COURIER_UNAVAILABLE`. */
  private async send(
    context: AdapterContext,
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number },
  ): Promise<Response> {
    const credentials = credentialsOf(context);
    const base = (context.baseUrl ?? courierEnv().COURIER_STEADFAST_BASE_URL).replace(/\/+$/, '');
    const url = `${base}/${path.replace(/^\/+/, '')}`;
    try {
      return await fetch(url, {
        method: init.method,
        headers: {
          'Api-Key': credentials.apiKey,
          'Secret-Key': credentials.secretKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(init.timeoutMs ?? context.timeoutMs),
      });
    } catch (error) {
      // A timeout, a DNS failure, a reset connection. All retryable: §20's five
      // attempts with backoff outlast a courier's restart.
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        `Steadfast did not answer (${error instanceof Error ? error.name : 'network error'}).`,
        true,
      );
    }
  }

  /**
   * The HTTP call, in one place.
   *
   * `fetch` with an `AbortSignal.timeout`, and the timeout is not optional: §20 gives a
   * job fifteen minutes before it is considered dead, and a courier that accepts the
   * connection and never answers would hold a worker slot for all fifteen. A request
   * that has not answered in `COURIER_HTTP_TIMEOUT_MS` is a retry.
   *
   * Nothing about the response body is logged here. A courier's error body echoes the
   * address and phone number we sent it (invariant 10), so the caller gets a status and
   * a code and the body is dropped.
   */
  private async call(
    context: AdapterContext,
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number },
  ): Promise<unknown> {
    const response = await this.send(context, path, init);

    if (response.status === 401 || response.status === 403) {
      // Not retryable. A revoked key does not come back, and five attempts against it
      // is five chances for the courier to rate-limit the whole account.
      throw new CourierError(
        'COURIER_CREDENTIALS_MISSING',
        'Steadfast rejected this account’s credentials.',
        false,
      );
    }
    if (response.status === 429 || response.status >= 500) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        `Steadfast answered ${String(response.status)}.`,
        true,
      );
    }
    if (!response.ok) {
      /*
       * A 4xx that is not auth and not a rate limit: the parcel is wrong, and sending
       * it again unchanged will be wrong again. Not retryable, so the job dead-letters
       * on the first attempt and `delivery.booking_failed` names it today rather than
       * in three minutes.
       */
      throw new CourierError(
        'COURIER_BOOKING_FAILED',
        `Steadfast refused this request (${String(response.status)}).`,
        false,
      );
    }

    try {
      return await response.json();
    } catch {
      throw new CourierError('COURIER_UNAVAILABLE', 'Steadfast’s answer was not JSON.', true);
    }
  }

  async createParcel(context: AdapterContext, input: ParcelInput): Promise<ParcelResult> {
    // Before the call, not after: a parcel the courier will always refuse must not cost
    // five retries and a dead-lettered job (§20).
    assertParcelInput(input);

    const address = [
      input.address.addressLine,
      input.address.area,
      input.address.thana,
      input.address.district,
    ]
      .filter((part) => part !== null && part.trim() !== '')
      .join(', ');

    const body = await this.call(context, 'create_order', {
      method: 'POST',
      // D-1026: Steadfast often takes longer than 15 s to answer `create_order` while it creates
      // the parcel all the same; cutting it off made the retry a second parcel. A minute (the
      // job's own limit is two) so the answer, with its consignment id, comes back.
      timeoutMs: Math.max(context.timeoutMs, STEADFAST_CREATE_TIMEOUT_MS),
      body: {
        invoice: steadfastText(input.reference, STEADFAST_LIMITS.invoice),
        recipient_name: steadfastText(input.address.recipientName, STEADFAST_LIMITS.name),
        /*
         * Local form, not E.164.
         *
         * Steadfast's published examples are all `01712345678`, and a Bangladeshi
         * courier's own validation is built for the local form. `+8801712345678` would
         * either be rejected or stored with a prefix the rider's app cannot dial.
         */
        recipient_phone: input.address.recipientPhoneE164.replace(/^\+880/, '0'),
        recipient_address: steadfastText(address, STEADFAST_LIMITS.address),
        cod_amount: codAmountAsTaka(input.codAmountPoisha),
        ...(input.note === null ? {} : { note: steadfastText(input.note, STEADFAST_LIMITS.note) }),
      },
    });

    const consignment = readObject(readObject(body, 'consignment') ?? body, null);
    const consignmentNo = readString(consignment, 'consignment_id');
    if (consignmentNo === null) {
      /*
       * Accepted, and we cannot tell which parcel it accepted.
       *
       * Retryable, but `create_order` is **not** idempotent on `invoice` (D-1026): the retry
       * asks `parcelExists` first, finds this parcel, and stops for a person to enter its
       * consignment id instead of creating a second one.
       */
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        'Steadfast accepted the parcel but returned no consignment id.',
        true,
      );
    }

    return {
      consignmentNo,
      trackingCode: readString(consignment, 'tracking_code'),
      rawStatus: readString(consignment, 'status'),
    };
  }

  /**
   * Whether Steadfast already has a parcel for this invoice (D-1026): `GET
   * status_by_invoice/{invoice}`, read with the brand's keys on 2026-11-14. A parcel of ours
   * answers 200 `{"status":200,"delivery_status":"in_review"}` (no consignment id); an invoice we
   * never sent answers 401 "Unauthorized Access" (a 404 or any other status is no answer, and
   * retried), as the document says of a parcel that is not the caller's (keys that are wrong fail `create_order` with 401 right after, plainly). A
   * cancelled parcel does not count: booking again is then what a person wants.
   */
  async parcelExists(context: AdapterContext, reference: string): Promise<boolean> {
    const invoice = steadfastText(reference, STEADFAST_LIMITS.invoice);
    const response = await this.send(context, `status_by_invoice/${encodeURIComponent(invoice)}`, {
      method: 'GET',
      // Its status calls have taken 14 s (2026-11-14); a timeout here only delays the booking.
      timeoutMs: Math.max(context.timeoutMs, 30_000),
    });
    // Only the 401 was seen live for an invoice never sent. Anything else that is not a 200 (a
    // 404 from a gateway, a maintenance page) is not an answer, so nothing is created on it.
    if (response.status === 401) return false;
    if (!response.ok) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        `Steadfast answered ${String(response.status)} when asked about invoice ${invoice}.`,
        true,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new CourierError('COURIER_UNAVAILABLE', 'Steadfast’s answer was not JSON.', true);
    }
    const status = readString(readObject(body, null), 'delivery_status');
    if (status === null) {
      // 200 with no status: something is there, and creating another is the costly mistake.
      return true;
    }
    return status.trim().toLowerCase() !== 'cancelled';
  }

  /**
   * Ask Steadfast to fetch a delivered parcel's pieces back from the buyer (M59, D-1058):
   * `POST /create_return_request` with the parcel's `consignment_id` and a `reason`.
   *
   * UNVERIFIED (decisions.md's unverified integrations): the owner's pasted guide lists the
   * endpoint ("ask for a parcel to come back to you before it is delivered") without its fields,
   * which come from the ncom code and third-party SDKs; the answer's `id` likewise. Steadfast
   * will probably refuse a parcel already delivered, and its words are then shown to the agent,
   * who books the pickup in Steadfast's panel. Nothing is logged from the body (invariant 10).
   */
  async requestReturn(
    context: AdapterContext,
    input: { readonly ref: { readonly consignmentNo: string }; readonly reason: string | null },
  ): Promise<
    | { readonly accepted: true; readonly requestRef: string | null }
    | { readonly accepted: false; readonly message: string }
  > {
    const consignmentNo = input.ref.consignmentNo.trim();
    const response = await this.send(context, 'create_return_request', {
      method: 'POST',
      body: {
        // Steadfast's consignment ids are numbers; one we hold as other text is sent as it is.
        consignment_id: /^\d{1,15}$/.test(consignmentNo) ? Number(consignmentNo) : consignmentNo,
        ...(input.reason === null
          ? {}
          : { reason: steadfastText(input.reason, STEADFAST_LIMITS.note) }),
      },
    });
    if (response.status === 429 || response.status >= 500) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        `Steadfast answered ${String(response.status)}.`,
        true,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // A refusal with no JSON is still a refusal; an acceptance with none has no id to keep.
      body = null;
    }
    const root = readObject(body, null);
    const words = readString(root, 'message') ?? readString(root, 'error');
    // The JSON's own `status` is Steadfast's real answer on a 200 as well (its `create_order`).
    const jsonStatus = readCount(root, 'status');
    const refused = !response.ok || (jsonStatus !== null && jsonStatus >= 400 && jsonStatus < 600);
    if (refused) {
      return {
        accepted: false,
        message: `Steadfast refused the pickup request${words === null ? ` (${String(jsonStatus ?? response.status)})` : `: ${steadfastText(words, 200)}`}. Book the pickup in Steadfast’s panel.`,
      };
    }
    const request = readObject(root, 'data') ?? readObject(root, 'return_request') ?? root;
    return { accepted: true, requestRef: readString(request, 'id') };
  }

  async getStatus(
    context: AdapterContext,
    ref: ParcelRef,
  ): Promise<{ rawStatus: string; occurredAt: Date | null; collectedPoisha: string | null }> {
    const body = await this.call(
      context,
      `status_by_cid/${encodeURIComponent(ref.consignmentNo)}`,
      { method: 'GET' },
    );
    const rawStatus = readString(readObject(body, null), 'delivery_status');
    if (rawStatus === null) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        'Steadfast returned no delivery_status for that consignment.',
        true,
      );
    }
    /*
     * No timestamp, and no invented one.
     *
     * The status endpoint returns a status and nothing about when it happened, so the
     * caller uses the moment of the poll — and records that it did, because a dedupe key
     * built from a poll time is weaker than one built from the courier's own instant. It
     * is still correct: the same status polled twice within a second is one event, and
     * polled again a minute later is deduped by the status not having changed.
     */
    return { rawStatus, occurredAt: null, collectedPoisha: null };
  }

  parseWebhook(
    context: AdapterContext,
    request: { headers: Readonly<Record<string, string | undefined>>; raw: Buffer },
  ): Promise<readonly RawCourierEvent[] | null> {
    const credentials = credentialsOf(context);
    const expected = credentials.webhookToken;

    /*
     * A bearer token, compared in constant time (§9: "verify authenticity the way that
     * courier specifies").
     *
     * An account with no token configured accepts nothing. The alternative — accept
     * everything when no secret is set — is the default that turns a public URL into a
     * way of marking any parcel delivered, which posts revenue and a courier receivable
     * for cash nobody collected.
     */
    if (expected === undefined) return Promise.resolve(null);

    const header = request.headers.authorization ?? request.headers.Authorization;
    const presented = header?.replace(/^Bearer\s+/i, '');
    if (presented === undefined || presented === '' || !secretMatches(presented, expected)) {
      return Promise.resolve(null);
    }

    let body: unknown;
    try {
      body = JSON.parse(request.raw.toString('utf8'));
    } catch {
      throw new CourierError('CONSIGNMENT_EVENT_INVALID', 'That webhook body is not JSON.');
    }

    const entries = Array.isArray(body) ? body : [body];
    const events: RawCourierEvent[] = [];
    for (const entry of entries) {
      const row = readObject(entry, null);
      /*
       * Only a parcel's status is an event (D-918). Steadfast's guide says its webhook also
       * tells of a return list accepted and a payout made, and a tracking note can arrive with
       * no status: those are answered 200 and kept nowhere. Refusing them made Steadfast count
       * the address as failing, and a webhook that keeps failing is one a courier switches off.
       * A `delivery_status` entry with no readable status is still refused below: its cash may
       * be in it, and the poll that would recover the status never carries the collected amount.
       */
      const notification = readString(row, 'notification_type');
      if (notification !== null && notification !== 'delivery_status') continue;
      const consignmentNo = readString(row, 'consignment_id');
      const rawStatus = readString(row, 'status') ?? readString(row, 'delivery_status');
      const trackingNote =
        notification === null && rawStatus === null && readString(row, 'tracking_message') !== null;
      if (trackingNote) continue;
      if (consignmentNo === null || rawStatus === null) {
        // A body that names no parcel or no status is not an event. Refused rather than
        // skipped: silently dropping it would leave a parcel stuck at `shipped` with
        // nothing anywhere saying why.
        throw new CourierError(
          'CONSIGNMENT_EVENT_INVALID',
          'A Steadfast webhook entry names no consignment or no status.',
        );
      }
      const updatedAt = readString(row, 'updated_at');
      const at = updatedAt === null ? null : steadfastTime(updatedAt);
      events.push({
        consignmentNo,
        reference: readString(row, 'invoice'),
        rawStatus,
        occurredAt: at !== null && !Number.isNaN(at.getTime()) ? at : null,
        collectedPoisha: takaFieldToPoisha(row, 'cod_amount'),
        // An allow-list. Steadfast's webhook is documented as carrying only these, but
        // the body is somebody else's and a deny-list is one new field away from storing
        // a phone number in a jsonb column (invariant 10).
        payload: {
          consignment_id: consignmentNo,
          invoice: readString(row, 'invoice'),
          status: rawStatus,
          updated_at: updatedAt,
        },
      });
    }
    return Promise.resolve(events);
  }

  /**
   * A buyer's delivery record (D-918): `GET /fraud_check/score/{phone}`, Steadfast's official
   * fraud check, in place of the `fraudjs` scraper D-010 waited for. Read with real keys:
   * `delivered_count`, `cancelled_count`, `total_reports`, `fraud_categories` (an object of
   * reason to count, or `[]` when there are none), `volume_band`, `volume_range`,
   * `doubtful_reports`, and `level`, which is null while `scoring_disabled`. The ratios it also
   * sends are recomputed from the counts (`deliverySuccessPercent`), so one rule reads them.
   */
  async deliveryRecord(context: AdapterContext, phoneE164: string): Promise<DeliveryRecord> {
    const local = phoneE164.replace(/^\+880/, '0');
    const body = readObject(
      await this.call(context, `fraud_check/score/${encodeURIComponent(local)}`, {
        method: 'GET',
      }),
      null,
    );
    const delivered = readCount(body, 'delivered_count');
    const cancelled = readCount(body, 'cancelled_count');
    if (delivered === null || cancelled === null) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        'Steadfast’s delivery record had no delivered or cancelled count.',
        true,
      );
    }
    const categories = readObject(body, 'fraud_categories');
    const reportReasons = Object.entries(categories ?? {})
      .map(([code, count]) => ({ code, count: typeof count === 'number' ? count : 0 }))
      .filter((reason) => Number.isInteger(reason.count) && reason.count > 0)
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    return {
      delivered,
      cancelled,
      reports: readCount(body, 'total_reports') ?? 0,
      reportReasons,
      volumeBand: readString(body, 'volume_band'),
      volumeRange: readString(body, 'volume_range'),
      doubtfulReports: body?.doubtful_reports === true,
      courierLevel: body?.scoring_disabled === true ? null : readString(body, 'level'),
    };
  }

  /** What Steadfast holds for the brand: `GET /get_balance`'s `current_balance`, in taka (D-918). */
  async balance(context: AdapterContext): Promise<{ balancePoisha: string }> {
    const body = readObject(await this.call(context, 'get_balance', { method: 'GET' }), null);
    const balancePoisha = takaFieldToPoisha(body, 'current_balance');
    if (balancePoisha === null) {
      throw new CourierError(
        'COURIER_UNAVAILABLE',
        'Steadfast’s balance answer had no current_balance.',
        true,
      );
    }
    return { balancePoisha };
  }

  /**
   * Steadfast's settlement sheet, as a column-mapped CSV (§9).
   *
   * Steadfast publishes no settlement-file format at all — the merchant portal exports a
   * spreadsheet — so this is `parseCsvStatement` with the default column names, and the
   * names are configuration. The file's own name carries the statement date, because the
   * export does not put one in the sheet.
   */
  parseSettlementFile(
    _context: AdapterContext,
    file: Buffer,
    name: string,
  ): Promise<SettlementBatch> {
    const { rows } = parseCsvStatement(file);
    const date = /(\d{4}-\d{2}-\d{2})/.exec(name)?.[1];
    if (date === undefined) {
      throw new CourierError(
        'SETTLEMENT_FILE_INVALID',
        'The statement’s date could not be read from its name; rename it to include YYYY-MM-DD.',
      );
    }
    return Promise.resolve({
      reference: /-(S\d+)\./i.exec(name)?.[1] ?? null,
      settlementDate: date,
      rows,
    });
  }
}

/**
 * The lengths Steadfast cuts each field to (its API guide). Cut here instead, so what the
 * brand's books hold is what the courier's do.
 */
/** How long `create_order` may take to answer (D-1026). */
export const STEADFAST_CREATE_TIMEOUT_MS = 60_000;

export const STEADFAST_LIMITS = {
  invoice: 100,
  name: 100,
  address: 490,
  note: 480,
} as const;

/**
 * Text as Steadfast will store it (its guide: each of `{ } ; < > $` becomes a space, and an
 * over-long value is cut). Spaces run together are one, so a stripped character never leaves
 * a double gap on the rider's screen.
 */
export function steadfastText(value: string, max: number): string {
  return value
    .replace(/[{};<>$]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trimEnd();
}

/** A whole, non-negative count, or null. */
function readCount(row: Record<string, unknown> | null, key: string): number | null {
  const value = row?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** A nested object, or null. Never throws: the body is somebody else's. */
function readObject(value: unknown, key: string | null): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (key === null) return value as Record<string, unknown>;
  const nested = (value as Record<string, unknown>)[key];
  if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) return null;
  return nested as Record<string, unknown>;
}

/**
 * A string field, accepting a number where the courier sends one.
 *
 * `consignment_id` arrives as a JSON number in some published examples and as a string
 * in others. Coercing here rather than at four call sites, and coercing to *string*
 * rather than the other way, because a consignment number is an identifier: a
 * seventeen-digit id read as a JSON number has already lost its last digits.
 */
function readString(row: Record<string, unknown> | null, key: string): string | null {
  if (row === null) return null;
  const value = row[key];
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** A taka field as poisha, as a decimal string. Null when absent or unparseable. */
function takaFieldToPoisha(row: Record<string, unknown> | null, key: string): string | null {
  const raw = readString(row, key);
  if (raw === null) return null;
  const match = /^-?\d+(?:\.\d{1,2})?$/.exec(raw.replace(/[৳,\s]/g, ''));
  if (match === null) return null;
  const [whole, fraction = ''] = match[0].split('.');
  const sign = (whole ?? '').startsWith('-') ? -1n : 1n;
  const magnitude =
    BigInt((whole ?? '0').replace('-', '')) * 100n + BigInt(fraction.padEnd(2, '0') || '0');
  return (sign * magnitude).toString();
}

/**
 * Steadfast's `updated_at` (M58, D-1038): "2026-11-10 15:55:21", Bangladesh time with no zone.
 * Read as UTC it put every webhook six hours late, and one sent after six in the evening on the
 * next day's books. A value that names its zone keeps it.
 */
export function steadfastTime(value: string): Date {
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(value.trim());
  return local === null ? new Date(value) : new Date(`${local[1]}T${local[2]}+06:00`);
}
