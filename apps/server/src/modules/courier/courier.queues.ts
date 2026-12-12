import { z } from 'zod';

import type { QueueDefinition } from '../../platform/jobs/queues.js';

/**
 * The courier module's queues (architecture §20, invariant 6).
 *
 * §20's table names four, and all four are here because this module both enqueues and
 * works every one of them — `PLATFORM_QUEUES` is empty on purpose, and a queue without
 * its handler is a backlog nobody is draining.
 *
 * Invariant 6 is why these exist at all. Booking a parcel is an HTTP call to Steadfast,
 * and it may not happen inside the transaction that confirms or packs the order: a
 * courier's slow afternoon would hold a database connection open and turn their outage
 * into ours. So the transition enqueues `delivery.book_parcel` with `enqueue(tx, …)`, the
 * job row commits with the status change, and the outbound call happens in the worker
 * where no transaction is open.
 *
 * `delivery.book_parcel` keeps §20's stated five retries, which is also the house default
 * — restated here rather than omitted because it is the one number §20 gives, and a
 * future change to `QUEUE_DEFAULTS` should not silently change the courier's retry
 * budget.
 *
 * ## `delivery.import_settlement` is deliberately not here
 *
 * §20 lists it for "on upload or API fetch". The upload half needs no job: parsing a CSV
 * and matching it against our own consignments involves no outbound call, so invariant 6
 * does not apply — and a job would move a parse that can fail into a place where its
 * failure is a dead-letter row rather than a message on the screen of the person who just
 * chose the file. Posting is not in the job either: it happens inside the transaction
 * that approves the batch, through the approvals executor (§9: "→ approval → posting").
 *
 * The API-fetch half *is* an outbound call and does need the queue. M15 adds it as
 * `delivery.fetch_settlements` (the cron) and `delivery.fetch_account_settlements` (the
 * work) — named for what they do rather than §20's single name, because the cron and its
 * per-account fan-out are two queues for the reason the status poll is.
 */
export const COURIER_QUEUES = {
  book: 'delivery.book_parcel',
  cancel: 'delivery.cancel_parcel',
  webhook: 'delivery.process_webhook',
  /** §20's cron. Global: it fires once and fans out one tenant job per org. */
  poll: 'delivery.poll_status',
  /** The per-org half of the poll, which is where the courier calls actually happen. */
  pollOrg: 'delivery.poll_org',
  /** M15: the stuck-parcel queue's bulk re-poll — a person's chosen list, asked about now. */
  repoll: 'delivery.repoll_parcels',
  /**
   * M15: §20's "API fetch" half of `delivery.import_settlement`, as a daily cron. Global: it
   * fires once and fans out one tenant job per courier account whose adapter can fetch.
   */
  fetchSettlements: 'delivery.fetch_settlements',
  /** The per-account half of the fetch, where the courier call and the import happen. */
  fetchAccountSettlements: 'delivery.fetch_account_settlements',
  /**
   * D-903: every quarter hour, the parcels handed over the brand's hours ago that the courier has
   * not received: each asked about once more (outside any transaction), then flagged once and
   * told to the supervisors. Global: one pass over the brands.
   */
  notReceivedSweep: 'delivery.not_received_sweep',
  /**
   * D-903: a ship's handover time, written after the ship commits when the parcel's row was
   * locked at that instant (the courier's own status path holds it).
   */
  recordHandover: 'delivery.record_handover',
  /**
   * D-1024: every quarter hour, a booking that spent its retries on the courier not answering
   * is booked again, for a day after the order's first booking. Global: one pass over the brands.
   */
  rebookSweep: 'delivery.rebook_sweep',
  /** M58 (D-1043): offer one outcome review (or every waiting one) to the right person. */
  reviewOfferDispatch: 'courier.review_offer_dispatch',
  /** M58: one review offer's deadline. */
  reviewOfferExpire: 'courier.review_offer_expire',
  /** M58: every minute, lapse what ran out and offer what waits. Global. */
  reviewOfferSweep: 'courier.review_offer_sweep',
  /** M59 (D-1058): ask the courier to fetch a customer return from the buyer. */
  returnRequest: 'courier.return_request',
} as const;

export const COURIER_QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  // M58: review offers, as M41's order offers.
  {
    name: COURIER_QUEUES.reviewOfferDispatch,
    scope: 'org',
    retryLimit: 3,
    retryDelaySeconds: 2,
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.reviewOfferExpire,
    scope: 'org',
    retryLimit: 3,
    retryDelaySeconds: 2,
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.reviewOfferSweep,
    scope: 'global',
    cron: '* * * * *',
    retryLimit: 0,
    expireInSeconds: 50,
  },
  {
    name: COURIER_QUEUES.book,
    scope: 'org',
    // `exclusive`, so the singleton key actually collapses a duplicate (D-207). Under
    // the default `standard` policy pg-boss enforces no key, and two workers running the
    // same booking would both pass `runBooking`'s pending check and book the parcel with
    // the courier twice. Safe because the one enqueue site always sets a key.
    policy: 'exclusive',
    // §20: "5 retries, then dead-letter → booking_failed". Half a minute before the first retry
    // (was 5 s, D-1026): a courier that answered late has finished creating the parcel by then,
    // so the retry's "do you already have it?" sees it.
    retryLimit: 5,
    retryDelaySeconds: 30,
    retryDelayMaxSeconds: 900,
    // A courier's API answers in seconds or not at all; the worst attempt is now about 90 s
    // (Steadfast's 30 s "do you have it?" and its 60 s `create_order`, D-1026). Two minutes rather than §20's fifteen, so a worker that died
    // holding a booking gets it retried inside the window a customer is still on the
    // phone.
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.cancel,
    scope: 'org',
    // `exclusive`, so the singleton key actually collapses a duplicate (D-207). Under
    // the default `standard` policy pg-boss enforces no key, and a duplicate would call
    // the courier's cancel endpoint twice. Safe because the one enqueue site always sets
    // a key.
    policy: 'exclusive',
    retryLimit: 5,
    retryDelaySeconds: 5,
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.webhook,
    scope: 'org',
    /*
     * §20: "Raw payload is stored before processing."
     *
     * Three retries rather than five. The payload is already durable, so a retry here is
     * only re-running the transition — and a webhook that has failed three times is
     * failing for a reason retrying will not fix (an order in a state the machine
     * refuses), so the fourth attempt is just a slower way of dead-lettering.
     */
    retryLimit: 3,
    retryDelaySeconds: 3,
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.poll,
    /*
     * Global, because §20's "every 30 min for stale active parcels" fires once for the
     * installation. Its handler fans out one tenant job per org — which is what
     * `assertValidQueue` insists on: a cron on a tenant queue would have to invent an org
     * id, and the one it would invent is whichever org is first in the seed.
     */
    scope: 'global',
    // Every quarter hour (was half-hourly, D-975): a parcel on its way to the courier's hub is
    // due after 15 quiet minutes (`AWAITING_HUB_POLL_MINUTES`), and a half-hourly cron would
    // make that up to 45. The rest still wait their account's hours, so this costs nothing more.
    cron: '*/15 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    // The fan-out only enqueues one job per org. Ten minutes, under the cron interval, so two
    // overlapping fan-outs never double every courier's rate-limit consumption.
    expireInSeconds: 600,
  },
  {
    name: COURIER_QUEUES.pollOrg,
    scope: 'org',
    retryLimit: 2,
    retryDelaySeconds: 30,
    expireInSeconds: 300,
  },
  {
    name: COURIER_QUEUES.repoll,
    scope: 'org',
    // A person is waiting on the answer, and a courier that is down now will be polled by the
    // quarter-hourly sweep anyway. One retry, so a blip does not cost them the click.
    retryLimit: 1,
    retryDelaySeconds: 30,
    expireInSeconds: 600,
  },
  {
    name: COURIER_QUEUES.fetchSettlements,
    scope: 'global',
    /*
     * Daily at 06:30 Asia/Dhaka (the runtime schedules every cron in Dhaka time). Couriers
     * issue statements for the previous day's collections overnight, and 06:30 puts the new
     * batches in front of accounts before the working day starts.
     */
    cron: '30 6 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    expireInSeconds: 600,
  },
  {
    name: COURIER_QUEUES.fetchAccountSettlements,
    scope: 'org',
    // Idempotent by fingerprint, so a retry after a half-finished run imports only what the
    // first attempt did not.
    retryLimit: 3,
    retryDelaySeconds: 120,
    expireInSeconds: 600,
  },
  {
    name: COURIER_QUEUES.notReceivedSweep,
    scope: 'global',
    cron: '*/15 * * * *',
    // The next quarter hour tries again, and each parcel is flagged once whatever happens. Twenty
    // courier questions a brand of at most 15 s each fit well inside 14 minutes.
    retryLimit: 0,
    expireInSeconds: 840,
  },
  {
    name: COURIER_QUEUES.rebookSweep,
    scope: 'global',
    cron: '*/15 * * * *',
    // The next quarter hour tries again; the sweep itself only writes rows and enqueues.
    retryLimit: 0,
    expireInSeconds: 600,
  },
  {
    name: COURIER_QUEUES.recordHandover,
    scope: 'org',
    retryLimit: 3,
    retryDelaySeconds: 10,
    expireInSeconds: 120,
  },
  {
    name: COURIER_QUEUES.returnRequest,
    scope: 'org',
    // `exclusive`, so the singleton key collapses a duplicate (D-207): two workers on one
    // take-back would ask the courier for two pickups. The one enqueue site always sets a key.
    policy: 'exclusive',
    // Never retried (ledger audit W3, as D-1026): a lost answer may hide a pickup already made,
    // and a second request may be a second pickup. A job that dies mid-call reports failed once,
    // and the agent checks the courier's panel before asking again (D-1058).
    retryLimit: 0,
    expireInSeconds: 120,
  },
];

/*
 * The payloads.
 *
 * Parsed rather than cast on the way out of the queue, for the reason `envelope.ts` gives
 * about `pgboss.job`: it is not our table, it has no RLS, and a handler that trusted a
 * cast payload would happily book a parcel for whatever consignment id it found. Money is
 * a decimal string, because JSON has no integer wide enough (invariant 1).
 */

export const bookParcelPayload = z
  .object({
    consignmentId: z.string().uuid(),
    orderId: z.string().uuid(),
    /** Who caused the booking, for the audit row the transition writes. */
    actorUserId: z.string().min(1).max(200),
  })
  .strict();

/** M59 (D-1058): one customer return's pickup request. */
export const returnRequestPayload = z
  .object({
    takebackId: z.string().uuid(),
    orderId: z.string().uuid(),
    consignmentId: z.string().uuid(),
    actorUserId: z.string().min(1).max(200),
  })
  .strict();
export type ReturnRequestPayload = z.infer<typeof returnRequestPayload>;

export const cancelParcelPayload = z
  .object({ consignmentId: z.string().uuid(), actorUserId: z.string().min(1).max(200) })
  .strict();

export const processWebhookPayload = z
  .object({ deliveryId: z.string().uuid(), courierAccountId: z.string().uuid() })
  .strict();

export const pollOrgPayload = z.object({ limit: z.number().int().min(1).max(500) }).strict();

export const repollPayload = z
  .object({
    consignmentIds: z.array(z.string().uuid()).min(1).max(100),
    /** Who asked, for the log line and the audit row the route already wrote. */
    actorUserId: z.string().min(1).max(200),
  })
  .strict();

export const fetchAccountSettlementsPayload = z
  .object({
    courierAccountId: z.string().uuid(),
    /** Who asked — `system:courier` for the cron, a user id for the console's button. */
    actorUserId: z.string().min(1).max(200),
  })
  .strict();

export type BookParcelPayload = z.infer<typeof bookParcelPayload>;
export type CancelParcelPayload = z.infer<typeof cancelParcelPayload>;
export type ProcessWebhookPayload = z.infer<typeof processWebhookPayload>;
export type PollOrgPayload = z.infer<typeof pollOrgPayload>;
export type RepollPayload = z.infer<typeof repollPayload>;
export type FetchAccountSettlementsPayload = z.infer<typeof fetchAccountSettlementsPayload>;

/** D-903: the handover a ship could not write at once (`delivery.record_handover`). */
export const recordHandoverPayload = z
  .object({
    orderId: z.string().uuid(),
    /** The ship's instant, ISO 8601. */
    at: z.string().datetime({ offset: true }),
    by: z.string().min(1),
  })
  .strict();
export type RecordHandoverPayload = z.infer<typeof recordHandoverPayload>;

/** M58: offer one review, or with null every waiting one in the brand. */
export const reviewOfferDispatchPayload = z
  .object({ reviewId: z.string().uuid().nullable() })
  .strict();
/** M58: one review offer's deadline. */
export const reviewOfferExpirePayload = z.object({ offerId: z.string().uuid() }).strict();
