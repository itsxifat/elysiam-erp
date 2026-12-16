# D-1072 · An exchange settled at the door

The owner, 2026-12-16: ELY-2612-00018 (0160-XL, 0295-XL) was exchanged by ELY-2612-00377
(0221-XL, 0224-XL), sent before the ERP had exchanges as an ordinary order at full price, its COD
cut to Tk 100 by phone at Steadfast. At the door the buyer kept 0295 and 0221, and the rider brought
back 0160 (old) and 0224 (new) in one bag, collecting Tk 100. "Make a solution … so we can deal
with this and further same situations." Chosen: one door screen.

## What the screen records

On the original's returns card, **Attach exchange order** (D-1070) gains two optional parts:

- **Pieces of the exchange parcel that came back**: new pieces the buyer refused at the door.
- **What the rider collected** on the exchange parcel: defaults to what the courier owes for it.

Left empty, the attach is D-1070's, unchanged.

## The rule (`planExchangeDoor`, pure)

- P_A: what the buyer paid for the original's pieces back (`planExchange`, D-1060).
- T: the exchange parcel's typed order discount (`exchangeAttachableDiscount`), all of it the
  exchange's credit unless the agent says less (U1). It moves to the parcel's advance, as D-1070.
- N_B: what the parcel's delivery booked for its refused pieces, worked out after U1.
- U2: what the courier owes for the parcel less what the rider collected (never negative).
- Before the collection: Customer advance holds P_A + N_B − U1. The uncollected U2 is spent from
  it; what is left is the buyer's leftover L, paid at the station receipt (D-1068). What it
  cannot cover is a short collection (Sales discounts), the brand's loss as any short collection.

## Books (one transaction, keys on the take-back)

1. `order_takeback:<id>:swapped` (existing): the original's pieces, Dr Sales revenue N_A /
   Cr Customer advance P_A (/ Sales discounts share), Dr Goods in transit / Cr COGS.
2. `order_takeback:<id>:attached` (existing): Dr Customer advance U1 / Cr Sales revenue U1.
3. `order_takeback:<id>:refused` (new event of the swap rule): the parcel's refused pieces,
   Dr Sales revenue N_B / Cr Customer advance N_B, Dr Goods in transit / Cr COGS.
4. `order_takeback:<id>:door` (new rule): Cr Courier receivable U2 (party: the courier),
   Dr Customer advance (P_A + N_B − U1 − L, signed), Dr Sales discounts (short).

Customer advance nets to L. The courier's expected collection falls by U2
(`courier.collection_adjustments`, through a port the courier module registers), so its statement
matches. Refused: a parcel already settled or carrying a booked collection difference, every piece
of the parcel back, a SKU on both orders, a collection above what the courier owes.

## Station

The exchange's take-back carries the parcel's refused pieces too (the line trigger allows the
exchange order's lines), so the hub opens the whole bag by either label as one return and receives
both orders' pieces from Goods in transit at their dispatch cost; a missing one is a courier claim.

## Tests

Domain: `planExchangeDoor` with properties (Customer advance nets to L; leftover and short never
both; the D-1070 case unchanged); the door posting rule balances. Real Postgres: the owner's case
(L 0, courier owes Tk 100, a Tk 100 statement matches with no new difference, the bag received by
the parcel's label, stock back, trial balance 0); the full COD collected (L = Tk 998); a short;
the refusals. Ledger audit before deploy.
