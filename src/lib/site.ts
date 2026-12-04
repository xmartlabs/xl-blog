export const SITE = {
  title: 'Xmartlabs | Blog',
  description:
    "Explore Xmartlabs' blog for the latest in tech and business insights",
  url: 'https://blog.xmartlabs.com',
};

export const POSTS_PER_PAGE = 12;

/**
 * `value` (a site-relative path or an absolute URL) resolved against the site URL, or
 * `fallback` (resolved the same way) when it can't be parsed, e.g. a legacy thumbnail URL
 * like `https://` or one with a space in the host.
 */
export function absoluteSiteUrl(
  value: string | null | undefined,
  fallback: string
): string {
  try {
    if (value) return new URL(value, SITE.url).href;
  } catch {
    // Fall through to the fallback.
  }
  return new URL(fallback, SITE.url).href;
}
