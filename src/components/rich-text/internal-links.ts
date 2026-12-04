import { authorPathSegment } from '../../lib/post-utils';

/**
 * Internal links of the rich-text editor (Link → "Internal link"): a reference to a post,
 * author or category (`LinkFeature({ enabledCollections })` in `collections/Posts.ts`),
 * rendered as that document's public URL.
 */

/** Collections an internal link can point to. */
export const LINKABLE_COLLECTIONS = ['posts', 'authors', 'categories'] as const;
export type LinkableCollection = (typeof LINKABLE_COLLECTIONS)[number];

export interface LinkDoc {
  relationTo?: string;
  /** The document when populated (depth ≥ 1), else its id. */
  value?: number | string | { id?: number | string; slug?: unknown } | null;
}

export interface LinkFields {
  linkType?: 'custom' | 'internal' | string;
  url?: string | null;
  newTab?: boolean | null;
  doc?: LinkDoc | null;
}

const pathFor = (collection: string | undefined, slug: string) => {
  switch (collection) {
    case 'posts':
      return `/blog/${slug}/`;
    case 'authors':
      return `/authors/${authorPathSegment(slug)}/`;
    case 'categories':
      return `/categories/${slug}/`;
    default:
      return null;
  }
};

/**
 * Public URL of an internal link's document, or null when the document isn't populated (not
 * readable, e.g. an unpublished post for a visitor, or deleted) or not a linkable collection.
 * With `pathExists`, also null when the site has no page at that URL (e.g. an author or
 * category without published posts).
 */
export function internalLinkHref(
  doc: LinkDoc | null | undefined,
  pathExists?: (path: string) => boolean
): string | null {
  const value = doc?.value;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.slug !== 'string' || !value.slug) return null;
  const path = pathFor(doc?.relationTo, value.slug);
  if (path === null || (pathExists && !pathExists(path))) return null;
  return path;
}
