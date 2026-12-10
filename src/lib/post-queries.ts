/**
 * Query constants for the public post lists (no `server-only` import, so integration tests
 * can use them with the Local API).
 */
import type { Payload } from 'payload';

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

/**
 * A post for its page, by slug: published only, unless `draft` (draft mode for a signed-in
 * user, checked by the caller), then the latest draft. Category, author, thumbnail and the
 * body's uploads and internal links are populated (depth 1); internally linked posts carry
 * only their slug (their URL), not their content. The author's photo is the only depth-2
 * relation the page uses, so it is loaded on its own.
 */
export async function findPostBySlug(
  payload: Payload,
  slug: string,
  { draft = false }: { draft?: boolean } = {}
): Promise<Post | null> {
  const { docs } = await payload.find({
    collection: 'posts',
    where: draft
      ? { slug: { equals: slug } }
      : { slug: { equals: slug }, ...PUBLISHED },
    limit: 1,
    depth: 1,
    populate: { posts: { slug: true } },
    draft,
    // Draft reads are only requested after checking the signed-in user (see the post page).
    overrideAccess: draft,
  });
  const post = docs[0];
  if (!post) return null;
  const author = post.author;
  if (author && typeof author === 'object') {
    const image = author.image;
    if (typeof image === 'number') {
      const { docs: media } = await payload.find({
        collection: 'media',
        where: { id: { equals: image } },
        limit: 1,
        depth: 0,
        pagination: false,
        overrideAccess: draft,
      });
      if (media[0]) author.image = media[0];
    }
  }
  return post;
}
