import { en } from '@elysium/i18n/locales/sections/takebacks.en';

import { registerSection } from './catalogue.js';

/**
 * Returns after delivery and buyer credit (M59, D-607's pattern): imported for its effect by the
 * order page's returns card, the customer-return page, the buyer's credit and accounts' buyer
 * refunds, so the strings travel in those chunks rather than in the first download.
 */
registerSection({ en });
