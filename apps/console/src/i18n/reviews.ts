import { en } from '@elysium/i18n/locales/sections/reviews.en';

import { registerSection } from './catalogue.js';

/**
 * Courier outcome reviews (M58, D-607's pattern): the review screen, the Reviews tab and the
 * order page's banner and history. Imported for its effect by those screens, so the strings
 * travel in their lazy chunks rather than in the first download. Registering twice is harmless.
 */
registerSection({ en });
