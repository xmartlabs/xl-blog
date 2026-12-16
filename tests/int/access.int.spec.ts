/**
 * Access control against the real Payload config and a real (test) database.
 *
 * Data is set up with the Local API's default `overrideAccess: true`; every assertion runs the
 * operation as a specific caller with `overrideAccess: false` and an explicit `user` (null for
 * an anonymous visitor), which is what the REST API and the admin panel do.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import config from '@payload-config';
import { schedulePublishHandler } from '@payloadcms/ui/utilities/schedulePublishHandler';
import { createLocalReq, getPayload, type Payload } from 'payload';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { blobPrefix } from '@/lib/blob-storage';
import { PUBLISH_DENIED } from '@/lib/publishing';
import { UPLOAD_TOO_LARGE } from '@/lib/upload-limits';
import type { Author, Category, Media, Post, User } from '@/payload-types';

const ctx = { disableRevalidate: true };
const run = Date.now().toString(36);

let payload: Payload;
let category: Category;
let author: Author;
let otherAuthor: Author;
/** The author linked to `editor` (Users → Author): the posts an editor can edit. */
let editorAuthor: Author;
let admin: User;
let editor: User;
let otherEditor: User;
let published: Post;
let draft: Post;
/** Media uploads of these tests go to a temporary folder, not the project's ./media. */
let uploadDir: string | undefined;

/** The user as Payload's auth strategies hand it to access functions. */
const as = (user: User | null) => ({
  overrideAccess: false as const,
  user: user ? { ...user, collection: 'users' as const } : null,
  // A copy: some operations write to the context (restoreVersion sets isRestoringVersion).
  context: { ...ctx },
});
const anonymous = () => as(null);

const lexical = (text: string) => ({
  root: {
    type: 'root',
    format: '' as const,
    indent: 0,
    version: 1,
    direction: 'ltr' as const,
    children: [
      {
        type: 'paragraph',
        format: '' as const,
        indent: 0,
        version: 1,
        direction: 'ltr' as const,
        textFormat: 0,
        children: [
          {
            type: 'text',
            text,
            format: 0,
            style: '',
            mode: 'normal',
            detail: 0,
            version: 1,
          },
        ],
      },
    ],
  },
});

const postData = (slug: string, author: number) => ({
  title: `Integration test post ${slug}`,
  slug,
  category: category.id,
  author,
  tags: ['testing'],
  publishedDate: new Date().toISOString(),
  content: lexical('Hello'),
});

const createUser = async (
  email: string,
  roles: User['roles'],
  linkedAuthor?: number
) =>
  (await payload.create({
    collection: 'users',
    data: {
      email,
      roles,
      password: `pw-${run}-${email}`,
      ...(linkedAuthor ? { author: linkedAuthor } : {}),
    },
    context: ctx,
  })) as User;

beforeAll(async () => {
  payload = await getPayload({ config });
  category = await payload.create({
    collection: 'categories',
    data: { name: 'Testing', slug: `testing-${run}`, order: 1 },
    context: ctx,
  });
  author = await payload.create({
    collection: 'authors',
    data: { name: 'Jane Tester', slug: `jane-${run}` },
    context: ctx,
  });
  otherAuthor = await payload.create({
    collection: 'authors',
    data: { name: 'John Tester', slug: `john-${run}` },
    context: ctx,
  });
  editorAuthor = await payload.create({
    collection: 'authors',
    data: { name: 'Ed Author', slug: `ed-${run}` },
    context: ctx,
  });
  admin = await createUser(`admin-${run}@xmartlabs.com`, ['admin']);
  editor = await createUser(
    `editor-${run}@xmartlabs.com`,
    ['editor'],
    editorAuthor.id
  );
  otherEditor = await createUser(`other-${run}@xmartlabs.com`, ['editor']);
  published = await payload.create({
    collection: 'posts',
    data: { ...postData(`published-${run}`, author.id), _status: 'published' },
    context: ctx,
  });
  draft = await payload.create({
    collection: 'posts',
    data: { ...postData(`draft-${run}`, author.id), _status: 'draft' },
    draft: true,
    context: ctx,
  });
});

afterAll(async () => {
  await payload?.destroy();
  if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
});

describe('anonymous visitors', () => {
  it('see published posts but not drafts', async () => {
    const { docs } = await payload.find({
      collection: 'posts',
      where: { slug: { in: [published.slug, draft.slug] } },
      ...anonymous(),
    });
    expect(docs.map((d) => d.slug)).toEqual([published.slug]);
  });

  it('cannot open a draft by id, even asking for the draft version', async () => {
    await expect(
      payload.findByID({ collection: 'posts', id: draft.id, ...anonymous() })
    ).rejects.toThrow();
    await expect(
      payload.findByID({
        collection: 'posts',
        id: draft.id,
        draft: true,
        ...anonymous(),
      })
    ).rejects.toThrow();
  });

  it('cannot read post versions', async () => {
    await expect(
      payload.findVersions({ collection: 'posts', ...anonymous() })
    ).rejects.toThrow(/not allowed/i);
  });

  it('cannot read users', async () => {
    await expect(
      payload.find({ collection: 'users', ...anonymous() })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.findByID({ collection: 'users', id: admin.id, ...anonymous() })
    ).rejects.toThrow(/not allowed/i);
  });

  it('can read categories and authors, but not create posts or authors', async () => {
    const { totalDocs } = await payload.count({
      collection: 'categories',
      ...anonymous(),
    });
    expect(totalDocs).toBeGreaterThan(0);
    await expect(
      payload.create({
        collection: 'posts',
        data: postData(`anon-${run}`, author.id),
        ...anonymous(),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.create({
        collection: 'authors',
        data: { name: 'Anon', slug: `anon-${run}` },
        ...anonymous(),
      })
    ).rejects.toThrow(/not allowed/i);
  });
});

describe('editors', () => {
  it('cannot create posts or authors, or duplicate posts', async () => {
    await expect(
      payload.create({
        collection: 'posts',
        data: postData(`editor-create-${run}`, editorAuthor.id),
        draft: true,
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.duplicate({
        collection: 'posts',
        id: draft.id,
        data: { slug: `editor-dup-${run}` },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.create({
        collection: 'authors',
        data: { name: 'Editor Author', slug: `editor-author-${run}` },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    const { totalDocs } = await payload.count({
      collection: 'posts',
      where: {
        slug: { in: [`editor-create-${run}`, `editor-dup-${run}`] },
      },
    });
    expect(totalDocs).toBe(0);
  });

  it('autosave and save drafts of a post assigned to them, and see drafts', async () => {
    // An admin creates the post with the author linked to the editor.
    const created = await payload.create({
      collection: 'posts',
      data: postData(`editor-${run}`, editorAuthor.id),
      draft: true,
      ...as(admin),
    });
    expect(created._status).toBe('draft');
    const autosaved = await payload.update({
      collection: 'posts',
      id: created.id,
      data: { subtitle: 'Autosaved' },
      draft: true,
      autosave: true,
      ...as(editor),
    });
    expect(autosaved).toMatchObject({
      subtitle: 'Autosaved',
      _status: 'draft',
    });
    const saved = await payload.update({
      collection: 'posts',
      id: created.id,
      data: { subtitle: 'Saved' },
      draft: true,
      ...as(editor),
    });
    expect(saved).toMatchObject({ subtitle: 'Saved', _status: 'draft' });

    const seen = await payload.findByID({
      collection: 'posts',
      id: draft.id,
      draft: true,
      ...as(editor),
    });
    expect(seen.slug).toBe(draft.slug);
  });

  it('cannot delete posts or authors, or manage categories', async () => {
    await expect(
      payload.delete({ collection: 'posts', id: published.id, ...as(editor) })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.delete({ collection: 'authors', id: author.id, ...as(editor) })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.create({
        collection: 'categories',
        data: { name: 'Nope', slug: `nope-${run}`, order: 9 },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.update({
        collection: 'categories',
        id: category.id,
        data: { name: 'Renamed' },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
  });

  it('can edit their own name', async () => {
    const updated = await payload.update({
      collection: 'users',
      id: editor.id,
      data: { name: 'Ed Itor' },
      ...as(editor),
    });
    expect(updated.name).toBe('Ed Itor');
  });

  it('cannot promote themselves (roles are ignored)', async () => {
    const updated = await payload.update({
      collection: 'users',
      id: editor.id,
      data: { roles: ['admin'] },
      ...as(editor),
    });
    expect(updated.roles).toEqual(['editor']);
    const stored = await payload.findByID({
      collection: 'users',
      id: editor.id,
    });
    expect(stored.roles).toEqual(['editor']);
  });

  it('cannot change their author link (the link is ignored)', async () => {
    await payload.update({
      collection: 'users',
      id: editor.id,
      data: { author: otherAuthor.id },
      ...as(editor),
    });
    const stored = await payload.findByID({
      collection: 'users',
      id: editor.id,
      depth: 0,
    });
    expect(stored.author).toBe(editorAuthor.id);
  });

  it('cannot change their email or set a password', async () => {
    await expect(
      payload.update({
        collection: 'users',
        id: editor.id,
        data: { email: `takeover-${run}@xmartlabs.com` },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.update({
        collection: 'users',
        id: editor.id,
        data: { password: 'a-new-password' },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    const stored = await payload.findByID({
      collection: 'users',
      id: editor.id,
    });
    expect(stored.email).toBe(editor.email);
  });

  it('cannot change other users', async () => {
    await expect(
      payload.update({
        collection: 'users',
        id: otherEditor.id,
        data: { name: 'Hijacked' },
        ...as(editor),
      })
    ).rejects.toThrow();
    const stored = await payload.findByID({
      collection: 'users',
      id: otherEditor.id,
    });
    expect(stored.name ?? null).toBeNull();
  });

  it('cannot create or delete users', async () => {
    await expect(
      payload.create({
        collection: 'users',
        data: {
          email: `new-${run}@xmartlabs.com`,
          password: 'whatever-123',
          roles: ['editor'],
        },
        ...as(editor),
      })
    ).rejects.toThrow(/not allowed/i);
    await expect(
      payload.delete({ collection: 'users', id: otherEditor.id, ...as(editor) })
    ).rejects.toThrow(/not allowed/i);
  });

  it('see other users (for document locks) without their secrets', async () => {
    // Gives the other user a session (and a hash/salt to leak).
    await payload.login({
      collection: 'users',
      data: {
        email: otherEditor.email,
        password: `pw-${run}-${otherEditor.email}`,
      },
    });
    const own = await payload.findByID({
      collection: 'users',
      id: otherEditor.id,
      ...as(otherEditor),
    });
    expect(own.sessions?.length).toBeGreaterThan(0);

    const other = (await payload.findByID({
      collection: 'users',
      id: otherEditor.id,
      ...as(editor),
    })) as unknown as Record<string, unknown>;
    expect(other.email).toBe(otherEditor.email);
    for (const secret of [
      'hash',
      'salt',
      'password',
      'resetPasswordToken',
      'loginAttempts',
      'lockUntil',
    ]) {
      expect(other[secret]).toBeUndefined();
    }
    expect(other.sessions ?? []).toEqual([]);
  });
});

describe('admins', () => {
  it('can promote and demote users and link authors', async () => {
    const promoted = await payload.update({
      collection: 'users',
      id: otherEditor.id,
      data: { roles: ['admin', 'editor'], author: otherAuthor.id },
      depth: 0,
      ...as(admin),
    });
    expect(promoted.roles).toEqual(['admin', 'editor']);
    expect(promoted.author).toBe(otherAuthor.id);

    const demoted = await payload.update({
      collection: 'users',
      id: otherEditor.id,
      data: { roles: ['editor'] },
      ...as(admin),
    });
    expect(demoted.roles).toEqual(['editor']);
  });

  it('can create and delete users, and delete posts', async () => {
    const user = await payload.create({
      collection: 'users',
      data: {
        email: `temp-${run}@xmartlabs.com`,
        password: 'temp-password-1',
        roles: ['editor'],
      },
      ...as(admin),
    });
    await payload.delete({ collection: 'users', id: user.id, ...as(admin) });

    const post = await payload.create({
      collection: 'posts',
      data: postData(`admin-${run}`, author.id),
      draft: true,
      ...as(admin),
    });
    await payload.delete({ collection: 'posts', id: post.id, ...as(admin) });
  });
});

describe('password login', () => {
  it('locks an account after 5 wrong passwords', async () => {
    const email = `lock-${run}@xmartlabs.com`;
    const password = 'right-password-1';
    await payload.create({
      collection: 'users',
      data: { email, password, roles: ['editor'] },
      context: ctx,
    });
    for (let i = 0; i < 5; i++) {
      await expect(
        payload.login({
          collection: 'users',
          data: { email, password: 'wrong-password' },
        })
      ).rejects.toThrow();
    }
    await expect(
      payload.login({ collection: 'users', data: { email, password } })
    ).rejects.toThrow(/locked/i);
  });

  it('only admins can unlock a locked account', async () => {
    const email = `locked-admin-${run}@xmartlabs.com`;
    const password = 'right-password-2';
    await payload.create({
      collection: 'users',
      data: { email, password, roles: ['admin'] },
      context: ctx,
    });
    for (let i = 0; i < 5; i++) {
      await expect(
        payload.login({
          collection: 'users',
          data: { email, password: 'wrong-password' },
        })
      ).rejects.toThrow();
    }
    // payload.unlock takes the caller through `req` (its options have no `user`).
    const unlockAs = (user: User | null) =>
      payload.unlock({
        collection: 'users',
        // Payload's type asks for a password too; unlock only uses the email.
        data: { email } as { email: string; password: string },
        overrideAccess: false,
        req: { user: user ? { ...user, collection: 'users' } : null },
        context: ctx,
      });
    await expect(unlockAs(editor)).rejects.toThrow();
    await expect(unlockAs(null)).rejects.toThrow();
    await expect(
      payload.login({ collection: 'users', data: { email, password } })
    ).rejects.toThrow(/locked/i);
    await expect(unlockAs(admin)).resolves.toBe(true);
    await expect(
      payload.login({ collection: 'users', data: { email, password } })
    ).resolves.toMatchObject({ user: { email } });
  });
});

/** The id of a relationship that may be populated. */
const idOf = (value: unknown) =>
  value && typeof value === 'object' ? (value as { id: unknown }).id : value;

/** The rejection of `operation` (fails the test if it succeeds). */
const rejection = async (operation: Promise<unknown>) => {
  const error = await operation.then(
    () => null,
    (e: unknown) => e as { status?: number; message?: string }
  );
  expect(error, 'expected the operation to be refused').not.toBeNull();
  return error!;
};

/**
 * A draft post created by an admin (only admins create posts), by default assigned to the
 * editor's linked author; `null` creates it like the import (Local API, no user).
 */
const createPost = (
  label: string,
  extra: Record<string, unknown> = {},
  authorId = editorAuthor.id,
  user: User | null = admin
) =>
  payload.create({
    collection: 'posts',
    data: { ...postData(`${label}-${run}`, authorId), ...extra },
    draft: true,
    ...(user ? as(user) : { context: { ...ctx } }),
  });

const publishAs = (user: User, id: number) =>
  payload.update({
    collection: 'posts',
    id,
    data: { _status: 'published' },
    ...as(user),
  });

describe('publishing: only admins', () => {
  it('editors cannot create a post, published or not', async () => {
    const error = await rejection(
      payload.create({
        collection: 'posts',
        data: {
          ...postData(`pub-create-${run}`, editorAuthor.id),
          _status: 'published',
        },
        ...as(editor),
      })
    );
    expect(error.status).toBe(403);
    // `onlyAdminsPublish` (beforeOperation) answers before the create access does.
    expect(error.message).toBe(PUBLISH_DENIED);
    const plain = await rejection(
      payload.create({
        collection: 'posts',
        data: postData(`plain-create-${run}`, editorAuthor.id),
        ...as(editor),
      })
    );
    expect(plain.status).toBe(403);
    const { totalDocs } = await payload.count({
      collection: 'posts',
      where: {
        slug: { in: [`pub-create-${run}`, `plain-create-${run}`] },
      },
    });
    expect(totalDocs).toBe(0);
  });

  it('editors cannot publish a draft assigned to them (with or without `draft`)', async () => {
    const post = await createPost('pub-own');
    for (const draftArg of [false, true]) {
      const error = await rejection(
        payload.update({
          collection: 'posts',
          id: post.id,
          data: { _status: 'published' },
          draft: draftArg,
          ...as(editor),
        })
      );
      expect(error.status).toBe(403);
      expect(error.message).toBe(PUBLISH_DENIED);
    }
    const stored = await payload.findByID({
      collection: 'posts',
      id: post.id,
      depth: 0,
    });
    expect(stored._status).toBe('draft');
  });

  it('editors cannot publish in bulk', async () => {
    const post = await createPost('pub-bulk');
    await rejection(
      payload.update({
        collection: 'posts',
        where: { id: { equals: post.id } },
        data: { _status: 'published' },
        ...as(editor),
      })
    );
    // Not even a non-draft bulk save (it writes main documents).
    await rejection(
      payload.update({
        collection: 'posts',
        where: { id: { equals: post.id } },
        data: { subtitle: 'Bulk' },
        ...as(editor),
      })
    );
    // Bulk draft saves are fine.
    const { docs, errors } = await payload.update({
      collection: 'posts',
      where: { id: { equals: post.id } },
      data: { subtitle: 'Bulk draft' },
      draft: true,
      ...as(editor),
    });
    expect(errors).toEqual([]);
    expect(docs[0]).toMatchObject({ subtitle: 'Bulk draft', _status: 'draft' });
  });

  it('editors cannot unpublish or change the live version directly', async () => {
    const post = await createPost('unpub');
    await publishAs(admin, post.id);
    for (const data of [
      { _status: 'draft' as const },
      { subtitle: 'Live edit' },
    ]) {
      const error = await rejection(
        payload.update({
          collection: 'posts',
          id: post.id,
          data,
          ...as(editor),
        })
      );
      expect(error.message).toBe(PUBLISH_DENIED);
    }
    const live = await payload.findByID({
      collection: 'posts',
      id: post.id,
      depth: 0,
    });
    expect(live._status).toBe('published');
    expect(live.subtitle ?? null).toBeNull();
  });

  it('editors save drafts of a published post assigned to them; the published version stays', async () => {
    const post = await createPost('draft-over-pub');
    const live = await publishAs(admin, post.id);
    const saved = await payload.update({
      collection: 'posts',
      id: post.id,
      data: { title: `Draft over published ${run}` },
      draft: true,
      autosave: true,
      ...as(editor),
    });
    expect(saved).toMatchObject({
      title: `Draft over published ${run}`,
      _status: 'draft',
    });
    // The public (published) version is unchanged.
    const visitor = await payload.findByID({
      collection: 'posts',
      id: post.id,
      ...anonymous(),
    });
    expect(visitor).toMatchObject({ title: live.title, _status: 'published' });
    const latest = await payload.findByID({
      collection: 'posts',
      id: post.id,
      draft: true,
      ...as(editor),
    });
    expect(latest.title).toBe(`Draft over published ${run}`);
  });

  it('editors cannot restore a version onto a published post', async () => {
    const post = await createPost('restore');
    await publishAs(admin, post.id);
    await payload.update({
      collection: 'posts',
      id: post.id,
      data: { subtitle: 'Draft change' },
      draft: true,
      ...as(editor),
    });
    const { docs: versions } = await payload.findVersions({
      collection: 'posts',
      where: { parent: { equals: post.id } },
      sort: '-updatedAt',
      depth: 0,
    });
    // Restoring (the Local API has no `draft` option, so onto the main document): a draft
    // version would unpublish the post, a published one would publish its content.
    for (const status of ['draft', 'published']) {
      const version = versions.find((v) => v.version._status === status)!;
      const error = await rejection(
        payload.restoreVersion({
          collection: 'posts',
          id: version.id,
          ...as(editor),
        })
      );
      expect(error.message).toBe(PUBLISH_DENIED);
    }
    const live = await payload.findByID({
      collection: 'posts',
      id: post.id,
      depth: 0,
    });
    expect(live).toMatchObject({ _status: 'published' });
    expect(live.subtitle ?? null).toBeNull();

    // A post that was never published: restoring is just another draft save.
    const unpublished = await createPost('restore-draft');
    await payload.update({
      collection: 'posts',
      id: unpublished.id,
      data: { subtitle: 'Second' },
      draft: true,
      ...as(editor),
    });
    const { docs: drafts } = await payload.findVersions({
      collection: 'posts',
      where: { parent: { equals: unpublished.id } },
      sort: 'updatedAt',
      depth: 0,
    });
    const restored = await payload.restoreVersion({
      collection: 'posts',
      id: drafts[0].id,
      depth: 0,
      ...as(editor),
    });
    expect(restored._status).toBe('draft');
    // The fields only admins write are kept, not dropped.
    expect(restored.author).toBe(editorAuthor.id);
    expect(restored.createdBy).toBe(admin.id);
  });

  /** Payload's admin server function behind Publish → Schedule Publish. */
  const schedule = async (user: User, id: number) => {
    const req = await createLocalReq(
      { user: { ...user, collection: 'users' } as never, context: { ...ctx } },
      payload
    );
    return schedulePublishHandler({
      type: 'publish',
      date: new Date(Date.now() + 3_600_000),
      doc: { relationTo: 'posts', value: id },
      req,
    } as never);
  };
  const scheduledJobs = async (id: number) =>
    (
      await payload.find({
        collection: 'payload-jobs',
        where: { taskSlug: { equals: 'schedulePublish' } },
        pagination: false,
        depth: 0,
      })
    ).docs.filter(
      (job) =>
        String((job.input as { doc?: { value?: unknown } })?.doc?.value) ===
        String(id)
    );

  it('editors cannot schedule a publish; admins can', async () => {
    const post = await createPost('schedule');
    await expect(schedule(editor, post.id)).rejects.toThrow();
    expect(await scheduledJobs(post.id)).toHaveLength(0);

    const result = await schedule(admin, post.id);
    expect(result).not.toHaveProperty('error');
    const docs = await scheduledJobs(post.id);
    expect(docs).toHaveLength(1);
    await payload.delete({ collection: 'payload-jobs', id: docs[0].id });
  });

  it('a publish job queued by an editor (before this rule) fails and publishes nothing', async () => {
    const post = await createPost('old-job');
    const job = await payload.jobs.queue({
      task: 'schedulePublish',
      input: {
        type: 'publish',
        // Payload stores the id as a string (see its schedulePublish task).
        doc: { relationTo: 'posts', value: String(post.id) as never },
        user: { relationTo: 'users', value: editor.id },
      },
    });
    await payload.jobs.runByID({ id: job.id });
    const stored = await payload.findByID({
      collection: 'posts',
      id: post.id,
      depth: 0,
    });
    expect(stored._status).toBe('draft');
    await payload.delete({ collection: 'payload-jobs', id: job.id });
  });

  it('admins publish, unpublish and edit any post', async () => {
    const post = await createPost('admin-pub', {}, otherAuthor.id);
    expect((await publishAs(admin, post.id))._status).toBe('published');
    const edited = await payload.update({
      collection: 'posts',
      id: post.id,
      data: { subtitle: 'Admin edit' },
      ...as(admin),
    });
    expect(edited).toMatchObject({
      subtitle: 'Admin edit',
      _status: 'published',
    });
    const unpublished = await payload.update({
      collection: 'posts',
      id: post.id,
      data: { _status: 'draft' },
      ...as(admin),
    });
    expect(unpublished._status).toBe('draft');
  });

  it('the content import (Local API, no user) still publishes', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: {
        ...postData(`import-${run}`, author.id),
        _status: 'published',
        createdBy: editor.id,
      },
      context: { ...ctx, legacyImport: true },
    });
    expect(post._status).toBe('published');
    expect(post.createdBy ?? null).toBeNull();
  });
});

describe('assignment: editors edit the posts of their linked author', () => {
  let unlinkedEditor: User;

  beforeAll(async () => {
    unlinkedEditor = await createUser(`unlinked-${run}@xmartlabs.com`, [
      'editor',
    ]);
  });

  it('createdBy comes from the signed-in user, whatever the request says', async () => {
    const byAdmin = await createPost('owner-spoof-admin', {
      createdBy: otherEditor.id,
    });
    expect(idOf(byAdmin.createdBy)).toBe(admin.id);
    // Local API without a user (import, scripts): none.
    const byScript = await createPost('owner-script', {}, author.id, null);
    expect(byScript.createdBy ?? null).toBeNull();
  });

  it('editors update the posts whose author is linked to them', async () => {
    // e.g. an imported post (no createdBy) by the editor's author.
    const imported = await createPost(
      'linked-import',
      {},
      editorAuthor.id,
      null
    );
    const saved = await payload.update({
      collection: 'posts',
      id: imported.id,
      data: { subtitle: 'By my author' },
      draft: true,
      ...as(editor),
    });
    expect(saved.subtitle).toBe('By my author');
  });

  it('editors cannot change a post’s author or createdBy; admins can', async () => {
    const post = await createPost('assign-change');
    const attempt = await payload.update({
      collection: 'posts',
      id: post.id,
      data: {
        author: otherAuthor.id,
        createdBy: editor.id,
        subtitle: 'Still assigned',
      },
      draft: true,
      depth: 0,
      ...as(editor),
    });
    expect(attempt.subtitle).toBe('Still assigned');
    expect(attempt.author).toBe(editorAuthor.id);
    expect(idOf(attempt.createdBy)).toBe(admin.id);

    // Saved to the main document (the post is still a draft). Access is checked on the
    // latest version, falling back to the main document (Payload).
    const reassigned = await payload.update({
      collection: 'posts',
      id: post.id,
      data: { author: otherAuthor.id },
      depth: 0,
      ...as(admin),
    });
    expect(reassigned.author).toBe(otherAuthor.id);
    // No longer the editor's post.
    await rejection(
      payload.update({
        collection: 'posts',
        id: post.id,
        data: { subtitle: 'Mine?' },
        draft: true,
        ...as(editor),
      })
    );
  });

  it('createdBy gives editors no access to a post', async () => {
    // Created by an admin for someone else's author, then handed to the editor as createdBy.
    const post = await createPost('created-by-only', {}, otherAuthor.id);
    const handed = await payload.update({
      collection: 'posts',
      id: post.id,
      data: { createdBy: editor.id },
      ...as(admin),
    });
    expect(idOf(handed.createdBy)).toBe(editor.id);
    await rejection(
      payload.update({
        collection: 'posts',
        id: post.id,
        data: { subtitle: 'Mine?' },
        draft: true,
        ...as(editor),
      })
    );
  });

  it('editors cannot update other authors’ posts or imported posts', async () => {
    const others = await createPost('owner-others', {}, otherAuthor.id);
    for (const id of [others.id, draft.id, published.id]) {
      await rejection(
        payload.update({
          collection: 'posts',
          id,
          data: { subtitle: 'Hijacked' },
          draft: true,
          ...as(editor),
        })
      );
    }
    const stored = await payload.findByID({
      collection: 'posts',
      id: others.id,
      draft: true,
      depth: 0,
    });
    expect(stored.subtitle ?? null).toBeNull();
  });

  it('editors without a linked author can update no post', async () => {
    const createdFor = await createPost('unlinked', {
      createdBy: unlinkedEditor.id,
    });
    await payload.update({
      collection: 'posts',
      id: createdFor.id,
      data: { createdBy: unlinkedEditor.id },
      ...as(admin),
    });
    for (const id of [createdFor.id, draft.id]) {
      await rejection(
        payload.update({
          collection: 'posts',
          id,
          data: { subtitle: 'Nope' },
          draft: true,
          ...as(unlinkedEditor),
        })
      );
    }
    // Not in bulk either.
    await rejection(
      payload.update({
        collection: 'posts',
        where: { id: { equals: createdFor.id } },
        data: { subtitle: 'Bulk nope' },
        draft: true,
        ...as(unlinkedEditor),
      })
    );
  });

  it('authors: only admins create and update them; editors not even their own', async () => {
    for (const id of [editorAuthor.id, otherAuthor.id, author.id]) {
      await rejection(
        payload.update({
          collection: 'authors',
          id,
          data: { name: 'Hijacked' },
          ...as(editor),
        })
      );
    }
    const own = await payload.findByID({
      collection: 'authors',
      id: editorAuthor.id,
      ...as(editor),
    });
    expect(own.name).toBe('Ed Author');

    const created = await payload.create({
      collection: 'authors',
      data: {
        name: 'Admin Author',
        slug: `admin-author-${run}`,
        createdBy: otherEditor.id,
      },
      ...as(admin),
    });
    expect(idOf(created.createdBy)).toBe(admin.id);
    const renamed = await payload.update({
      collection: 'authors',
      id: created.id,
      data: { name: 'Admin Author (renamed)', createdBy: editor.id },
      ...as(admin),
    });
    expect(renamed.name).toBe('Admin Author (renamed)');
    expect(idOf(renamed.createdBy)).toBe(editor.id);
    // createdBy grants editors nothing on authors.
    await rejection(
      payload.update({
        collection: 'authors',
        id: created.id,
        data: { name: 'Mine?' },
        ...as(editor),
      })
    );
  });

  it('createdBy is not shown to anonymous visitors', async () => {
    const post = await createPost('owner-hidden');
    await publishAs(admin, post.id);
    const visitor = await payload.findByID({
      collection: 'posts',
      id: post.id,
      ...anonymous(),
    });
    expect(visitor).not.toHaveProperty('createdBy');
  });
});

describe('media', () => {
  let png: Buffer;
  const upload = (
    user: User,
    name: string,
    data: Record<string, unknown> = {}
  ) =>
    payload.create({
      collection: 'media',
      data: { alt: `Test image ${name}`, ...data },
      file: { data: png, mimetype: 'image/png', name, size: png.length },
      ...as(user),
    });

  beforeAll(async () => {
    uploadDir = mkdtempSync(path.join(tmpdir(), 'xlblog-int-media-'));
    payload.collections.media.config.upload.staticDir = uploadDir;
    png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: '#336699' },
    })
      .png()
      .toBuffer();
  });

  it('editors update the files they uploaded, not others’', async () => {
    const own = await upload(editor, `own-${run}.png`, { createdBy: admin.id });
    expect(idOf(own.createdBy)).toBe(editor.id);
    const edited = await payload.update({
      collection: 'media',
      id: own.id,
      data: { alt: 'Edited alt' },
      ...as(editor),
    });
    expect(edited.alt).toBe('Edited alt');
    await rejection(
      payload.update({
        collection: 'media',
        id: own.id,
        data: { alt: 'Hijacked' },
        ...as(otherEditor),
      })
    );
    const byAdmin = await payload.update({
      collection: 'media',
      id: own.id,
      data: { alt: 'Admin alt', createdBy: otherEditor.id },
      ...as(admin),
    });
    expect(byAdmin.alt).toBe('Admin alt');
    expect(idOf(byAdmin.createdBy)).toBe(otherEditor.id);
    await expect(
      payload.delete({ collection: 'media', id: own.id, ...as(editor) })
    ).rejects.toThrow(/not allowed/i);
  });

  it('prefix and _objectKey cannot be written through the API, not even by admins', async () => {
    for (const user of [editor, admin]) {
      const media = (await upload(user, `dest-${user.id}-${run}.png`, {
        prefix: 'production',
        _objectKey: 'stolen',
      })) as Media & { _objectKey?: string | null };
      expect(media.prefix).toBe(blobPrefix());
      expect(media._objectKey ?? null).toBeNull();

      const updated = (await payload.update({
        collection: 'media',
        id: media.id,
        data: { prefix: 'production', _objectKey: 'stolen', alt: 'Moved?' },
        ...as(user),
      })) as Media & { _objectKey?: string | null };
      expect(updated.alt).toBe('Moved?');
      expect(updated.prefix).toBe(blobPrefix());
      expect(updated._objectKey ?? null).toBeNull();
    }
  });

  it('refuses files over 50 MB', async () => {
    const error = await rejection(
      payload.create({
        collection: 'media',
        data: { alt: 'Too big' },
        file: {
          data: png,
          mimetype: 'image/png',
          name: `big-${run}.png`,
          size: 50 * 1024 * 1024 + 1,
        },
        ...as(editor),
      })
    );
    expect(error.status).toBe(413);
    expect(error.message).toBe(UPLOAD_TOO_LARGE);
  });

  it('only deletes files stored in this environment’s folder', async () => {
    // Rows as they are stored (bypassing the API): a production file, and one whose
    // _objectKey points outside this environment's folder although `prefix` is empty.
    const row = (data: Record<string, unknown>) =>
      payload.db.create({
        collection: 'media',
        data: {
          alt: 'Stored row',
          filename: `row-${Math.random().toString(36).slice(2)}.png`,
          mimeType: 'image/png',
          ...data,
        },
      });
    const production = await row({ prefix: 'production' });
    const sneaky = await row({ prefix: '', _objectKey: '../production' });
    const sizes = await row({
      prefix: blobPrefix(),
      sizes: { card: { filename: 'x-800x450.png' } },
    });
    for (const { id } of [production, sneaky]) {
      const error = await rejection(
        payload.delete({ collection: 'media', id, ...as(admin) })
      );
      expect(error.status).toBe(403);
    }
    const own = await row({ prefix: blobPrefix() });
    await payload.delete({ collection: 'media', id: own.id, ...as(admin) });
    await payload.delete({ collection: 'media', id: sizes.id, ...as(admin) });
  });
});
