/**
 * Returns after delivery and buyer credit (M59, D-1054 to D-1058; D-607's pattern): the order
 * page's returns card and "Use credit", the customer-return page, the buyer's credit, and
 * accounts' buyer refunds. The English section, shipped with those screens' lazy chunks. Every
 * act here is a person's at the brand after the buyer called: nothing is offered to the buyer.
 * No string names a brand: the console is white-label (M31).
 */
const en = {
  // The order page.
  'tb.detail.customerReturn': 'Customer return',
  'tb.panel.title': 'Returns after delivery',
  'tb.panel.empty': 'Nothing has come back from the buyer since delivery.',
  'tb.panel.open': 'New customer return',
  'tb.panel.credit': 'Buyer’s credit',
  'tb.kind.customer_return': 'Customer return',
  'tb.kind.exchange': 'Exchange',
  'tb.status.open': 'Waiting for the pieces',
  'tb.status.received': 'Received',
  'tb.status.cancelled': 'Cancelled',
  'tb.status.called_off': 'Called off',
  'tb.how.courier_pickup': 'The courier picks it up',
  'tb.how.customer_sends': 'The buyer sends it',
  'tb.how.in_hand': 'The buyer brings it in',
  'tb.how.exchange_parcel': 'Comes back with the exchange parcel',
  'tb.reason': 'Reason',
  'tb.pieces': 'Pieces',
  'tb.charge': 'Return charge',
  'tb.value': 'Pieces’ value',
  'tb.paid': 'Paid for the pieces',
  'tb.owed': 'Owed to the buyer',
  'tb.choice.label': 'The buyer gets',
  'tb.choice.credit': 'Credit for a later order',
  'tb.choice.refund': 'A refund from accounts',
  'tb.choice.change': 'Change',
  'tb.refund.requested': 'Refund waiting for accounts',
  'tb.refund.paid': 'Refund paid',
  'tb.refund.cancelled': 'Refund cancelled',
  'tb.courier.queued': 'Asking the courier for a pickup',
  'tb.courier.requested': 'The courier accepted the pickup',
  'tb.courier.refused': 'The courier did not take the request. Book the pickup in its own panel.',
  'tb.courier.failed': 'The courier did not answer. Book the pickup in its own panel.',
  'tb.courier.ref': 'Request',
  'tb.courier.askAgain': 'Ask the courier again',
  'tb.pickup.label': 'Pickup consignment ID',
  'tb.pickup.hint': 'Booked in the courier’s own panel? Write its consignment ID here.',
  'tb.pickup.save': 'Save',
  'tb.openedBy': 'Opened by',
  'tb.closedBy': 'Closed by',
  'tb.cancel': 'Cancel the return',
  'tb.cancel.title': 'Cancel this return',
  'tb.cancel.detail':
    'The buyer keeps the pieces. Nothing was booked when it was opened, so the books do not change. If the return station has opened the bag but not scanned every piece back and closed it, that inspection is cancelled too.',
  'tb.cancel.reason': 'Why',
  'tb.cancel.keep': 'Keep it open',
  'tb.failed': 'That did not work:',
  'tb.saved': 'Saved.',

  // The customer-return page.
  'tb.new.title': 'Customer return',
  'tb.new.subtitle':
    'The buyer called to give back pieces they received. Nothing is booked until the pieces reach the return station.',
  'tb.new.pieces': 'Pieces coming back',
  'tb.new.held': 'With the buyer',
  'tb.new.less': 'One fewer',
  'tb.new.more': 'One more',
  'tb.new.reason': 'Why the buyer is returning them',
  'tb.new.chooseReason': 'Choose a reason',
  'tb.new.how': 'How it comes back',
  'tb.new.howHint.courier_pickup':
    'The ERP asks the order’s courier for a pickup. If it refuses, book the pickup in its own panel.',
  'tb.new.howHint.customer_sends': 'The buyer sends the pieces to the brand.',
  'tb.new.howHint.in_hand': 'The buyer brings the pieces to the brand.',
  'tb.new.charge': 'Return charge (Tk)',
  'tb.new.chargeHint':
    'The buyer bears the delivery charge. Change it only if you agreed something else.',
  'tb.new.note': 'Note',
  'tb.new.summary': 'When every piece is back',
  'tb.new.submit': 'Open the return',
  'tb.new.nothing': 'Choose at least one piece coming back.',
  'tb.new.chargeTooHigh': 'The charge cannot be more than the buyer paid for the pieces.',
  'tb.new.short': 'Not collected at delivery',
  'tb.new.chargeInvalid': 'Write the charge in taka, like 60 or 60.50.',
  'tb.new.notOpen': 'A return cannot be opened on this order now.',
  'tb.new.notOnOrder': 'That piece is not on this order, or every one of it is already chosen.',
  'tb.new.choose': 'Choose what the buyer gets.',

  // The exchange page and the exchange on the order page (M59, D-1053, D-1056).
  'tb.detail.exchange': 'Exchange',
  'tb.detail.exchangeOf': 'Exchange of {no}',
  'tb.detail.exchangedBy': 'Exchanged by {no}',
  'tb.panel.exchange': 'New exchange',
  'tb.x.title': 'Exchange',
  'tb.x.subtitle':
    'The buyer called to swap pieces they received. A new order goes out with the new pieces, marked Exchange, and its rider brings the old pieces back. Nothing is booked until that parcel is delivered.',
  'tb.x.back': 'Pieces coming back',
  'tb.x.out': 'New pieces going out',
  'tb.x.outEmpty': 'Add the pieces the buyer wants instead.',
  'tb.x.price': 'Price (Tk)',
  'tb.x.remove': 'Remove',
  'tb.x.added': 'Added {item}.',
  'tb.x.delivery': 'Delivery charge (Tk)',
  'tb.x.deliveryHint': 'The buyer bears the exchange parcel’s delivery charge, as on the order.',
  'tb.x.choice': 'Credit left after the new parcel goes to the buyer as',
  'tb.x.summary': 'The exchange parcel',
  'tb.x.credit': 'Credit for the pieces back',
  'tb.x.newItems': 'New pieces',
  'tb.x.deliveryRow': 'Delivery charge',
  'tb.x.cod': 'The rider collects',
  'tb.x.leftover': 'Left for the buyer',
  'tb.x.booking':
    'The new order is confirmed at once. Book it in the courier’s panel marked Exchange, then write its consignment ID on the new order.',
  'tb.x.submit': 'Open the exchange',
  'tb.x.notOpen': 'An exchange cannot be opened on this order now.',
  'tb.x.nothingBack': 'Choose at least one piece coming back.',
  'tb.x.nothingNew': 'Add at least one new piece.',
  'tb.x.unpaid':
    'The buyer paid nothing for those pieces, so an exchange gives no credit. Raise the new pieces as their own order.',
  'tb.x.priceInvalid': 'Write each price and the delivery charge in taka, like 1500 or 60.50.',
  'tb.x.order': 'Exchange order',
  'tb.x.waiting':
    'Waiting for exchange parcel {no} to be delivered. Its rider brings these pieces back.',
  'tb.x.delivered':
    'Exchange parcel delivered. Its rider is bringing these pieces back; what is left for the buyer is theirs once they arrive.',
  'tb.x.calledOff': 'The exchange parcel did not reach the buyer, so nothing was exchanged.',
  'tb.x.cancelHint': 'To call it off, cancel exchange order {no}.',
  // D-1070: an exchange sent out as an ordinary order before exchanges existed, attached.
  'tb.panel.attach': 'Attach exchange order',
  'tb.at.title': 'Attach an exchange order',
  'tb.at.subtitle':
    'Before exchanges were in the ERP, the new pieces went out as an ordinary order with the old pieces’ value taken off as a discount. Attach that order here: it becomes this order’s exchange, its delivery moves this order to Exchange, and the return station takes the old pieces back.',
  'tb.at.which': 'The order sent as the exchange',
  'tb.at.none': 'This buyer has no later order that could be its exchange.',
  'tb.at.discount': 'Order discount',
  'tb.at.cod': 'COD',
  'tb.at.all': 'Every piece',
  'tb.at.used': 'Credit already given on {no} (Tk)',
  'tb.at.usedHint':
    'The part of its discount that paid for the pieces coming back. The rest stays a discount.',
  'tb.at.choice': 'Credit left over goes to the buyer as',
  'tb.at.summary': 'After attaching',
  'tb.at.given': 'Already given as discount',
  'tb.at.discountLeft': 'Stays a discount on {no}',
  'tb.at.codSame': 'Its COD does not change: the rider collected what was agreed.',
  // D-1073: the courier's word for an exchange parcel it handed over.
  'tb.at.partly':
    'The courier called {no} partly delivered, as it does when its rider takes old pieces back. Attaching it records {no} as delivered: the buyer took every new piece, apart from any you count as back at the door.',
  'tb.at.now':
    '{no} reached the buyer, so the exchange is made now: this order becomes Exchange and the return station takes the old pieces.',
  'tb.at.later': 'The exchange is made when {no} is delivered.',
  'tb.at.submit': 'Attach as the exchange',
  'tb.at.choose': 'Choose the order that was sent as the exchange.',
  'tb.at.unpaid': 'The buyer paid nothing for those pieces, so there is no credit to attach.',
  'tb.at.overDiscount': 'That is more than the order discount on {no}.',
  'tb.at.overCredit': 'That is more than the buyer paid for the pieces coming back.',
  'tb.at.amountInvalid': 'Write the amount in taka, like 1497 or 60.50.',
  // D-1072: an exchange settled at the door, the buyer keeping a mix of old and new pieces.
  'tb.door.title': 'Pieces of {no} that came back at the door',
  'tb.door.detail':
    'If the buyer refused some of the new pieces, count the ones in the rider’s bag. Leave them at nothing when the buyer kept every new piece.',
  'tb.door.collected': 'What {no}’s rider collected (Tk)',
  'tb.door.collectedHint':
    'What the courier owes for the parcel now. Lower it when its COD was cut at the courier by phone.',
  'tb.door.settled':
    'The courier’s statement for this parcel is already in, so what its rider collected is on it.',
  'tb.door.oldPaid': 'Paid for the pieces of {no}',
  'tb.door.newPaid': 'Booked for the pieces of {no}',
  'tb.door.uncollected': 'Not collected by the rider',
  'tb.door.short': 'Not covered: the brand’s loss',
  'tb.door.overCollected':
    'The rider cannot have collected more than the courier owes for the parcel.',
  'tb.door.sameItem':
    'The same item came back from both orders, and the return station cannot tell those pieces apart. Settle this one with accounts.',
  'tb.door.allNew':
    'Every new piece came back, so the buyer kept none of the exchange: that is the parcel’s return.',
  'tb.door.barred':
    'This changes what the buyer or the courier owes, so an admin or a branch manager settles it.',
  'tb.door.check':
    'Check the rider’s bag and what was collected before you settle: the station receives the bag as one return.',
  'tb.door.fromParcel': 'From {no}',
  'tb.at.leftoverCheck':
    'The buyer is owed this once the pieces are received, as credit or a refund. If it was paid back when the exchange was sent, choose a refund, and accounts records it from the wallet it left.',
  'tb.at.leftoverBarred':
    'This leaves the buyer something, so an admin or a branch manager attaches it. Ask one of them.',
  // The order's parcel, booked by hand as an exchange.
  'tb.parcel.title': 'Book this exchange in the courier’s panel',
  'tb.parcel.badge': 'To book in the courier’s panel',
  'tb.parcel.partialHeld':
    'The courier said partly delivered, so this exchange waits for a person: call the buyer, then use Mark delivered, Partial delivery or Start return.',
  'tb.parcel.detail':
    'The courier’s API cannot book an exchange. In its panel, create the parcel marked Exchange with these details, then write the consignment ID it gives below.',
  'tb.parcel.recipient': 'Recipient',
  'tb.parcel.phone': 'Phone',
  'tb.parcel.address': 'Address',
  'tb.parcel.cod': 'COD (Tk)',
  'tb.parcel.invoice': 'Invoice',
  'tb.parcel.note': 'Note',
  'tb.parcel.noteText': 'Exchange: collect the old pieces of {no}.',
  'tb.parcel.copy': 'Copy',
  'tb.parcel.copied': 'Copied',

  // Credit on an order, and the buyer's page.
  'tb.use.title': 'Buyer’s credit',
  'tb.use.available': 'Available',
  'tb.use.onOrder': 'On this order',
  'tb.use.spent': 'Spent on delivery',
  'tb.use.amount': 'Amount (Tk)',
  'tb.use.apply': 'Use credit',
  'tb.use.remove': 'Take it off',
  'tb.use.hint': 'Credit is this order’s advance: the rider collects that much less.',
  'tb.buyer.title': 'Credit',
  'tb.buyer.balance': 'Balance',
  'tb.buyer.empty': 'This buyer has no credit moves.',
  'tb.buyer.refund': 'Refund to the buyer',
  'tb.buyer.refundTitle': 'Ask accounts for a refund',
  'tb.buyer.refundDetail':
    'Accounts pays it from a wallet. The amount leaves the buyer’s credit now and comes back if the refund is cancelled.',
  'tb.buyer.send': 'Send to accounts',
  'tb.buyer.refunds': 'Refunds',
  'tb.buyer.cancelRefund': 'Cancel the refund',
  'tb.buyer.cancelRefundTitle': 'Cancel this refund',
  'tb.buyer.cancelRefundDetail': 'The amount goes back on the buyer’s credit.',
  'tb.col.when': 'When',
  'tb.col.what': 'What',
  'tb.col.order': 'Order',
  'tb.col.amount': 'Amount',
  'tb.col.by': 'By',
  'tb.col.status': 'Status',
  'tb.col.buyer': 'Buyer',
  'tb.entry.return_credit': 'Return received',
  'tb.entry.exchange_leftover': 'Exchange leftover',
  'tb.entry.applied': 'Used on an order',
  'tb.entry.released': 'Back from an order',
  'tb.entry.refund_requested': 'Refund asked',
  'tb.entry.refund_cancelled': 'Refund cancelled',

  // Accounts → Advances → Buyer refunds.
  'tb.refunds.tab': 'Buyer refunds',
  'tb.refunds.empty': 'No buyer refunds are waiting.',
  'tb.refunds.emptyDetail': 'An agent asks for one from a customer return or the buyer’s credit.',
  'tb.refunds.pay': 'Pay',
  'tb.refunds.payTitle': 'Record this refund as paid',
  'tb.refunds.payDetail':
    'Send the money to the buyer first, then record the wallet it left and its transaction ID.',
  'tb.refunds.wallet': 'Paid from',
  'tb.refunds.pickWallet': 'Choose a wallet',
  'tb.refunds.ref': 'Transaction ID',
  'tb.refunds.done': 'Refund recorded.',
  'tb.refunds.close': 'Close',
} as const;

/** The keys of this section. */
export type TakebacksKey = keyof typeof en;

export { en };
