import { describe, expect, it, vi } from 'vitest';

import type { Author, Category } from '../src/payload-types';

// src/lib/posts.ts is server-only and loads the Payload config; only its pure helpers are
// tested here.
vi.mock('server-only', () => ({}));
vi.mock('../src/lib/payload', () => ({ getPayloadClient: vi.fn() }));

const { internalPathsOf } = await import('../src/lib/posts');

const category = (id: number, slug: string) =>
  ({ id, slug, name: slug, order: id }) as Category;
const author = (id: number, slug: string) =>
  ({ id, slug, name: slug }) as Author;

describe('internalPathsOf (pages internal links may point to)', () => {
  it('has published posts, and authors and categories with posts only', () => {
    const development = category(1, 'development');
    const empty = category(2, 'empty');
    const post = {
      id: 1,
      title: 'Hello world',
      slug: 'hello-world',
      publishedDate: '2026-11-30T12:00:00.000Z',
      category: development,
      author: author(1, 'mtnBarreto'),
      tags: ['ios'],
      thumbnail: null,
      thumbnailUrl: null,
      legacySourceFile: null,
      createdAt: '2026-11-30T12:00:00.000Z',
    };
    const paths = internalPathsOf([post], [development, empty]);
    expect([...paths].sort()).toEqual([
      '/authors/mtn-barreto/',
      '/blog/hello-world/',
      '/categories/development/',
    ]);
  });
});
