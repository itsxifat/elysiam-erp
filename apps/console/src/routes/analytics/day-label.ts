/*
 * The dashboard's alone, so not in `format.ts`: the overview, the first screen, imports that,
 * and this would ride along in the first download (check:bundle).
 */

/** A Dhaka calendar date as the day it fell on: "2026-11-16" → "Mon 16 Nov 2026". */
export function dayLabel(date: string): string {
  // From parts, so one ICU's comma after the weekday and another's absence agree.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).formatToParts(new Date(`${date}T12:00:00+06:00`));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? '';
  return `${part('weekday')} ${part('day')} ${part('month')} ${part('year')}`;
}
