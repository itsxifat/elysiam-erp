/**
 * Courier outcome reviews (M58, D-1037 to D-1045; D-607's pattern): the review screen, the
 * Reviews tab on the sales desk, and the order page's banner and history. The English section,
 * shipped with those screens' lazy chunks. No string names a brand: the console is
 * white-label (M31).
 */
const en = {
  // The dock's offer card and Settings → Workflow's review settings (lazy chunks only).
  'rv.dock.announce': 'Courier outcome to review offered to you:',
  'rv.dock.title': 'Courier outcome to review',
  'rv.dock.detail':
    'Accept it to call the buyer and record what happened. If you do not, it goes to the next person.',
  'rv.dock.partial': 'The courier says partly delivered',
  'rv.dock.return': 'The courier says it is coming back',
  'rv.dock.collected': 'Courier collected',
  'rv.dock.noAmount': 'No amount given',
  'rv.settings.reviews': 'Courier outcome reviews',
  'rv.settings.reviewsDetail':
    'When a courier reports a parcel partly delivered or coming back, a sales person calls the buyer and records what really happened before anything is booked.',
  'rv.settings.reviewsEnabled': 'Courier outcomes open a review',
  'rv.settings.reviewsEnabledHint':
    'Off: a partial delivery is booked on the courier’s word, as before, and nobody is asked to call.',
  'rv.settings.reviewsAuto': 'Offer reviews automatically',
  'rv.settings.reviewsAutoHint':
    'Offered to the order’s own agent first, then to the active person with the fewest open reviews, with the same countdown as orders. Off: they wait in the Reviews tab for anyone to take.',
  'rv.settings.reviewDue': 'Overdue after (hours)',
  'rv.settings.reviewDueHint':
    'An open review older than this is marked overdue. Between 1 and 168.',
  'rv.settings.backfill': 'Open reviews for parcels already reported',
  'rv.settings.backfillHint':
    'For parcels a courier reported partly delivered or coming back before reviews were on. An order that already has a review is left alone, so running it twice opens nothing new.',
  'rv.settings.backfilling': 'Opening…',
  'rv.settings.backfilled': '{opened} opened, {skipped} skipped.',
  'rv.title': 'Outcome review',
  'rv.titleOf': 'Review of {no}',
  'rv.back': 'Back to reviews',
  'rv.loading': 'Loading…',
  'rv.failed': 'That did not work. Try again.',
  'rv.retry': 'Try again',
  'rv.cancel': 'Cancel',
  'rv.close': 'Close',
  'rv.someone': 'A colleague',
  'rv.notFound': 'No such review',
  'rv.notFoundDetail': 'It may belong to another branch, or the link is wrong.',
  'rv.errorTitle': 'The review could not be loaded',
  'rv.errorDetail': 'Check your connection and try again.',
  'rv.deniedTitle': 'Reviews are for the order desk',
  'rv.deniedDetail': 'Your role does not read orders.',
  'rv.readOnly': 'You can read this review. Working one needs the order desk.',

  // What the courier said.
  'rv.kind.partial': 'Partly delivered',
  'rv.kind.return': 'Coming back',
  'rv.courier.says': 'Courier says',
  'rv.courier.collected': 'collected',
  'rv.courier.noAmount': 'no amount given',
  'rv.courier.statement': 'Courier statement',
  'rv.courier.raw': 'Courier’s own word',
  'rv.courier.wordPartial': 'The courier says this parcel was partly delivered.',
  'rv.courier.wordReturn': 'The courier says this parcel is coming back.',
  'rv.courier.partial_delivered': 'Partly delivered',
  'rv.courier.delivered': 'Delivered',
  'rv.courier.cancelled': 'Cancelled',
  'rv.courier.return_in_transit': 'Returning',
  'rv.courier.returned_to_merchant': 'Returned',
  'rv.courier.other': 'Other',

  // Badges.
  'rv.badge.overdue': 'Overdue',
  'rv.badge.urgent': 'Bag waiting at the station',
  'rv.badge.courierChanged': 'Courier changed its word',
  'rv.badge.contradicted': 'A kept piece came back',
  'rv.badge.revision': 'Revision {n}',
  'rv.badge.backfill': 'Opened later',
  'rv.status.open': 'Open',
  'rv.status.done': 'Done',
  'rv.status.withdrawn': 'Withdrawn',

  // Who holds it.
  'rv.holder.nobody': 'Nobody has this review yet',
  'rv.holder.nobodyDetail': 'Take it before you call the buyer, so nobody else calls them too.',
  'rv.holder.mine': 'You are reviewing this order',
  'rv.holder.mineDetail': 'Call the buyer, then record what happened at the door.',
  'rv.holder.other': 'Reviewed by {name}',
  'rv.holder.otherDetail':
    'Logging a call or saving asks you to acknowledge them first; they will be told.',
  'rv.holder.since': 'since',
  'rv.take': 'Take',
  'rv.taking': 'Taking…',
  'rv.release': 'Release',
  'rv.releaseDetail': 'Put it back in the queue for someone else.',
  'rv.handTo': 'Hand to…',
  'rv.handTitle': 'Hand this review to someone',
  'rv.handPerson': 'Person',
  'rv.handChoose': 'Choose a person',
  'rv.handQueue': 'Back to the queue, for anyone',
  'rv.hand': 'Hand over',
  'rv.ack.title': 'Someone else is reviewing this order',
  'rv.ack.detail':
    'They took it first. Go ahead only if you agreed with them; they will be told what you did.',
  'rv.ack.go': 'Go ahead',
  'rv.ack.stop': 'Leave it to them',

  // Calls.
  'rv.calls.title': 'Calls to the buyer',
  'rv.calls.caption':
    'Log every attempt. They are kept with this review, apart from the order’s verification calls.',

  // What happened.
  'rv.outcome.legend': 'What happened at the door',
  'rv.outcome.took_all': 'Took everything',
  'rv.outcome.took_some': 'Took some pieces',
  'rv.outcome.paid_return': 'Returned everything, paid the delivery charge',
  'rv.outcome.returned': 'Returned everything, paid nothing',
  'rv.outcomeHint.took_all': 'Every piece kept. Choose the price of each.',
  'rv.outcomeHint.took_some': 'Some pieces kept, the rest given back to the rider.',
  'rv.outcomeHint.paid_return':
    'Every piece given back; the buyer paid all or part of the delivery charge.',
  'rv.outcomeHint.returned': 'Every piece given back and nothing paid.',
  'rv.outcome.choose': 'Choose what happened to see the figures.',
  'rv.outcome.prefilled': 'Prefilled from what is known so far. Confirm it with the buyer.',

  // The pieces.
  'rv.lines.title': 'Pieces kept',
  'rv.lines.caption':
    'The price of each kept piece: the order’s own, the regular price, a running flash price, or one you type.',
  'rv.lines.item': 'Item',
  'rv.lines.ordered': 'Ordered',
  'rv.lines.back': 'Already back',
  'rv.lines.kept': 'Kept',
  'rv.lines.price': 'Price of one',
  'rv.lines.total': 'Kept value',
  'rv.lines.fewer': 'One fewer kept: {item}',
  'rv.lines.more': 'One more kept: {item}',
  'rv.lines.priceOf': 'Price of {item}',
  'rv.lines.typedOf': 'Typed price of {item}, in taka',
  'rv.lines.allBack': 'Every piece comes back to the return station.',
  'rv.price.order': 'Order price',
  'rv.price.regular': 'Regular price',
  'rv.price.flash': 'Flash price',
  'rv.price.typed': 'Typed price',
  'rv.price.invalid': 'Type a price in taka, like 650 or 650.50.',

  // The money.
  'rv.money.title': 'Payment and reason',
  'rv.money.typedDiscount': 'Discount given on the call',
  'rv.money.typedDiscountHint':
    'Beside the offers. Starts at the kept pieces’ share of the order’s own discount.',
  'rv.money.delivery': 'Delivery charge paid',
  'rv.money.deliveryHint':
    'Full, part or none. More than the order charged needs a note. The order charged {amount}.',
  'rv.money.invalid': 'Type an amount in taka.',
  'rv.reason.label': 'Return reason',
  'rv.reason.choose': 'Choose a reason',
  'rv.reason.hint': 'Required whenever anything came back.',
  'rv.note.label': 'Note',
  'rv.note.hint':
    'What the buyer said. Required when they paid more for delivery than the order charged.',

  // The summary.
  'rv.sum.title': 'What the buyer paid',
  'rv.sum.buyerPaid': 'Buyer paid',
  'rv.sum.kept': 'Kept pieces at these prices',
  'rv.sum.offers': 'Offers',
  'rv.sum.discount': 'Discount on the call',
  'rv.sum.delivery': 'Delivery charge paid',
  'rv.sum.advance': 'Advance already paid',
  'rv.sum.courier': 'Courier says',
  'rv.sum.cod': 'Order’s cash on delivery',
  'rv.sum.difference': 'Difference from the courier',
  'rv.sum.noCourier': 'Not given',
  'rv.sum.after': 'After saving',
  'rv.sum.updating': 'Updating the figures…',
  'rv.plan.saleAll': 'The books record the sale of every piece at these prices.',
  'rv.plan.sale':
    'The books record a sale of the kept pieces at these prices; the delivery charge paid is delivery income.',
  'rv.plan.paidReturn': 'The books record the delivery charge paid as delivery income.',
  'rv.plan.none': 'Nothing is booked: the buyer paid nothing.',
  'rv.plan.correction':
    'This corrects what was booked on the courier’s word: the books are trued up to these figures.',
  'rv.plan.stationOne': 'The return station expects 1 piece back.',
  'rv.plan.station': 'The return station expects {n} pieces back.',
  'rv.plan.statement': 'The courier’s payment statement is checked against {amount}.',
  'rv.offersUnapplied':
    'An offer you chose does not apply to the kept pieces. Untick it, or change the pieces, to save.',
  'rv.save': 'Save review',
  'rv.saving': 'Saving…',
  'rv.saved': 'Review saved.',

  // A done review.
  'rv.done.title': 'What was recorded',
  'rv.done.by': 'Recorded by',
  'rv.done.on': 'on',
  'rv.done.moved': 'The order moved',
  'rv.done.stayed': 'The order stayed',
  'rv.done.reason': 'Return reason',
  'rv.done.note': 'Note',
  'rv.done.redo': 'Redo review',
  'rv.done.redoing': 'Opening…',
  'rv.done.redoDetail':
    'Opens a new revision for you to work. Saving it corrects the books; the record of this one stays.',
  'rv.done.newer': 'A newer review of this order',
  'rv.withdrawn': 'This review was withdrawn',
  'rv.withdrawnDetail': 'Nothing was booked from it.',

  // The Reviews tab.
  'rv.tab': 'Reviews',
  'rv.queue.filter': 'Which reviews',
  'rv.queue.mine': 'Mine',
  'rv.queue.waiting': 'Waiting',
  'rv.queue.all': 'All open',
  'rv.queue.done': 'Done',
  'rv.queue.caption': 'Courier outcome reviews',
  'rv.queue.col.order': 'Order',
  'rv.queue.col.buyer': 'Buyer',
  'rv.queue.col.courier': 'Courier says',
  'rv.queue.col.opened': 'Opened',
  'rv.queue.col.holder': 'Reviewed by',
  'rv.queue.col.calls': 'Calls',
  'rv.queue.col.callBack': 'Call back',
  'rv.queue.col.outcome': 'Outcome',
  'rv.queue.col.paid': 'Buyer paid',
  'rv.queue.col.done': 'Done',
  'rv.queue.open': 'Open',
  'rv.queue.openAria': 'Open the review of {no}',
  'rv.queue.takeAria': 'Take the review of {no}',
  'rv.queue.empty': 'No reviews here',
  'rv.queue.emptyDetail':
    'A courier’s partial delivery or return opens one, for someone to call the buyer.',
  'rv.queue.page': 'Page {page} of {pages}',
  'rv.queue.previous': 'Previous page',
  'rv.queue.next': 'Next page',

  // The order page.
  'rv.banner.title': 'An outcome review is open',
  'rv.banner.heldBy': 'Held by {name}.',
  'rv.banner.waiting': 'Waiting for someone to take it.',
  'rv.banner.yours': 'It is yours.',
  'rv.banner.open': 'Open review',
  'rv.history.title': 'Outcome reviews',
  'rv.history.paid': 'Buyer paid',
  'rv.history.view': 'View',
  'rv.history.viewAria': 'View revision {n}',
} as const;

/** The keys of this section. */
export type ReviewsKey = keyof typeof en;

export { en };
