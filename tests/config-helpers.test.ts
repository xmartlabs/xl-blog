import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { firstAdminConfigWarning } from '../src/auth/seedFirstAdmin';
import { internalLinkHref } from '../src/components/rich-text/internal-links';
import { lexicalToHTML } from '../src/components/rich-text/to-html';
import { blobPrefix } from '../src/lib/blob-storage';
import { shouldPushSchema } from '../src/lib/db-push';
import { allowedOrigins } from '../src/lib/server-url.mjs';
import { slugify, toNoonUTC } from '../src/lib/slug';

describe('slugify (new posts)', () => {
  it.each([
    ['What’s new in iOS 18', 'whats-new-in-ios-18'],
    ['GraphQL vs REST', 'graphql-vs-rest'],
    ['  Hello,   World!  ', 'hello-world'],
    ['Diseño & Café', 'diseno-cafe'],
    ['iOS', 'ios'],
    ['C++ / Rust', 'c-rust'],
  ])('%j → %s', (title, slug) => {
    expect(slugify(title)).toBe(slug);
  });

  it('leaves every legacy slug as it is', () => {
    const posts = JSON.parse(
      readFileSync(
        new URL('../migration/legacy/posts.json', import.meta.url),
        'utf8'
      )
    ) as { slug: string }[];
    // Unchanged slugs are never re-normalized anyway (Posts hook); this shows the new rule
    // wouldn't change them either.
    expect(posts.filter((p) => slugify(p.slug) !== p.slug)).toEqual([]);
  });
});

describe('toNoonUTC (post dates)', () => {
  it('keeps imported dates', () => {
    expect(toNoonUTC('2019-06-03T12:00:00.000Z')).toBe(
      '2019-06-03T12:00:00.000Z'
    );
  });
  it('uses the Montevideo day for "now" late in the evening', () => {
    // 22:30 in Montevideo on Nov 30 is already Dec 1 in UTC.
    expect(toNoonUTC('2026-12-01T01:30:00.000Z')).toBe(
      '2026-11-30T12:00:00.000Z'
    );
  });
  it('keeps the day picked in the admin (stored at local noon)', () => {
    expect(toNoonUTC('2026-11-30T15:00:00.000Z')).toBe(
      '2026-11-30T12:00:00.000Z'
    );
    // Picked in Madrid (UTC+1): noon local = 11:00Z.
    expect(toNoonUTC('2026-11-30T11:00:00.000Z')).toBe(
      '2026-11-30T12:00:00.000Z'
    );
  });
  it('passes invalid values through', () => {
    expect(toNoonUTC(null)).toBeNull();
    expect(toNoonUTC('not a date')).toBe('not a date');
  });
});

describe('shouldPushSchema', () => {
  it('is opt-in', () => {
    expect(shouldPushSchema({})).toBe(false);
    expect(shouldPushSchema({ PAYLOAD_DB_PUSH: 'true' })).toBe(true);
    expect(shouldPushSchema({ PAYLOAD_DB_PUSH: 'false' })).toBe(false);
  });
  it('never pushes on Vercel, in CI or in production', () => {
    expect(shouldPushSchema({ PAYLOAD_DB_PUSH: 'true', VERCEL: '1' })).toBe(
      false
    );
    expect(shouldPushSchema({ PAYLOAD_DB_PUSH: 'true', CI: 'true' })).toBe(
      false
    );
    expect(
      shouldPushSchema({ PAYLOAD_DB_PUSH: 'true', NODE_ENV: 'production' })
    ).toBe(false);
  });
});

describe('allowedOrigins (CSRF)', () => {
  it('local development', () => {
    expect(
      allowedOrigins({ NEXT_PUBLIC_SERVER_URL: 'http://localhost:3000' })
    ).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
  });
  it('production and preview deployments', () => {
    expect(
      allowedOrigins({
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_SERVER_URL: 'https://blog.xmartlabs.com/',
        VERCEL_PROJECT_PRODUCTION_URL: 'xl-blog.vercel.app',
        VERCEL_URL: 'xl-blog-abc123.vercel.app',
      })
    ).toEqual([
      'https://blog.xmartlabs.com',
      'https://xl-blog.vercel.app',
      'https://xl-blog-abc123.vercel.app',
    ]);
    expect(
      allowedOrigins({
        NODE_ENV: 'production',
        VERCEL_ENV: 'preview',
        VERCEL_BRANCH_URL: 'xl-blog-git-x.vercel.app',
        VERCEL_URL: 'xl-blog-def.vercel.app',
      })
    ).toEqual([
      'https://xl-blog-git-x.vercel.app',
      'https://xl-blog-def.vercel.app',
    ]);
  });
});

describe('blobPrefix', () => {
  it('one folder per environment', () => {
    expect(blobPrefix({ VERCEL_ENV: 'production' })).toBe('production');
    expect(blobPrefix({ VERCEL_ENV: 'preview' })).toBe('preview');
    expect(blobPrefix({})).toBe('local');
  });
});

describe('firstAdminConfigWarning', () => {
  it('warns when the first admin would not be created', () => {
    expect(
      firstAdminConfigWarning(
        { FIRST_ADMIN_EMAIL: 'a@x.com' },
        { passwordLogin: true }
      )
    ).toMatch(/FIRST_ADMIN_PASSWORD/);
    expect(
      firstAdminConfigWarning(
        { FIRST_ADMIN_EMAIL: 'a@x.com', FIRST_ADMIN_PASSWORD: 'p' },
        { passwordLogin: true }
      )
    ).toBeNull();
    expect(
      firstAdminConfigWarning(
        { FIRST_ADMIN_EMAIL: 'a@x.com' },
        { passwordLogin: false }
      )
    ).toBeNull();
    expect(firstAdminConfigWarning({}, { passwordLogin: true })).toBeNull();
  });
});

const linkBody = (fields: Record<string, unknown>, text = 'the link') => ({
  root: {
    type: 'root',
    version: 1,
    children: [
      {
        type: 'paragraph',
        version: 1,
        children: [
          {
            type: 'link',
            version: 3,
            fields,
            children: [{ type: 'text', version: 1, text, format: 0 }],
          },
        ],
      },
    ],
  },
});
const renderLink = (fields: Record<string, unknown>) =>
  lexicalToHTML(linkBody(fields) as never);

describe('links in post bodies', () => {
  it('internal links point to the page of the linked document', () => {
    expect(
      renderLink({
        linkType: 'internal',
        doc: { relationTo: 'posts', value: { id: 1, slug: 'hello-world' } },
      })
    ).toBe('<p><a href="/blog/hello-world/">the link</a></p>');
    expect(
      internalLinkHref({
        relationTo: 'authors',
        value: { id: 2, slug: 'mtnBarreto' },
      })
    ).toBe('/authors/mtn-barreto/');
    expect(
      internalLinkHref({
        relationTo: 'categories',
        value: { id: 3, slug: 'development' },
      })
    ).toBe('/categories/development/');
  });

  it('renders the text only when the internal document is missing or unreadable', () => {
    expect(
      renderLink({
        linkType: 'internal',
        doc: { relationTo: 'posts', value: 5 },
      })
    ).toBe('<p>the link</p>');
    expect(
      renderLink({
        linkType: 'internal',
        doc: { relationTo: 'users', value: { id: 1, slug: 'x' } },
      })
    ).toBe('<p>the link</p>');
  });

  it('with internalPathExists, links only to pages that exist (else the text only)', () => {
    const paths = new Set([
      '/blog/hello-world/',
      '/authors/mtn-barreto/',
      '/categories/development/',
    ]);
    const internalPathExists = (path: string) => paths.has(path);
    const render = (relationTo: string, slug: string) =>
      lexicalToHTML(
        linkBody({
          linkType: 'internal',
          doc: { relationTo, value: { id: 1, slug } },
        }) as never,
        { internalPathExists }
      );
    expect(render('posts', 'hello-world')).toBe(
      '<p><a href="/blog/hello-world/">the link</a></p>'
    );
    expect(render('authors', 'mtnBarreto')).toBe(
      '<p><a href="/authors/mtn-barreto/">the link</a></p>'
    );
    expect(render('categories', 'development')).toBe(
      '<p><a href="/categories/development/">the link</a></p>'
    );
    // No published posts: no author or category page, no post page.
    expect(render('authors', 'new-author')).toBe('<p>the link</p>');
    expect(render('categories', 'empty-category')).toBe('<p>the link</p>');
    expect(render('posts', 'scheduled-post')).toBe('<p>the link</p>');
    expect(
      internalLinkHref(
        { relationTo: 'authors', value: { id: 2, slug: 'new-author' } },
        internalPathExists
      )
    ).toBeNull();
    // Custom links are not checked.
    expect(
      lexicalToHTML(
        linkBody({ linkType: 'custom', url: '/authors/new-author/' }) as never,
        { internalPathExists }
      )
    ).toBe('<p><a href="/authors/new-author/">the link</a></p>');
  });

  it('without internalPathExists, every readable document links (unchanged)', () => {
    expect(
      renderLink({
        linkType: 'internal',
        doc: { relationTo: 'authors', value: { id: 2, slug: 'new-author' } },
      })
    ).toBe('<p><a href="/authors/new-author/">the link</a></p>');
  });

  it('drops unsafe URLs and keeps the text', () => {
    for (const url of [
      'javascript:alert(1)',
      ' JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      '',
    ]) {
      expect(renderLink({ linkType: 'custom', url })).toBe('<p>the link</p>');
    }
    expect(
      renderLink({ linkType: 'custom', url: 'jav&#x61;script:alert(1)' })
    ).not.toMatch(/href="javascript/i);
  });

  it('keeps safe URLs', () => {
    expect(
      renderLink({
        linkType: 'custom',
        url: 'https://xmartlabs.com',
        newTab: true,
      })
    ).toBe(
      '<p><a href="https://xmartlabs.com" target="_blank" rel="noopener noreferrer">the link</a></p>'
    );
    expect(
      renderLink({ linkType: 'custom', url: 'mailto:hi@xmartlabs.com' })
    ).toBe('<p><a href="mailto:hi@xmartlabs.com">the link</a></p>');
  });
});
