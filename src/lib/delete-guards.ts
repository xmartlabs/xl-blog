import { APIError, type CollectionBeforeDeleteHook } from 'payload';

/**
 * Authors and categories: refuse to delete one that posts still use (published or not). A
 * post without its author or category can't be shown (its page would 404 while lists and the
 * sitemap still had it), so the editor first moves those posts to another author/category.
 */
export const blockDeleteIfUsedByPosts =
  (field: 'author' | 'category', label: string): CollectionBeforeDeleteHook =>
  async ({ id, req }) => {
    const { totalDocs } = await req.payload.count({
      collection: 'posts',
      where: { [field]: { equals: id } },
      req,
    });
    if (totalDocs > 0) {
      throw new APIError(
        `This ${label} can’t be deleted: ${totalDocs} post${totalDocs === 1 ? ' uses' : 's use'} it. Change the ${label} of ${totalDocs === 1 ? 'that post' : 'those posts'} first.`,
        409,
        undefined,
        true
      );
    }
  };
