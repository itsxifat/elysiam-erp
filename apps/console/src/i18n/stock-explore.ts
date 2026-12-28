import { en } from '@elysium/i18n/locales/sections/stock-explore.en';

import { registerSection } from './catalogue.js';

/**
 * The detailed stock view (D-1076, D-607's pattern): imported for its effect by the stock tabs
 * and the page, so the strings travel in those chunks rather than in the first download.
 */
registerSection({ en });
