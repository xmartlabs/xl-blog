import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isValidThumbnailUrl } from '../src/lib/safe-url';
import { absoluteSiteUrl } from '../src/lib/site';

const DEFAULT_IMAGE = 'https://blog.xmartlabs.com/images/og-thumbnail.png';

describe('absoluteSiteUrl (Seo og:image / og:url)', () => {
  it('resolves site paths and keeps absolute URLs', () => {
    expect(absoluteSiteUrl('/images/foo.png', '/images/og-thumbnail.png')).toBe(
      'https://blog.xmartlabs.com/images/foo.png'
    );
    expect(
      absoluteSiteUrl(
        'https://cdn.example.com/a.png',
        '/images/og-thumbnail.png'
      )
    ).toBe('https://cdn.example.com/a.png');
  });

  it.each([null, undefined, ''])('uses the fallback for %j', (value) => {
    expect(absoluteSiteUrl(value, '/images/og-thumbnail.png')).toBe(
      DEFAULT_IMAGE
    );
  });

  it.each(['https://', 'https://exa mple.com/a.png', 'http://[::1'])(
    'falls back instead of throwing for the malformed URL %j',
    (value) => {
      expect(absoluteSiteUrl(value, '/images/og-thumbnail.png')).toBe(
        DEFAULT_IMAGE
      );
    }
  );
});

describe('isValidThumbnailUrl (Posts.thumbnailUrl validation)', () => {
  it.each([
    '/images/foo.png',
    'images/foo.png',
    'https://cdn.example.com/a.png',
    'http://example.com/a.png',
  ])('accepts %j', (value) => {
    expect(isValidThumbnailUrl(value)).toBe(true);
  });

  it.each([
    'https://',
    'https://exa mple.com/a.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    ' ',
    42,
  ])('rejects %j', (value) => {
    expect(isValidThumbnailUrl(value)).toBe(false);
  });

  it('accepts every legacy thumbnail, so old posts stay editable', () => {
    const posts = JSON.parse(
      readFileSync(
        path.join(__dirname, '../migration/legacy/posts.json'),
        'utf8'
      )
    ) as { slug: string; thumbnail?: string | null }[];
    const thumbnails = posts
      .map((post) => post.thumbnail)
      .filter((value): value is string => Boolean(value));
    expect(thumbnails.length).toBeGreaterThan(0);
    expect(thumbnails.filter((value) => !isValidThumbnailUrl(value))).toEqual(
      []
    );
  });
});

describe('Posts.thumbnailUrl validate', async () => {
  const { Posts } = await import('../src/collections/Posts');
  const field = Posts.fields.find(
    (f) => 'name' in f && f.name === 'thumbnailUrl'
  ) as { validate: (value: unknown, options: unknown) => true | string };
  const validate = (value: unknown, context: Record<string, unknown> = {}) =>
    field.validate(value, { req: { context } });

  it('allows an empty value and valid URLs', () => {
    expect(validate(undefined)).toBe(true);
    expect(validate(null)).toBe(true);
    expect(validate('')).toBe(true);
    expect(validate('/images/foo.png')).toBe(true);
  });

  it('rejects URLs that would break the post page', () => {
    expect(validate('https://')).toMatch(/image path/);
    expect(validate('https://exa mple.com/a.png')).toMatch(/image path/);
    expect(validate('javascript:alert(1)')).toMatch(/image path/);
  });

  it('skips the check for the legacy import', () => {
    expect(validate('https://', { legacyImport: true })).toBe(true);
  });
});
