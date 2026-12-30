import type { Element, Nodes, Root, RootContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { sanitize, type Schema } from 'hast-util-sanitize';
import { toHtml } from 'hast-util-to-html';

import { EMBEDS } from '../../lib/csp.mjs';
import {
  isAllowedEmbedUrl,
  isSafeLinkUrl,
  isSafeMediaUrl,
} from '../../lib/safe-url';

/**
 * Allowlist sanitizer for post bodies (the whole rendered body, raw-HTML blocks included).
 *
 * The body is parsed with parse5 (the same HTML parsing algorithm as browsers, via
 * hast-util-from-html), filtered, and serialized again. Because the sanitizer sees exactly
 * the DOM a browser would build, there is no parser differential to exploit, and markup that
 * passes unchanged produces the same DOM as before (what `scripts/compare-bodies.ts` checks:
 * it compares parsed, normalized HTML).
 *
 * The tag/attribute lists were derived from the 175 legacy bodies
 * (`migration/legacy/bodies/*.html`, every tag and attribute they use, reviewed) plus the
 * markup `to-html.ts` emits for new content. `tests/sanitize-html.test.ts` checks that every
 * legacy body passes unchanged.
 *
 * Rules on top of the allowlist:
 * - no event handlers (`on*`) or any attribute not listed; no `<style>`, `<object>`,
 *   `<embed>`, `<form>`, `<math>`, `<template>`… (unknown elements are unwrapped, the
 *   dangerous ones removed with their content);
 * - links (`href`, `cite`): http(s), mailto, tel or relative; images/videos (`src`,
 *   `poster`): http(s) or relative. No `javascript:`, `data:`, … (`src/lib/safe-url.ts`);
 * - `<iframe>`: only with a `src` on the embed origins of the CSP (`EMBEDS.frame` in
 *   `src/lib/csp.mjs`) or a same-origin path under `/images/` (legacy self-hosted videos);
 *   no `srcdoc`; otherwise removed;
 * - `<script>`: only external, with a `src` on `EMBEDS.script` (Twitter/X, Instagram), and
 *   no inline code; otherwise removed;
 * - `style` attributes are kept (legacy posts use them) unless they contain
 *   `expression(`, `javascript:`, `url(` with a non-http(s) URL, `-moz-binding`, …
 */

/**
 * Same-origin paths an iframe may load. Legacy posts only frame videos under /images/; any
 * other path (e.g. /api/…) would make a reader's browser send cookie-bearing requests there.
 */
const SAME_ORIGIN_FRAME_PATHS = ['/images/'];

const GLOBAL_ATTRIBUTES = [
  'className',
  'style',
  'title',
  'dir',
  'lang',
  'align',
  'role',
  'ariaLabel',
  'ariaHidden',
  'ariaDescribedBy',
  'ariaLabelledBy',
  // data-* attributes (code-block languages, tweet/Instagram/Typeform embed options).
  'data*',
];

const HEADING_ATTRIBUTES = ['id'];

const SCHEMA: Schema = {
  tagNames: [
    // Text and structure.
    'p',
    'br',
    'hr',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'blockquote',
    'aside',
    'div',
    'span',
    'section',
    'article',
    'header',
    'footer',
    'figure',
    'figcaption',
    'details',
    'summary',
    'a',
    'b',
    'strong',
    'i',
    'em',
    'u',
    's',
    'del',
    'ins',
    'sub',
    'sup',
    'small',
    'mark',
    'abbr',
    'cite',
    'q',
    'kbd',
    'code',
    'pre',
    // Lists.
    'ul',
    'ol',
    'li',
    'dl',
    'dt',
    'dd',
    // Tables.
    'table',
    'caption',
    'colgroup',
    'col',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
    // Media and embeds (src checked below).
    'img',
    'video',
    'source',
    'iframe',
    'script',
    // Inline SVG icons (legacy Instagram embeds): shapes only, no <a>, <use>, <animate>,
    // <foreignObject> or <style>.
    'svg',
    'g',
    'path',
  ],
  attributes: {
    '*': GLOBAL_ATTRIBUTES,
    a: ['href', 'target', 'rel', 'name', 'imageanchor'],
    h1: HEADING_ATTRIBUTES,
    h2: HEADING_ATTRIBUTES,
    h3: HEADING_ATTRIBUTES,
    h4: HEADING_ATTRIBUTES,
    h5: HEADING_ATTRIBUTES,
    h6: HEADING_ATTRIBUTES,
    blockquote: ['cite'],
    q: ['cite'],
    div: ['markdown'],
    ol: ['start', 'type', 'reversed'],
    li: ['value'],
    table: ['border', 'cellPadding', 'cellSpacing', 'width'],
    col: ['span', 'width'],
    colgroup: ['span', 'width'],
    th: ['colSpan', 'rowSpan', 'scope', 'width', 'height', 'vAlign'],
    td: ['colSpan', 'rowSpan', 'width', 'height', 'vAlign'],
    img: ['src', 'alt', 'width', 'height', 'border', 'loading'],
    video: [
      'src',
      'poster',
      'width',
      'height',
      'controls',
      'allowFullScreen',
      'autoPlay',
      'loop',
      'muted',
      'playsInline',
      'preload',
    ],
    source: ['src', 'type'],
    iframe: [
      'src',
      'width',
      'height',
      'frameBorder',
      'allow',
      'allowFullScreen',
      'referrerPolicy',
      'loading',
      'type',
    ],
    script: ['src', 'async', 'defer', 'charSet'],
    svg: [
      'width',
      'height',
      'viewBox',
      'version',
      'xmlns',
      'xmlnsXLink',
      'fill',
    ],
    g: ['stroke', 'strokeWidth', 'fill', 'fillRule', 'transform'],
    path: ['d', 'stroke', 'strokeWidth', 'fill', 'fillRule', 'transform'],
  },
  // URLs are checked below (src/lib/safe-url.ts), not by scheme prefix only.
  protocols: {},
  // Keep heading ids as they are (anchor links), no `user-content-` prefix.
  clobber: [],
  clobberPrefix: '',
  // No implied ancestors or required attributes: keep the structure exactly as parsed.
  ancestors: {},
  required: {},
  allowComments: false,
  allowDoctypes: false,
  // Removed with their content (everything else not allowed is unwrapped).
  strip: [
    'script',
    'style',
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'applet',
    'template',
    'noscript',
    'noembed',
    'noframes',
    'textarea',
    'title',
    'xmp',
    'plaintext',
    'math',
    'select',
    'option',
    'button',
    'input',
    'link',
    'meta',
    'base',
    'head',
  ],
};

const UNSAFE_STYLE =
  /expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behavior\s*:|@import|url\s*\(\s*['"]?\s*(?!https?:)[a-z][a-z0-9+.-]*:/i;

/** CSS with comments removed and escapes (`\6a`, `\j`) decoded, as the browser reads it. */
const decodeCss = (css: string) =>
  css
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, '')
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\\(.)/g, '$1');

const isWhitespaceText = (node: RootContent) =>
  node.type === 'text' && /^\s*$/.test(node.value);

/** Applies the URL, embed and style rules; returns false when the element must go. */
function enforceRules(element: Element): boolean {
  const props = element.properties;
  if (element.tagName === 'iframe' || element.tagName === 'script') {
    const allowed =
      element.tagName === 'iframe'
        ? isAllowedEmbedUrl(props.src, EMBEDS.frame, {
            sameOriginPaths: SAME_ORIGIN_FRAME_PATHS,
          })
        : isAllowedEmbedUrl(props.src, EMBEDS.script);
    if (!allowed) return false;
    // No inline script / fallback markup (whitespace is kept so the layout is unchanged).
    element.children = element.children.filter(isWhitespaceText);
  }
  for (const key of ['href', 'cite'] as const) {
    if (key in props && !isSafeLinkUrl(props[key])) delete props[key];
  }
  if (element.tagName !== 'iframe' && element.tagName !== 'script') {
    for (const key of ['src', 'poster'] as const) {
      if (key in props && !isSafeMediaUrl(props[key])) delete props[key];
    }
  }
  if (
    typeof props.style === 'string' &&
    UNSAFE_STYLE.test(decodeCss(props.style))
  ) {
    delete props.style;
  }
  return true;
}

function walk(parent: Root | Element) {
  parent.children = parent.children.filter((child) => {
    if (child.type !== 'element') return true;
    if (!enforceRules(child)) return false;
    walk(child);
    return true;
  }) as typeof parent.children;
}

/** `tag` and `tag[attribute]` of every element, to report what the sanitizer removed. */
function signatures(tree: Nodes): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const visit = (node: Nodes) => {
    if (node.type === 'element') {
      add(`<${node.tagName}>`);
      for (const [key, value] of Object.entries(node.properties)) {
        if (value !== undefined && value !== null && value !== false) {
          add(`<${node.tagName} ${key.toLowerCase()}>`);
        }
      }
    }
    if ('children' in node) node.children.forEach(visit);
  };
  visit(tree);
  return counts;
}

export interface SanitizeResult {
  html: string;
  /** What was removed (`<script>`, `<img onerror>`, …); empty when the HTML was safe. */
  removed: string[];
}

/** Sanitizes an HTML fragment and reports what was removed. */
export function sanitizeHtmlReport(html: string): SanitizeResult {
  const tree = fromHtml(html, { fragment: true });
  const before = signatures(tree);
  const clean = sanitize(tree, SCHEMA) as Root;
  walk(clean);
  const after = signatures(clean);
  const removed = [...before]
    .filter(([key, count]) => (after.get(key) ?? 0) < count)
    .map(([key]) => key);
  return { html: toHtml(clean), removed };
}

/** Sanitizes an HTML fragment (the rendered post body). */
export const sanitizeHtml = (html: string) => sanitizeHtmlReport(html).html;
