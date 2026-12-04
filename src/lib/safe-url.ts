/**
 * URL checks for everything the post renderer emits (links, images, videos, iframes,
 * scripts). Shared by `to-html.ts` and the HTML sanitizer (`sanitize-html.ts`).
 *
 * Values are checked the way browsers parse them: leading/trailing C0 controls and spaces
 * are ignored and tabs/newlines are removed anywhere, so `" java\tscript:…"` is still
 * `javascript:`. Character references (`jav&#x61;script:`) are decoded by the HTML parser
 * before these checks run on parsed attributes; Lexical link URLs are plain strings.
 */

/** Schemes allowed in links. Anything else (javascript:, data:, vbscript:, …) is dropped. */
const LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
/** Schemes allowed for images and videos. */
const MEDIA_SCHEMES = new Set(['http', 'https']);

/**
 * Exact link values from the 175 legacy posts that the scheme rule would otherwise drop.
 * - `mailito:` (sic): a typo in /blog/linkedin-for-work-pt-2-finding/, wrapped around the
 *   real `mailto:` link. An unknown scheme does nothing when clicked; kept so the post
 *   renders exactly as before.
 */
const LEGACY_LINK_EXCEPTIONS = new Set(['mailito:getintouch@xmartlabs.com']);

const cleanUrl = (value: string) =>
  value.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '').replace(/[\t\n\r]/g, '');

/** The URL's scheme in lower case (`"https"`), or null for a relative URL. */
export function urlScheme(value: string): string | null {
  const match = cleanUrl(value).match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Links (`<a href>`, `cite`): http(s), mailto, tel, or a relative URL (`/…`, `#…`, `?…`,
 * `foo/bar`: all same-origin http(s)). Empty values are rejected (render the text only).
 */
export function isSafeLinkUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !cleanUrl(value)) return false;
  if (LEGACY_LINK_EXCEPTIONS.has(value)) return true;
  const scheme = urlScheme(value);
  return scheme === null || LINK_SCHEMES.has(scheme);
}

/** Images and videos (`src`, `poster`): http(s) or relative. No `data:` (legacy uses none). */
export function isSafeMediaUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !cleanUrl(value)) return false;
  const scheme = urlScheme(value);
  return scheme === null || MEDIA_SCHEMES.has(scheme);
}

/**
 * A post's legacy thumbnail URL (`thumbnailUrl`): a safe media URL (http(s) or a site path)
 * that parses as a URL against the site, so the post page can use it as its `og:image`.
 */
export function isValidThumbnailUrl(value: unknown): value is string {
  if (!isSafeMediaUrl(value)) return false;
  try {
    new URL(value, 'https://blog.xmartlabs.com');
    return true;
  } catch {
    return false;
  }
}

/**
 * `src` of an embedded iframe or script: a same-origin path under one of `sameOriginPaths`
 * (e.g. `/images/`), or an https (or protocol-relative) URL on one of `origins`
 * (e.g. `https://www.youtube.com`).
 *
 * Same-origin paths are checked after the browser's own resolution (dot segments,
 * `%2e`, backslashes), so `/images/../api/…` doesn't count as `/images/`.
 */
export function isAllowedEmbedUrl(
  value: unknown,
  origins: readonly string[],
  { sameOriginPaths = [] }: { sameOriginPaths?: readonly string[] } = {}
): boolean {
  if (typeof value !== 'string') return false;
  const url = cleanUrl(value);
  if (!url) return false;
  if (url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')) {
    return isSameOriginPathUnder(url, sameOriginPaths);
  }
  if (url.includes('\\')) return false;
  let parsed: URL;
  try {
    parsed = new URL(url.startsWith('//') ? `https:${url}` : url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    origins.includes(parsed.origin)
  );
}

const SAME_ORIGIN_BASE = 'https://same-origin.invalid';

function isSameOriginPathUnder(url: string, prefixes: readonly string[]) {
  let parsed: URL;
  try {
    parsed = new URL(url, SAME_ORIGIN_BASE);
  } catch {
    return false;
  }
  return (
    parsed.origin === SAME_ORIGIN_BASE &&
    prefixes.some((prefix) => parsed.pathname.startsWith(prefix))
  );
}
