# Steadfast's API guide (as the owner sent it)

Steadfast's own merchant API guide and webhook page, pasted by the owner on 2026-12-07 from
Steadfast's merchant panel (M59). The guide sits behind the panel's login, so this copy is the
one the repo can cite. **The keys in Steadfast's samples are the brand's own and are left out
here** (invariant 10); the samples below carry placeholders.

What this copy does not hold: each endpoint's own entry (its request fields and its answer). Only
the index, the status reference, the codes and the webhook page were pasted. Where the adapter
needs a field the guide's entry would give, the decisions name where it came from (D-916, D-918,
D-1026, D-1058).

What it settles:

- **There is no exchange.** None of the 21 endpoints and none of the nine webhook events is an
  exchange parcel. An exchange is booked in Steadfast's panel (D-1053).
- **A return request is for a parcel before it is delivered** ("Returns: ask for a parcel to come
  back to you before it is delivered"). M59 tries it for a delivered parcel at the owner's request
  and falls back to booking by hand (D-1058).

Where production disagrees with it:

- "Duplicate invoices are refused, so a retry cannot double-book": production made a new parcel
  for each timed-out retry of one invoice (D-1026), which the adapter follows.

## Base URL and headers

- Base URL: `https://portal.packzy.com/api/v1`
- Headers: `Api-Key`, `Secret-Key`, `Content-Type: application/json` (on POST).
- No login step and no token to refresh: both keys on every call.

## Book your first parcel (Steadfast's sample, keys removed)

```js
const res = await fetch('https://portal.packzy.com/api/v1/create_order', {
  method: 'POST',
  headers: {
    'Api-Key': '<api key>',
    'Secret-Key': '<secret key>',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    invoice: 'ORD-10231',
    recipient_name: 'Jahid Hasan',
    recipient_phone: '01712345678',
    recipient_address: 'Dhanmondi, Dhaka',
    cod_amount: 1060,
  }),
});

const { consignment } = await res.json();
```

## All endpoints (21)

| Method | Path                                                 | What it does                                                                              |
| ------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| GET    | `/ping`                                              | Are you there? No API key needed.                                                         |
| POST   | `/create_order`                                      | Book one parcel.                                                                          |
| POST   | `/create_order/bulk-order`                           | Book up to 500 parcels in one request.                                                    |
| POST   | `/create_order/bulk-order/extended`                  | The same, with per-field validation messages instead of codes.                            |
| GET    | `/status_by_cid/{consignment_id}`                    | Where a parcel is, by the id Steadfast gave.                                              |
| GET    | `/status_with_return_status_by_cid/{consignment_id}` | As above, and for a parcel coming back, how far back it has got.                          |
| GET    | `/status_by_invoice/{invoice}`                       | The same answer, by the merchant's order number.                                          |
| GET    | `/status_by_trackingcode/{tracking_code}`            | The same answer, by tracking code.                                                        |
| GET    | `/trackings_by_invoice/{invoice}`                    | Every step a parcel has been through.                                                     |
| GET    | `/parcel_states`                                     | How many parcels are in each dashboard state, and the COD on them.                        |
| GET    | `/parcel_states/{state}`                             | The parcels in one state, latest first, a page at a time.                                 |
| GET    | `/stats`                                             | Counts and COD per outcome for the parcels booked between two dates.                      |
| POST   | `/create_pickup_request`                             | Ask for a rider to collect from one of the merchant's addresses.                          |
| POST   | `/create_return_request`                             | Ask for a parcel to be brought back (the section: "before it is delivered").              |
| GET    | `/get_return_requests`                               | Return requests, newest first, ten to a page.                                             |
| GET    | `/get_return_request/{id}`                           | One return request, with the parcel it is about.                                          |
| GET    | `/get_balance`                                       | What Steadfast currently owes the merchant.                                               |
| GET    | `/payments`                                          | Payouts made, ten to a page.                                                              |
| GET    | `/payments/{payment_id}`                             | One payout, with every parcel it settled.                                                 |
| GET    | `/police_stations`                                   | Every thana Steadfast delivers to, with its district.                                     |
| GET    | `/fraud_check/score/{phone}`                         | A customer's delivery record: arrived, came back, and what other merchants have reported. |

Groups in the guide: Getting started (1), Authentication, Booking parcels (3), Checking status (5),
Parcels by state (2), Stats (1), Pickups (1), Returns (3), Balance and payments (3), Lookups (2),
Status reference, Response codes.

## Authentication and limits

- Missing or wrong credentials answer 401. After 10 failures in five minutes from one address and
  key, everything is refused with 429 for 60 minutes, correct keys included. Do not retry a 401 in
  a loop.
- Rate limits: 1,000 requests a minute, 6,000 for booking.
- **Keys belong to one profile.** A key issued for a business books onto that business and reads
  only its parcels and payouts; the main account's key cannot see a business's, and the other way
  round. Several named keys per profile, issued and revoked on "Your API keys".

## Two things that surprise people

- Steadfast replaces each of `{` `}` `;` `<` `>` `$` with a space before storing an address, a
  name or a note.
- Over-long values are cut, not refused: `invoice` 100 characters, `recipient_name` 100,
  `recipient_phone` 40, `recipient_address` 490, `note` 480 (D-920).

## Checking status

Answers are cached for 60 seconds; polling faster tells you nothing new. Prefer the webhook.

## Parcels by state

The four figures at the top of the dashboard (In review, Delivery processing, COD processing,
Return requests), counted the same way, and the parcels behind each. Read live, not cached.

## Status reference

### Delivery statuses

Anything ending `_approval_pending` is the rider's word, not Steadfast's yet. Do not settle the
books on it: wait for `delivered`, `partial_delivered` or `cancelled`.

| Status                               | Meaning                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `pending`                            | Booked and with Steadfast. Not yet attempted.                             |
| `in_review`                          | Just created and awaiting Steadfast's approval. Every parcel starts here. |
| `hold`                               | Held, usually an address or a payment question. Contact support.          |
| `delivered_approval_pending`         | The rider marked it delivered; accounts has not confirmed it yet.         |
| `partial_delivered_approval_pending` | The rider marked it partially delivered, awaiting confirmation.           |
| `cancelled_approval_pending`         | The rider marked it cancelled, awaiting confirmation.                     |
| `unknown_approval_pending`           | Awaiting confirmation, outcome not one of the above.                      |
| `delivered`                          | Delivered and confirmed. The COD is now owed to the merchant.             |
| `partial_delivered`                  | Part of the order was delivered and confirmed.                            |
| `cancelled`                          | Not delivered and confirmed. The parcel comes back.                       |
| `exceptional`                        | Lost, damaged or otherwise off the normal path. Contact support.          |
| `unknown`                            | Not a state the API recognises. Treat as "ask us".                        |

### Return statuses

Only from `/status_with_return_status_by_cid/{id}`, and only for a parcel that did not fully
arrive (Steadfast's spelling, `proccessing`, kept).

| Status                                    | Meaning                                         |
| ----------------------------------------- | ----------------------------------------------- |
| `partial_delivered_return_proccessing`    | Part delivered; the rest is being prepared.     |
| `partial_delivered_return_rider_assigned` | Part delivered; a rider is bringing the rest.   |
| `partial_delivered_return_received`       | Part delivered; the merchant has the rest back. |
| `cancelled_return_proccessing`            | Cancelled; the parcel is being prepared.        |
| `cancelled_return_rider_assigned`         | Cancelled; a rider is bringing it back.         |
| `cancelled_return_received`               | Cancelled; the merchant has it back.            |

## Response codes

| Code | Meaning                                  | What to do                                                                                               |
| ---- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 200  | Done, or answered.                       | Some endpoints report a per-item failure inside a 200: read the body.                                    |
| 400  | Not understood.                          | Usually a malformed or missing `data` payload on a bulk call.                                            |
| 401  | Not authenticated, or not yours.         | Wrong or revoked keys, or a parcel of another profile.                                                   |
| 403  | Authenticated, but not allowed now.      | An inactive account, or ownership (KYC) details to resubmit.                                             |
| 422  | A field was rejected.                    | Read `errors` for the field names.                                                                       |
| 429  | Too many requests, or too many failures. | Back off; repeated bad keys lock the client out.                                                         |
| 500  | Steadfast's fault.                       | The guide: "retry with the same invoice; duplicate invoices are refused". Production disagrees (D-1026). |

## Webhook

Steadfast POSTs JSON to the callback URL for the main account (or one per business profile) and
waits up to 5 seconds for a 2xx. The panel shows the delivery health (on 2026-12-07: "Working, the
last delivery got 201 in 192 ms").

- Callback URL: `https://<console host>/v1/courier/webhooks/<org id>/steadfast`, https only.
- Auth token (optional): letters, digits and `- _ . =`. Sent as `Authorization: Bearer <token>` and
  used to sign each request.

### What Steadfast sends

| Header            | Value                                                       |
| ----------------- | ----------------------------------------------------------- |
| `Content-Type`    | `application/json`                                          |
| `Authorization`   | `Bearer <auth token>`                                       |
| `X-Signature`     | HMAC-SHA256 of the raw body, hex, keyed with the auth token |
| `Idempotency-Key` | The same value when Steadfast retries the same event        |
| `User-Agent`      | `Steadfast-Webhook/1.0`                                     |

Answers and retries: any 2xx is accepted. A 5xx or no answer is retried after 30 seconds and after
2 minutes (3 attempts in all). A 4xx is not retried.

Verifying: HMAC-SHA256 of the raw body with the auth token, compared with `X-Signature`; ignore an
`Idempotency-Key` already handled. (The ERP checks the bearer token today; the signature and the
key are a follow-up.)

### Events (`notification_type`)

- `delivery_status`: a parcel's delivery status changed; `status` is `pending`, `delivered`,
  `partial_delivered`, `cancelled` or `unknown`.
- `tracking_update`: a new tracking step for a parcel.
- `consignment_update`: the merchant changed a parcel (its address or COD, for example).
- `return_list_accepted`: the merchant confirmed receipt of a return list.
- `payment_request`: a payout was requested.
- `cancel_request`: a cancellation request was raised or decided for a parcel.
- `return_request`: a return request was raised for a parcel.
- `pickup_request`: a pickup was requested.
- `user_update`: the account's details changed.

Only `delivery_status` has a documented body:

```json
{
  "notification_type": "delivery_status",
  "consignment_id": 12345,
  "invoice": "INV-67890",
  "cod_amount": 1500.0,
  "status": "delivered",
  "delivery_charge": 100.0,
  "tracking_message": "Your package has been delivered successfully.",
  "updated_at": "2025-03-02 12:45:30"
}
```

### Steadfast's verification sample (Node.js, Express)

```js
const crypto = require('crypto');
app.post('/steadfast/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const expected = crypto
    .createHmac('sha256', process.env.STEADFAST_TOKEN)
    .update(req.body)
    .digest('hex');
  const given = req.get('X-Signature') || '';
  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  ) {
    return res.sendStatus(401);
  }
  const event = JSON.parse(req.body);
  // … handle event.notification_type …
  res.json({ status: 'success' });
});
```
