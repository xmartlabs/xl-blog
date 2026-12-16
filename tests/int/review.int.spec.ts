/**
 * Security and content rules added after the PR #371 review: Google token strategy, password
 * resets, anonymous admin creation, raw HTML validation, slugs and dates, delete guards,
 * internal links, list filters and the re-runnable content import.
 *
 * Same conventions as access.int.spec.ts: data set up with the Local API, assertions as a
 * specific caller (`overrideAccess: false` + `user`).
 */
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import config from '@payload-config';
import { sql } from '@payloadcms/db-postgres';
import { SignJWT } from 'jose';
import { getPayload, type Config, type Endpoint, type Payload } from 'payload';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { googleAuthPlugin } from '@/auth/google';
import { Users } from '@/collections/Users';
import { lexicalToHTML } from '@/components/rich-text/to-html';
import { LISTED, findPostBySlug } from '@/lib/post-queries';
import { authorImage } from '@/lib/post-utils';
import { importLegacyContent } from '@/migration/import-content';
import { normalizeHtml } from '@/migration/normalize-html';
import type { Author, Category, Post, User } from '@/payload-types';

const ctx = { disableRevalidate: true };
const run = `r${Date.now().toString(36)}`;
const root = path.resolve(import.meta.dirname, '../..');

let payload: Payload;
let category: Category;
let author: Author;
let admin: User;
let editor: User;

const as = (user: User | null) => ({
  overrideAccess: false as const,
  user: user ? { ...user, collection: 'users' as const } : null,
  context: ctx,
});

const text = (value: string) => ({
  type: 'text',
  text: value,
  format: 0,
  style: '',
  mode: 'normal',
  detail: 0,
  version: 1,
});
const paragraph = (children: unknown[]) => ({
  type: 'paragraph',
  format: '',
  indent: 0,
  version: 1,
  direction: 'ltr',
  textFormat: 0,
  children,
});
const lexical = (children: unknown[]) =>
  ({
    root: {
      type: 'root',
      format: '',
      indent: 0,
      version: 1,
      direction: 'ltr',
      children,
    },
  }) as unknown as NonNullable<Post['content']>;
const rawHtml = (html: string) =>
  lexical([
    {
      type: 'block',
      version: 2,
      format: '',
      fields: { id: `b${run}`, blockName: '', blockType: 'htmlEmbed', html },
    },
  ]);

const postData = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  // Empty: derived from the title (Posts slug hook).
  slug: '',
  category: category.id,
  author: author.id,
  tags: ['testing'],
  publishedDate: '2026-11-30T12:00:00.000Z',
  content: lexical([paragraph([text('Hello')])]),
  ...extra,
});

const createUser = async (
  email: string,
  roles: User['roles'],
  password?: string,
  linkedAuthor?: number
) =>
  (await payload.create({
    collection: 'users',
    data: {
      email,
      roles,
      password: password ?? `pw-${run}-${email}`,
      ...(linkedAuthor ? { author: linkedAuthor } : {}),
    },
    context: ctx,
  })) as User;

beforeAll(async () => {
  payload = await getPayload({ config });
  category = await payload.create({
    collection: 'categories',
    data: { name: 'Review', slug: `review-${run}`, order: 2 },
    context: ctx,
  });
  author = await payload.create({
    collection: 'authors',
    data: { name: 'Review Author', slug: `review-author-${run}` },
    context: ctx,
  });
  admin = await createUser(`review-admin-${run}@xmartlabs.com`, ['admin']);
  // Linked to `author`: editors edit the posts of their linked author (admins create them).
  editor = await createUser(
    `review-editor-${run}@xmartlabs.com`,
    ['editor'],
    undefined,
    author.id
  );
});

afterAll(async () => {
  await payload?.destroy();
});

describe('Google login tokens (payload-oauth2 strategy replaced)', () => {
  const strategy = async () => {
    const cfg = (await googleAuthPlugin({
      clientId: 'id',
      clientSecret: 'secret',
      allowedDomain: 'xmartlabs.com',
      serverURL: 'http://localhost:3000',
    })({ collections: [Users] } as Config)) as Config;
    const users = cfg.collections!.find((c) => c.slug === 'users')!;
    return typeof users.auth === 'object'
      ? users.auth.strategies![0]
      : undefined;
  };

  /** The real Payload, as configured with DISABLE_PASSWORD_LOGIN=true (no sessions). */
  const withoutSessions = () => {
    const users = payload.collections.users;
    const collections = {
      ...payload.collections,
      users: {
        ...users,
        config: {
          ...users.config,
          auth: {
            ...users.config.auth,
            disableLocalStrategy: { enableFields: true },
          },
        },
      },
    };
    return new Proxy(payload, {
      get: (target, prop, receiver) =>
        prop === 'collections'
          ? collections
          : Reflect.get(target, prop, receiver),
    });
  };

  const authenticate = async (token: string, p: Payload) =>
    (await strategy())!.authenticate({
      headers: new Headers({ Authorization: `JWT ${token}` }),
      payload: p,
    } as never);

  const countUsers = async (email: string) =>
    (
      await payload.count({
        collection: 'users',
        where: { email: { equals: email } },
      })
    ).totalDocs;

  it('with sessions (password login on): a deleted user is locked out', async () => {
    const email = `gone-sessions-${run}@xmartlabs.com`;
    const password = `pw-${run}-sessions`;
    const user = await createUser(email, ['admin'], password);
    const { token } = await payload.login({
      collection: 'users',
      data: { email, password },
    });
    expect((await authenticate(token!, payload)).user?.id).toBe(user.id);
    await payload.delete({ collection: 'users', id: user.id, context: ctx });
    expect((await authenticate(token!, payload)).user).toBeNull();
    expect(await countUsers(email)).toBe(0);
  });

  it('without sessions (DISABLE_PASSWORD_LOGIN): a deleted user is not re-created', async () => {
    const email = `gone-nosessions-${run}@xmartlabs.com`;
    const user = await createUser(email, ['admin']);
    const token = await new SignJWT({
      id: user.id,
      collection: 'users',
      email,
      roles: ['admin'],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(payload.secret));
    const p = withoutSessions();
    expect((await authenticate(token, p)).user?.id).toBe(user.id);
    await payload.delete({ collection: 'users', id: user.id, context: ctx });
    expect((await authenticate(token, p)).user).toBeNull();
    expect(await countUsers(email)).toBe(0);
  });

  it('without sessions: a token whose email no longer matches is refused', async () => {
    const email = `renamed-${run}@xmartlabs.com`;
    const user = await createUser(email, ['editor']);
    const token = await new SignJWT({ id: user.id, collection: 'users', email })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(payload.secret));
    await payload.update({
      collection: 'users',
      id: user.id,
      data: { email: `renamed-2-${run}@xmartlabs.com` },
      context: ctx,
    });
    expect((await authenticate(token, withoutSessions())).user).toBeNull();
  });

  it('without sessions: a token issued with a session (before the switch) is refused', async () => {
    const email = `pre-switch-${run}@xmartlabs.com`;
    const password = `pw-${run}-pre-switch`;
    const user = await createUser(email, ['admin'], password);
    // Password login with sessions on: the token carries a session id (`sid`).
    const { token } = await payload.login({
      collection: 'users',
      data: { email, password },
    });
    expect((await authenticate(token!, payload)).user?.id).toBe(user.id);
    // After DISABLE_PASSWORD_LOGIN=true, logging out can't revoke it: it must stop working.
    expect((await authenticate(token!, withoutSessions())).user).toBeNull();
  });
});

describe('password resets', () => {
  it('editors: forgot-password sends nothing and their reset tokens are refused', async () => {
    const send = vi.spyOn(payload.email, 'sendEmail');
    send.mockClear();
    const token = await payload.forgotPassword({
      collection: 'users',
      data: { email: editor.email },
    });
    expect(send).not.toHaveBeenCalled();
    // The Local API returns the token; a REST caller never sees it. Even so it's refused.
    await expect(
      payload.resetPassword({
        collection: 'users',
        data: { token: String(token), password: 'new-password-123' },
        overrideAccess: false,
      })
    ).rejects.toThrow();
    // Unknown emails behave like editors' (no error, nothing sent).
    await expect(
      payload.forgotPassword({
        collection: 'users',
        data: { email: `nobody-${run}@xmartlabs.com` },
      })
    ).resolves.toBeNull();
    expect(send).not.toHaveBeenCalled();
    send.mockRestore();
  });

  it('admins (break-glass account): reset still works', async () => {
    const send = vi.spyOn(payload.email, 'sendEmail');
    send.mockClear();
    const token = await payload.forgotPassword({
      collection: 'users',
      data: { email: admin.email },
    });
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
    await payload.resetPassword({
      collection: 'users',
      data: { token: String(token), password: 'new-admin-password-1' },
      overrideAccess: false,
    });
    const { user } = await payload.login({
      collection: 'users',
      data: { email: admin.email, password: 'new-admin-password-1' },
    });
    expect(user?.id).toBe(admin.id);
  });
});

describe('creating admins without being signed in', () => {
  it('an anonymous request through the API can only create editors', async () => {
    const user = await payload.create({
      collection: 'users',
      data: {
        email: `anon-${run}@xmartlabs.com`,
        password: `pw-${run}`,
        roles: ['admin', 'editor'],
      },
      req: { payloadAPI: 'REST' },
      context: ctx,
    });
    expect(user.roles).toEqual(['editor']);
  });

  it('the first-admin seed can (context flag)', async () => {
    const user = await payload.create({
      collection: 'users',
      data: {
        email: `seed-${run}@xmartlabs.com`,
        password: `pw-${run}`,
        roles: ['admin'],
      },
      req: { payloadAPI: 'REST' },
      context: { ...ctx, seedFirstAdmin: true },
    });
    expect(user.roles).toEqual(['admin']);
  });

  it('first-register is replaced by an endpoint that always refuses', async () => {
    const endpoints = (payload.collections.users.config.endpoints ||
      []) as Endpoint[];
    const endpoint = endpoints.find(
      (e) => e.path === '/first-register' && e.method === 'post'
    )!;
    const response = await endpoint.handler({} as never);
    expect(response.status).toBe(403);
  });
});

describe('raw HTML blocks', () => {
  it('publishing disallowed HTML fails with the list of what would be removed', async () => {
    const error = await payload
      .create({
        collection: 'posts',
        data: {
          ...postData(`Raw HTML attack ${run}`),
          content: rawHtml('<p>Hi</p><img src=x onerror="alert(1)">') as never,
          _status: 'published',
        },
        // Only admins publish (src/lib/publishing.ts).
        ...as(admin),
      })
      .then(
        () => null,
        (e: { data?: { errors?: { message: string }[] } }) => e
      );
    const messages = (error?.data?.errors ?? [])
      .map((e) => e.message)
      .join(' ');
    expect(messages).toMatch(/aren’t allowed.*<img onerror>/);
  });

  it('a draft with it saves, but renders sanitized', async () => {
    // Only admins create posts; the editor writes the block in a draft.
    const created = await payload.create({
      collection: 'posts',
      data: postData(`Raw HTML draft ${run}`),
      draft: true,
      ...as(admin),
    });
    const post = await payload.update({
      collection: 'posts',
      id: created.id,
      data: {
        content: rawHtml('<p>Hi</p><img src=x onerror="alert(1)">') as never,
      },
      draft: true,
      ...as(editor),
    });
    const html = lexicalToHTML(post.content as never);
    expect(html).toContain('<img src="x">');
    expect(html).not.toMatch(/onerror/i);
  });

  it('allowed HTML (a tweet embed) publishes', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: {
        ...postData(`Raw HTML tweet ${run}`),
        content: rawHtml(
          '<blockquote class="twitter-tweet"><p>Hi</p></blockquote><script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script>'
        ) as never,
        _status: 'published',
      },
      ...as(admin),
    });
    expect(lexicalToHTML(post.content as never)).toContain(
      'src="https://platform.twitter.com/widgets.js"'
    );
  });
});

describe('slugs and dates of new posts', () => {
  // Admins create posts; editors save drafts; publishing and unpublishing (`draft: false`)
  // are done by an admin.
  const save = (id: number, data: Record<string, unknown>, draft = true) =>
    payload.update({
      collection: 'posts',
      id,
      data,
      draft,
      ...as(draft ? editor : admin),
    });

  it('follows the title until the first publication, no camel-case split', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: postData(`My ${run}`),
      draft: true,
      ...as(admin),
    });
    expect(post.slug).toBe(`my-${run}`);
    // Autosave sends the stored slug back with the new title.
    const renamed = await save(post.id, {
      title: `My ${run} iOS and GraphQL post`,
      slug: post.slug,
    });
    expect(renamed.slug).toBe(`my-${run}-ios-and-graphql-post`);
    const published = await save(
      post.id,
      { slug: renamed.slug, _status: 'published' },
      false
    );
    expect(published.slug).toBe(renamed.slug);
    // After the first publication the slug stays, also in later drafts.
    const edited = await save(post.id, {
      title: `My ${run} renamed after publishing`,
      slug: published.slug,
    });
    expect(edited.slug).toBe(renamed.slug);
    // A save that doesn't send the slug keeps it.
    const unpublished = await save(post.id, { _status: 'draft' }, false);
    expect(unpublished.slug).toBe(renamed.slug);
  });

  it('keeps a slug the editor typed', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: postData(`Typed slug ${run}`),
      draft: true,
      ...as(admin),
    });
    const custom = await save(post.id, { slug: `My Custom ${run}` });
    expect(custom.slug).toBe(`my-custom-${run}`);
    const retitled = await save(post.id, {
      title: `Another title ${run}`,
      slug: custom.slug,
    });
    expect(retitled.slug).toBe(`my-custom-${run}`);
  });

  it('stores the post date at noon UTC of its (Montevideo) day', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: postData(`Late evening ${run}`, {
        publishedDate: '2026-12-01T01:30:00.000Z',
      }),
      draft: true,
      ...as(admin),
    });
    expect(post.publishedDate).toBe('2026-11-30T12:00:00.000Z');
  });
});

describe('deleting authors and categories used by posts', () => {
  it('is refused while a post uses them', async () => {
    const usedAuthor = await payload.create({
      collection: 'authors',
      data: { name: 'Used', slug: `used-${run}` },
      context: ctx,
    });
    const usedCategory = await payload.create({
      collection: 'categories',
      data: { name: 'Used', slug: `used-cat-${run}`, order: 3 },
      context: ctx,
    });
    await payload.create({
      collection: 'posts',
      data: postData(`Uses them ${run}`, {
        author: usedAuthor.id,
        category: usedCategory.id,
      }),
      draft: true,
      context: ctx,
    });
    await expect(
      payload.delete({ collection: 'authors', id: usedAuthor.id, ...as(admin) })
    ).rejects.toThrow(/can’t be deleted: 1 post uses it/);
    await expect(
      payload.delete({
        collection: 'categories',
        id: usedCategory.id,
        ...as(admin),
      })
    ).rejects.toThrow(/can’t be deleted/);
  });

  it('works for unused ones', async () => {
    const unused = await payload.create({
      collection: 'authors',
      data: { name: 'Unused', slug: `unused-${run}` },
      context: ctx,
    });
    await payload.delete({
      collection: 'authors',
      id: unused.id,
      ...as(admin),
    });
  });

  it('lists skip a post that lost its author anyway', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: { ...postData(`Orphan ${run}`), _status: 'published' },
      context: ctx,
    });
    await payload.db.drizzle.execute(
      sql`UPDATE "posts" SET "author_id" = NULL WHERE "id" = ${post.id}`
    );
    const { docs } = await payload.find({
      collection: 'posts',
      where: { and: [LISTED, { id: { equals: post.id } }] },
      ...as(null),
    });
    expect(docs).toEqual([]);
  });
});

describe('internal links', () => {
  const linkTo = (id: number) =>
    lexical([
      paragraph([
        text('See '),
        {
          type: 'link',
          version: 3,
          format: '',
          indent: 0,
          direction: 'ltr',
          fields: {
            linkType: 'internal',
            newTab: false,
            doc: { relationTo: 'posts', value: id },
          },
          children: [text('the other post')],
        },
      ]),
    ]);

  it('render as the linked post’s URL (published) or plain text (not readable)', async () => {
    const target = await payload.create({
      collection: 'posts',
      data: { ...postData(`Link target ${run}`), _status: 'published' },
      context: ctx,
    });
    const hidden = await payload.create({
      collection: 'posts',
      data: postData(`Hidden target ${run}`),
      draft: true,
      context: ctx,
    });
    const linking = await payload.create({
      collection: 'posts',
      data: {
        ...postData(`Linking ${run}`),
        content: linkTo(target.id) as never,
        _status: 'published',
      },
      context: ctx,
    });
    const toHidden = await payload.create({
      collection: 'posts',
      data: {
        ...postData(`Linking hidden ${run}`),
        content: linkTo(hidden.id) as never,
        _status: 'published',
      },
      context: ctx,
    });
    // The post page's query (getPostBySlug), as a visitor.
    const read = async (post: Post) =>
      (await findPostBySlug(payload, post.slug))!;
    const page = await read(linking);
    expect(lexicalToHTML(page.content as never)).toBe(
      `<p>See <a href="/blog/${target.slug}/">the other post</a></p>`
    );
    expect(lexicalToHTML((await read(toHidden)).content as never)).toBe(
      '<p>See the other post</p>'
    );
    // The linked post is loaded with its slug only, not its content.
    const link = (
      page.content as unknown as {
        root: { children: { children: { fields?: { doc?: unknown } }[] }[] };
      }
    ).root.children[0].children[1].fields?.doc;
    expect(link).toEqual({
      relationTo: 'posts',
      value: { id: target.id, slug: target.slug },
    });
  });

  it('the post page gets the author’s uploaded photo (depth 2 for that relation only)', async () => {
    // Uploads go to a temporary folder, not the project's ./media.
    const upload = payload.collections.media.config.upload;
    const staticDir = upload.staticDir;
    const dir = mkdtempSync(path.join(tmpdir(), 'xlblog-int-photo-'));
    upload.staticDir = dir;
    try {
      const png = await sharp({
        create: { width: 2, height: 2, channels: 3, background: '#000' },
      })
        .png()
        .toBuffer();
      const photo = await payload.create({
        collection: 'media',
        data: { alt: 'Photo' },
        file: {
          data: png,
          mimetype: 'image/png',
          name: `photo-${run}.png`,
          size: png.length,
        },
        context: ctx,
      });
      const withPhoto = await payload.create({
        collection: 'authors',
        data: {
          name: 'With Photo',
          slug: `with-photo-${run}`,
          image: photo.id,
        },
        context: ctx,
      });
      const post = await payload.create({
        collection: 'posts',
        data: {
          ...postData(`Author photo ${run}`),
          author: withPhoto.id,
          _status: 'published',
        },
        context: ctx,
      });
      const page = (await findPostBySlug(payload, post.slug))!;
      const author = page.author as Author;
      expect(author.image).toMatchObject({ id: photo.id, url: photo.url });
      expect(authorImage(author)).toBe(photo.url);
    } finally {
      upload.staticDir = staticDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('content import, run again', () => {
  const slugs = ['swiftui-flutter', 'a-look-back-at-2020'];
  const find = async (slug: string) =>
    (
      await payload.find({
        collection: 'posts',
        where: { slug: { equals: slug } },
        draft: true,
        depth: 2,
      })
    ).docs[0];

  it('creates, then leaves CMS edits and unpublished posts alone', async () => {
    const first = await importLegacyContent(payload, { root, only: slugs });
    expect(first.created.sort()).toEqual([...slugs].sort());
    for (const slug of slugs) {
      const body = readFileSync(
        path.join(root, 'migration/legacy/bodies', `${slug}.html`),
        'utf8'
      );
      expect(
        normalizeHtml(lexicalToHTML((await find(slug)).content as never))
      ).toBe(normalizeHtml(body));
    }

    // Unchanged posts are updated again (idempotent).
    const second = await importLegacyContent(payload, { root, only: slugs });
    expect(second.updated.sort()).toEqual([...slugs].sort());
    expect(second.skipped).toEqual([]);

    // An editor changes one (a draft is enough) and unpublishes the other.
    const edited = await find('swiftui-flutter');
    await payload.update({
      collection: 'posts',
      id: edited.id,
      data: { title: 'Edited in the CMS' },
      draft: true,
      context: ctx,
    });
    const unpublished = await find('a-look-back-at-2020');
    await payload.update({
      collection: 'posts',
      id: unpublished.id,
      data: { _status: 'draft' },
      context: ctx,
    });

    const third = await importLegacyContent(payload, { root, only: slugs });
    expect(third.updated).toEqual([]);
    expect(
      Object.fromEntries(third.skipped.map((s) => [s.slug, s.reason]))
    ).toEqual({
      'swiftui-flutter': expect.stringMatching(/edited/),
      'a-look-back-at-2020': expect.stringMatching(/unpublished/),
    });
    expect((await find('swiftui-flutter')).title).toBe('Edited in the CMS');

    // --force overwrites the edit, but still never re-publishes.
    const forced = await importLegacyContent(payload, {
      root,
      only: slugs,
      force: true,
    });
    expect(forced.updated).toEqual(['swiftui-flutter']);
    expect((await find('swiftui-flutter')).title).not.toBe('Edited in the CMS');
    const stillDraft = await payload.findByID({
      collection: 'posts',
      id: unpublished.id,
      depth: 0,
    });
    expect(stillDraft._status).toBe('draft');
  });
});

describe('author slugs (author pages are /authors/<kebab-case slug>/)', () => {
  /** The field error messages of a failed save (Payload's ValidationError). */
  const fieldErrors = async (operation: Promise<unknown>) => {
    const error = await operation.then(
      () => null,
      (err: unknown) => err as { data?: { errors?: { message: string }[] } }
    );
    expect(error).not.toBeNull();
    return (error?.data?.errors ?? []).map((e) => e.message).join('\n');
  };

  it('refuses a slug whose page segment another author already has', async () => {
    const first = await payload.create({
      collection: 'authors',
      data: { name: 'Jane Doe', slug: `jane-doe-${run}` },
      ...as(admin),
    });
    for (const slug of [
      `JaneDoe-${run}`,
      `jane_doe_${run}`,
      `Jane Doe ${run}`,
    ]) {
      expect(
        await fieldErrors(
          payload.create({
            collection: 'authors',
            data: { name: 'Jane Doe 2', slug },
            ...as(admin),
          })
        )
      ).toMatch(/already uses the page/);
    }
    // Its own slug doesn't clash with itself.
    const updated = await payload.update({
      collection: 'authors',
      id: first.id,
      data: { name: 'Jane Doe (edited)', slug: `jane-doe-${run}` },
      ...as(admin),
    });
    expect(updated.slug).toBe(`jane-doe-${run}`);
    // Renaming another author onto the same page is refused too.
    const other = await payload.create({
      collection: 'authors',
      data: { name: 'John Doe', slug: `john-doe-${run}` },
      ...as(admin),
    });
    expect(
      await fieldErrors(
        payload.update({
          collection: 'authors',
          id: other.id,
          data: { slug: `janeDoe-${run}` },
          ...as(admin),
        })
      )
    ).toMatch(/already uses the page/);
  });

  it('refuses a slug with no letters or digits', async () => {
    expect(
      await fieldErrors(
        payload.create({
          collection: 'authors',
          data: { name: 'Nobody', slug: '--_' },
          ...as(admin),
        })
      )
    ).toMatch(/at least one letter or digit/);
  });

  it('keeps legacy camel-case slugs as they are', async () => {
    const legacy = await payload.create({
      collection: 'authors',
      data: { name: 'Legacy Camel', slug: `legacyCamel${run}` },
      context: { ...ctx, legacyImport: true },
    });
    // Only admins edit authors.
    const saved = await payload.update({
      collection: 'authors',
      id: legacy.id,
      data: { name: 'Legacy Camel (edited)' },
      ...as(admin),
    });
    expect(saved.slug).toBe(`legacyCamel${run}`);
    // The imported mtnBarreto (content import above) saves unchanged as well.
    const { docs } = await payload.find({
      collection: 'authors',
      where: { slug: { equals: 'mtnBarreto' } },
    });
    expect(docs).toHaveLength(1);
    const barreto = await payload.update({
      collection: 'authors',
      id: docs[0].id,
      data: { name: docs[0].name, slug: 'mtnBarreto' },
      ...as(admin),
    });
    expect(barreto.slug).toBe('mtnBarreto');
  });
});
