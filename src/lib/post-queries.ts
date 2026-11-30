/**
 * Query constants for the public post lists (no `server-only` import, so integration tests
 * can use them with the Local API).
 */
import type { Post } from '../payload-types';

export const PUBLISHED = { _status: { equals: 'published' } } as const;

/**
 * Listed posts: published, with an author and a category. A post whose author or category
 * was deleted (deleting a referenced one is blocked, see `blockDeleteIfUsedByPosts`) would
 * 404 on its own page, so it isn't listed either (home, categories, tags, sitemap).
 */
export const LISTED = {
  ...PUBLISHED,
  author: { exists: true },
  category: { exists: true },
} as const;

/**
 * Fields of list pages, cards, tag/author pages and the sitemap: everything but the body
 * (which is most of each row) and editorial-only fields.
 */
export const LIST_FIELDS = {
  title: true,
  slug: true,
  publishedDate: true,
  category: true,
  author: true,
  tags: true,
  thumbnail: true,
  thumbnailUrl: true,
  legacySourceFile: true,
  createdAt: true,
  _status: true,
} as const;

/** A post as returned by the list queries (no body). */
export type ListedPost = Pick<
  Post,
  | 'id'
  | 'title'
  | 'slug'
  | 'publishedDate'
  | 'category'
  | 'author'
  | 'tags'
  | 'thumbnail'
  | 'thumbnailUrl'
  | 'legacySourceFile'
  | 'createdAt'
>;
