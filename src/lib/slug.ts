/**
 * URL slugs and post dates for content created in the CMS (pure helpers, no Payload imports).
 */

/**
 * Slug of a new post: lower case ASCII letters and digits separated by single dashes.
 * Unlike lodash's kebabCase (used by the old site and kept for imported posts), it doesn't
 * split camel case: "What's new in iOS 18 and GraphQL" → `whats-new-in-ios-18-and-graphql`
 * (kebabCase would give `what-s-new-in-i-os-18-and-graph-ql`).
 */
export const slugify = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * The site's time zone (Xmartlabs, Montevideo: UTC−3 all year). The day an editor picks or
 * gets by default is read in this zone.
 */
export const SITE_TIME_ZONE = 'America/Montevideo';

/**
 * A post date as noon UTC of its calendar day (`YYYY-MM-DDT12:00:00.000Z`), like the imported
 * posts. Pages format dates in UTC, so noon shows the same day everywhere; without this, the
 * default "now" (or a day picked in the admin, stored at local noon) can land on the next or
 * previous UTC day. The day is taken in `SITE_TIME_ZONE`; values already at noon UTC keep
 * their day. Invalid values are returned unchanged (validation reports them).
 */
export function toNoonUTC(
  value: unknown,
  timeZone: string = SITE_TIME_ZONE
): unknown {
  if (typeof value !== 'string' && !(value instanceof Date)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (
    date.getUTCHours() === 12 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  ) {
    return date.toISOString();
  }
  // en-CA formats as YYYY-MM-DD.
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return `${day}T12:00:00.000Z`;
}
