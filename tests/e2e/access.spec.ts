import { type Page, expect, test } from '@playwright/test';

import { apiAs, findBySlug, json } from './lib/api';
import { ADMIN_STATE, E2E_CRON_SECRET, EDITOR_STATE, SEED } from './lib/env';

type User = { id: number; email: string; roles: string[] };

test('an editor cannot promote themselves', async () => {
  const editor = await apiAs('editor');
  try {
    const { user } = await json<{ user: User }>(
      await editor.get('/api/users/me/')
    );
    expect(user.roles).toEqual(['editor']);

    // Field access ignores `roles` for editors (the rest of the update goes through).
    const response = await editor.patch(`/api/users/${user.id}/`, {
      data: { roles: ['admin'], name: 'E2E editor (renamed)' },
    });
    expect([200, 403]).toContain(response.status());

    const { user: after } = await json<{ user: User }>(
      await editor.get('/api/users/me/')
    );
    expect(after.roles).toEqual(['editor']);

    // Still an editor where it matters: admin-only operations are refused.
    const categories = await editor.post('/api/categories/', {
      data: { name: 'Nope', slug: 'e2e-nope' },
    });
    expect(categories.status()).toBe(403);
    const users = await editor.post('/api/users/', {
      data: {
        email: 'e2e-other@example.test',
        password: 'irrelevant-test-value',
        roles: ['admin'],
      },
    });
    expect(users.status()).toBe(403);
  } finally {
    await editor.dispose();
  }
});

test('an editor cannot create posts or authors, or edit their author', async () => {
  const editor = await apiAs('editor');
  try {
    const { user } = await json<{ user: User & { author?: unknown } }>(
      await editor.get('/api/users/me/?depth=0')
    );
    const author = await findBySlug(editor, 'authors', SEED.editorAuthor.slug);
    expect(user.author).toBe(author.id);
    const category = await findBySlug(
      editor,
      'categories',
      SEED.categories[0].slug
    );

    const post = await editor.post('/api/posts/?draft=true', {
      data: {
        title: 'E2E editor-created post',
        slug: 'e2e-editor-created',
        category: category.id,
        author: author.id,
        tags: ['e2e'],
      },
    });
    expect(post.status()).toBe(403);
    const newAuthor = await editor.post('/api/authors/', {
      data: { name: 'E2E Nope', slug: 'e2e-nope-author' },
    });
    expect(newAuthor.status()).toBe(403);
    const ownAuthor = await editor.patch(`/api/authors/${author.id}/`, {
      data: { name: 'Renamed by the editor' },
    });
    expect(ownAuthor.status()).toBe(403);
  } finally {
    await editor.dispose();
  }
});

test('the dashboard offers New post to admins and Your posts to editors', async ({
  browser,
}) => {
  const open = async (storageState: string) => {
    const context = await browser.newContext({ storageState });
    const page = await context.newPage();
    await page.goto('/admin/');
    await expect(page.locator('.xl-welcome')).toBeVisible({ timeout: 30_000 });
    return { context, page };
  };

  // The welcome panel's button, and Payload's own "Create new" on the Posts card.
  const newPost = (page: Page) =>
    page.getByRole('link', { name: 'New post', exact: true });
  const createNew = (page: Page) =>
    page.getByRole('link', { name: 'Create new Posts' });

  const asAdmin = await open(ADMIN_STATE);
  await expect(newPost(asAdmin.page)).toBeVisible();
  await expect(createNew(asAdmin.page)).toBeVisible();
  await asAdmin.context.close();

  const asEditor = await open(EDITOR_STATE);
  await expect(newPost(asEditor.page)).toHaveCount(0);
  await expect(createNew(asEditor.page)).toHaveCount(0);
  await asEditor.page.getByRole('link', { name: 'Your posts' }).click();
  // Filtered to the posts of the editor's linked author (the ones they can edit).
  await expect(asEditor.page).toHaveURL(
    /\/admin\/collections\/posts\/\?where%5Bauthor%5D%5Bequals%5D=\d+/
  );
  await expect(asEditor.page.locator('.collection-list')).toBeVisible({
    timeout: 30_000,
  });
  await asEditor.context.close();
});

test('/next/revalidate/ needs the cron secret or an admin', async () => {
  const anonymous = await apiAs('anonymous');
  const editor = await apiAs('editor');
  const admin = await apiAs('admin');
  try {
    expect((await anonymous.post('/next/revalidate/')).status()).toBe(401);
    expect(
      (
        await anonymous.post('/next/revalidate/', {
          headers: { Authorization: 'Bearer wrong-secret' },
        })
      ).status()
    ).toBe(401);
    expect((await editor.post('/next/revalidate/')).status()).toBe(401);

    const withSecret = await anonymous.post('/next/revalidate/', {
      headers: { Authorization: `Bearer ${E2E_CRON_SECRET}` },
    });
    expect(withSecret.status()).toBe(200);
    expect(await withSecret.json()).toEqual({ revalidated: true });

    expect((await admin.post('/next/revalidate/')).status()).toBe(200);
  } finally {
    await anonymous.dispose();
    await editor.dispose();
    await admin.dispose();
  }
});

test('/api/payload-jobs/run needs the cron secret or an admin', async () => {
  const anonymous = await apiAs('anonymous');
  const editor = await apiAs('editor');
  try {
    for (const [api, headers] of [
      [anonymous, {}],
      [anonymous, { Authorization: 'Bearer wrong-secret' }],
      [editor, {}],
    ] as const) {
      const response = await api.get('/api/payload-jobs/run/', { headers });
      expect([401, 403]).toContain(response.status());
    }
    const withSecret = await anonymous.get('/api/payload-jobs/run/', {
      headers: { Authorization: `Bearer ${E2E_CRON_SECRET}` },
    });
    expect(withSecret.status()).toBe(200);
  } finally {
    await anonymous.dispose();
    await editor.dispose();
  }
});
