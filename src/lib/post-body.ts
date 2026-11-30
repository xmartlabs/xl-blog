import readingTime from 'reading-time';

import { lexicalToHTML } from '../components/rich-text/to-html';
import type { Post } from '../payload-types';
import { getInternalPaths } from './posts';

/**
 * The post body as HTML plus its reading time. Runs on the server only: code highlighting
 * loads Prism grammars from disk, and internal links are checked against the published
 * content (a link to an author or category without a page renders as text only).
 */
export async function renderPostBody(
  post: Pick<Post, 'content' | 'legacyReadingTime'>
) {
  const internalPaths = await getInternalPaths();
  const bodyHtml = lexicalToHTML(post.content as never, {
    internalPathExists: (path) => internalPaths.has(path),
  });
  // Imported posts keep the old value (measured on the Markdown source); new or edited posts
  // measure the rendered text.
  const timeToRead =
    post.legacyReadingTime ||
    readingTime(bodyHtml.replace(/<[^>]+>/g, ' ')).text;
  return { bodyHtml, timeToRead };
}
