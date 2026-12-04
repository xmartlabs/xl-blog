import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  sanitizeHtml,
  sanitizeHtmlReport,
} from '../src/components/rich-text/sanitize-html';
import { lexicalToHTML } from '../src/components/rich-text/to-html';
import {
  isAllowedEmbedUrl,
  isSafeLinkUrl,
  isSafeMediaUrl,
} from '../src/lib/safe-url';
import { normalizeHtml } from '../src/migration/normalize-html';

const bodiesDir = path.resolve(
  import.meta.dirname,
  '../migration/legacy/bodies'
);

const htmlEmbed = (html: string) => ({
  root: {
    type: 'root',
    version: 1,
    children: [
      {
        type: 'block',
        version: 2,
        fields: { id: 'x', blockType: 'htmlEmbed', html },
      },
    ],
  },
});

/** Renders one raw HTML block through the real post renderer. */
const render = (html: string) => lexicalToHTML(htmlEmbed(html) as never);

describe('post body sanitizer: legacy content', () => {
  const files = readdirSync(bodiesDir).filter((f) => f.endsWith('.html'));

  it('covers the 175 legacy bodies', () => {
    expect(files).toHaveLength(175);
  });

  it.each(files)('%s passes unchanged', (file) => {
    const body = readFileSync(path.join(bodiesDir, file), 'utf8');
    const { html, removed } = sanitizeHtmlReport(body);
    expect(removed).toEqual([]);
    expect(normalizeHtml(html)).toBe(normalizeHtml(body));
  });
});

describe('post body sanitizer: attacks', () => {
  it.each([
    // The reviewer's payload.
    [
      '<img src=x onerror="fetch(`/api/users/1`,{method:`PATCH`})">',
      /onerror/i,
    ],
    ['<script>alert(1)</script>', /<script|alert/],
    ['<iframe src="https://evil.com"></iframe>', /iframe|evil/],
    ['<a href="javascript:alert(1)">x</a>', /javascript/i],
    ['<svg onload="alert(1)"><path d="M0 0"/></svg>', /onload|alert/],
    [
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      /iframe|srcdoc|alert/,
    ],
    ['<a href="jav&#x61;script:alert(1)">x</a>', /javascript|href/i],
    ['<a href=" java\tscript:alert(1)">x</a>', /script|href/i],
    ['<a href="JAVASCRIPT:alert(1)">x</a>', /javascript/i],
    ['<a href="data:text/html,<script>alert(1)</script>">x</a>', /data:|href/],
    ['<img src="data:image/svg+xml,<svg onload=alert(1)>">', /data:|src/],
    ['<a href="vbscript:msgbox(1)">x</a>', /vbscript/],
    [
      '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
      /onerror|style|math/,
    ],
    [
      '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
      /javascript|href/,
    ],
    [
      '<svg><animate onbegin=alert(1) attributeName=x /></svg>',
      /onbegin|animate/,
    ],
    [
      '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">x</button></form>',
      /javascript|form|button/,
    ],
    [
      '<object data="javascript:alert(1)"></object><embed src="javascript:alert(1)">',
      /object|embed|javascript/,
    ],
    [
      '<div style="background:url(javascript:alert(1))">x</div>',
      /style|javascript/,
    ],
    ['<div style="width: expression(alert(1))">x</div>', /expression|style/],
    [
      '<div style="background:url(&quot;j\\61vascript:alert(1)&quot;)">x</div>',
      /style/,
    ],
    [
      '<base href="https://evil.com/"><meta http-equiv="refresh" content="0;url=https://evil.com">',
      /base|meta|evil/,
    ],
    ['<script src="https://evil.com/x.js"></script>', /script|evil/],
    [
      '<script src="https://platform.twitter.com/widgets.js">alert(1)</script>',
      /alert/,
    ],
    [
      '<iframe src="https://www.youtube.com.evil.com/embed/x"></iframe>',
      /iframe|evil/,
    ],
    ['<iframe src="https://user@www.youtube.com/embed/x"></iframe>', /iframe/],
    ['<iframe src="//evil.com/x"></iframe>', /iframe|evil/],
    ['<iframe src="/api/payload-jobs/run/"></iframe>', /iframe|payload-jobs/],
    ['<iframe src="/images/../admin"></iframe>', /iframe|admin/],
    [
      '<video src="javascript:alert(1)" poster="javascript:alert(2)"></video>',
      /javascript/,
    ],
    [
      '<p onclick="alert(1)" onmouseover="alert(2)">x</p>',
      /onclick|onmouseover|alert/,
    ],
    ['<!-- --><img src=x onerror=alert(1)>', /onerror/],
    [
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
      /onerror/,
    ],
  ])('%s', (input, forbidden) => {
    const output = render(input);
    expect(output).not.toMatch(forbidden);
    // Re-parsing the output keeps it safe (no mutation on serialization).
    expect(sanitizeHtml(output)).toBe(output);
  });

  it('reports what it removed', () => {
    expect(
      sanitizeHtmlReport('<img src=x onerror="alert(1)">').removed
    ).toEqual(['<img onerror>']);
    expect(
      sanitizeHtmlReport('<script>alert(1)</script><p>ok</p>').removed
    ).toEqual(['<script>']);
    expect(
      sanitizeHtmlReport('<iframe src="https://evil.com"></iframe>').removed
    ).toEqual(['<iframe>', '<iframe src>']);
    expect(sanitizeHtmlReport('<p style="color:red">ok</p>').removed).toEqual(
      []
    );
  });

  it('keeps the legitimate embeds', () => {
    const tweet =
      '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">Hi</p><a href="https://twitter.com/x/status/1">Jan 1</a></blockquote><script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script>';
    expect(normalizeHtml(render(tweet))).toBe(normalizeHtml(tweet));
    const instagram =
      '<blockquote class="instagram-media" data-instgrm-permalink="https://www.instagram.com/p/x/" data-instgrm-version="14"></blockquote><script async src="//www.instagram.com/embed.js"></script>';
    expect(normalizeHtml(render(instagram))).toBe(normalizeHtml(instagram));
    const youtube =
      '<iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/abc" title="YouTube video player" frameborder="0" allow="autoplay; encrypted-media" allowfullscreen></iframe>';
    expect(normalizeHtml(render(youtube))).toBe(normalizeHtml(youtube));
    const local = '<iframe src="/images/demo.mp4" type="video/mp4"></iframe>';
    expect(normalizeHtml(render(local))).toBe(normalizeHtml(local));
  });
});

describe('URL rules', () => {
  it('links: http(s), mailto, tel, relative', () => {
    for (const ok of [
      'https://xmartlabs.com',
      'http://x.com',
      'mailto:a@b.com',
      'tel:+598',
      '/blog/x/',
      '#top',
      '?q=1',
      'images/x.png',
      'mailito:getintouch@xmartlabs.com', // legacy typo, kept as-is
    ]) {
      expect(isSafeLinkUrl(ok), ok).toBe(true);
    }
    for (const bad of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      'file:///etc/passwd',
      'mailito:someone@else.com',
      '',
      '   ',
      null,
    ]) {
      expect(isSafeLinkUrl(bad), String(bad)).toBe(false);
    }
  });

  it('media: http(s) and relative only', () => {
    expect(isSafeMediaUrl('/images/x.png')).toBe(true);
    expect(isSafeMediaUrl('https://x.com/a.png')).toBe(true);
    expect(isSafeMediaUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false);
  });

  it('embeds: allowed origins only', () => {
    const origins = ['https://www.youtube.com'];
    expect(isAllowedEmbedUrl('https://www.youtube.com/embed/x', origins)).toBe(
      true
    );
    expect(isAllowedEmbedUrl('//www.youtube.com/embed/x', origins)).toBe(true);
    expect(isAllowedEmbedUrl('http://www.youtube.com/embed/x', origins)).toBe(
      false
    );
    expect(
      isAllowedEmbedUrl('https://www.youtube.com.evil.com/', origins)
    ).toBe(false);
    expect(isAllowedEmbedUrl('/images/x.mp4', origins)).toBe(false);
    const images = { sameOriginPaths: ['/images/'] };
    expect(isAllowedEmbedUrl('/images/x.mp4', origins, images)).toBe(true);
    expect(isAllowedEmbedUrl('/\\evil.com', origins, images)).toBe(false);
    for (const outside of [
      '/api/payload-jobs/run/',
      '/admin',
      '/images',
      '/images/../api/payload-jobs/run/',
      '/images/%2e%2e/api/payload-jobs/run/',
      '/images/..\\api/payload-jobs/run/',
    ]) {
      expect(isAllowedEmbedUrl(outside, origins, images), outside).toBe(false);
    }
  });
});
