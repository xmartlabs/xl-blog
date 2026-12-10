import { type APIRequestContext, expect, test } from '@playwright/test';

import { apiAs, createDraft, deletePost, json, uniquePost } from './lib/api';
import { BASE_URL, EDITOR_STATE } from './lib/env';

/**
 * Stored XSS through a "Raw HTML" block (PR #371 review): any editor can write one, and post
 * pages are served on the same origin as /admin. The body is sanitized when rendered (preview
 * and published pages alike), and publishing such HTML is refused with the list of what's
 * not allowed.
 */

const PROBE = 'Raw HTML probe';
const ATTACK = `<p>${PROBE}</p><img src=x onerror="window.__xss = 1"><script>window.__xss = 2</script><a href="javascript:window.__xss = 3">click</a>`;

let editor: APIRequestContext;
const post = uniquePost('rawhtml');
let id: number;

const rawHtml = (html: string) => ({
  root: {
    type: 'root',
    format: '',
    indent: 0,
    version: 1,
    direction: 'ltr',
    children: [
      {
        type: 'block',
        version: 2,
        format: '',
        fields: {
          id: 'e2erawhtml',
          blockName: '',
          blockType: 'htmlEmbed',
          html,
        },
      },
    ],
  },
});

test.beforeAll(async () => {
  editor = await apiAs('editor');
  id = (await createDraft(editor, post)).id;
  // Saved as a draft (autosave doesn't validate), like an editor typing it in the admin.
  await json(
    await editor.patch(`/api/posts/${id}/?draft=true`, {
      data: { content: rawHtml(ATTACK) },
    })
  );
});

test.afterAll(async () => {
  await deletePost(id);
  await editor.dispose();
});

test('the preview renders the block without handlers, scripts or javascript: links', async () => {
  const preview = await editor.get(
    `/next/preview/?path=${encodeURIComponent(`/blog/${post.slug}/`)}`,
    { maxRedirects: 0 }
  );
  expect(preview.status()).toBe(307);
  const page = await (await editor.get(`/blog/${post.slug}/`)).text();
  // The rendered body (the page's data for Live Preview also carries the stored draft, as
  // JSON text, which is never parsed as HTML).
  const body = page.match(
    /<div class="bodyPostContainer">([\s\S]*?)<\/div><div class="flex flex-row-reverse/
  )?.[1];
  expect(body).toBe('<p>Raw HTML probe</p><img src="x"><a>click</a>');
});

test('nothing runs in the browser preview', async ({ browser }) => {
  const context = await browser.newContext({ storageState: EDITOR_STATE });
  const page = await context.newPage();
  await page.goto(
    `${BASE_URL}/next/preview/?path=${encodeURIComponent(`/blog/${post.slug}/`)}`
  );
  await expect(page.getByText(PROBE)).toBeVisible();
  expect(await page.locator('.bodyPostContainer img[onerror]').count()).toBe(0);
  await page.getByText('click').click();
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBe(
    undefined
  );
  await context.close();
});

test('publishing it is refused with what isn’t allowed', async () => {
  // Only admins publish (an editor gets a 403 before validation).
  const admin = await apiAs('admin');
  const response = await admin.patch(`/api/posts/${id}/`, {
    data: { _status: 'published' },
  });
  const status = response.status();
  const text = await response.text();
  await admin.dispose();
  expect(status).toBe(400);
  // The admin shows the field's message (the list of what isn't allowed) next to the block;
  // the REST error names the field.
  expect(text).toMatch(/Content > HTML/);
});

test('the login cookie is ignored on cross-site requests (CSRF allowlist)', async () => {
  const me = await editor.get('/api/users/me/', {
    headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  expect((await me.json()).user).toBeNull();
  const own = await editor.get('/api/users/me/');
  expect((await own.json()).user?.email).toBeTruthy();
});
