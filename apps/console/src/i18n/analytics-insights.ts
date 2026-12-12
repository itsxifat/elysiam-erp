import { en } from '@elysium/i18n/locales/sections/analytics-insights.en';

import { registerSection } from './catalogue.js';

/**
 * The Analytics dashboard's insights (D-607's pattern), registered by the dashboard's own lazy
 * chunk so the strings stay out of the first download. Registering twice is harmless.
 */
registerSection({ en });
