/**
 * The Analytics dashboard's insights (D-607's pattern): what the month's figures say, in words.
 * Moved out of the core catalogue in M58 so the first download stays inside its budget; the
 * dashboard, a lazy chunk, registers it. No string names a brand: the console is white-label.
 */
const en = {
  'analytics.insights': 'What the rules noticed',
  'analytics.insights.month': 'For {month}, against your own three months before it',
  'analytics.insights.none': 'No rule fired for this month.',
  'analytics.insight.outsideDhakaReturns.title': 'Outside-Dhaka returns are high',
  'analytics.insight.outsideDhakaReturns.detail':
    '{rate} of outside-Dhaka parcels came back, {gap} above your usual of {median}. Consider an advance delivery charge on outside-Dhaka COD orders.',
  'analytics.insight.returnRateRising.title': 'The return rate is rising',
  'analytics.insight.returnRateRising.detail':
    'Returns are {rate}, up from {previous} last month. Check which channels and products the returns come from.',
  'analytics.insight.campaignBelowBreakEven.title': 'A campaign is below break-even',
  'analytics.insight.campaignBelowBreakEven.detail':
    '{campaign} spent {spend} and returned {roas} in delivered goods. Review its audience or pause it.',
  'analytics.insight.cpdoRising.title': 'Delivered orders cost more to win',
  'analytics.insight.cpdoRising.detail':
    'Ad spend per delivered order is {cpdo}, up {rise} from {previous} last month.',
  'analytics.insight.slowPickup.title': 'Orders wait too long at the desk',
  'analytics.insight.slowPickup.detail':
    'The mean pickup is {mean} over {pickups} orders. Put more agents on the queue at busy hours.',
  'analytics.insight.channelReturns.title': 'One channel returns more',
  'analytics.insight.channelReturns.detail':
    '{channel} orders come back at {rate}, against {brand} for the brand.',
  'analytics.insight.deliverySuccessBelowUsual.title': 'Delivery success is below your usual',
  'analytics.insight.deliverySuccessBelowUsual.detail':
    '{success} of finished orders were delivered, {gap} below your usual of {median}.',
} as const;

/** The keys of this section. */
export type AnalyticsInsightsKey = keyof typeof en;

export { en };
