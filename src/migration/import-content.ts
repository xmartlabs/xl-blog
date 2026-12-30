/**
 * Imports the legacy blog content into Payload (used by scripts/migrate-content.ts).
 *
 * 1. Categories and authors from content/categories/*.yml and content/authors/*.yml
 *    (the file name is the slug, e.g. `mtnBarreto`).
 * 2. Posts from migration/legacy/posts.json + migration/legacy/bodies/<slug>.html (the
 *    verified Astro rendering), converted to Lexical by ./html-to-lexical.ts. Posts are
 *    published with their original dates.
 *
 * First run (empty database): creates everything. Safe to run again after launch:
 * - posts are matched by their legacy source file (not the slug, which editors may change);
 * - a post edited in the CMS since it was imported (any newer version, drafts included) is
 *   skipped, unless `force`;
 * - a post that is unpublished is never re-published (skipped, even with `force`);
 * - a slug already used by a post created in the CMS is skipped;
 * - existing categories and authors are left alone unless `force`.
 * Each imported post records the `updatedAt` of the version the import wrote
 * (`legacyImportedAt`); a different latest version means someone edited it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { sql } from '@payloadcms/db-postgres';
import type { Payload } from 'payload';
import YAML from 'yaml';

import { htmlToLexical, type ConversionStats } from './html-to-lexical';

export interface LegacyPost {
  slug: string;
  title: string;
  subtitle: string | null;
  permalink: string;
  featured: boolean;
  date: string;
  category: string;
  author: string;
  tags: string[];
  thumbnail: string | null;
  readingTime: string;
  sourceFile: string;
}

export interface ImportOptions {
  /** Repository root (where content/ and migration/legacy/ are). */
  root: string;
  /** Only these post slugs (default: all). */
  only?: string[] | null;
  /** Overwrite posts edited in the CMS since the import, and existing authors/categories. */
  force?: boolean;
}

export interface ImportResult {
  created: string[];
  updated: string[];
  skipped: { slug: string; reason: string }[];
  stats: ConversionStats;
}

const readYamlDir = (root: string, dir: string) =>
  readdirSync(path.join(root, dir))
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => ({
      slug: f.replace(/\.ya?ml$/, ''),
      data: YAML.parse(readFileSync(path.join(root, dir, f), 'utf8')) as Record<
        string,
        unknown
      >,
    }));

const str = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : null;

async function upsertBySlug(
  payload: Payload,
  collection: 'authors' | 'categories',
  slug: string,
  data: Record<string, unknown>,
  force: boolean
): Promise<number> {
  const existing = await payload.find({
    collection,
    where: { slug: { equals: slug } },
    limit: 1,
    depth: 0,
  });
  if (existing.docs[0] && !force) return existing.docs[0].id as number;
  const doc = existing.docs[0]
    ? await payload.update({
        collection,
        id: existing.docs[0].id,
        data,
        depth: 0,
        context: { disableRevalidate: true, legacyImport: true },
      })
    : await payload.create({
        collection,
        data: { ...data, slug } as never,
        depth: 0,
        context: { disableRevalidate: true, legacyImport: true },
      });
  return doc.id as number;
}

/** The latest version of a post (a newer draft if there is one). */
const latestVersion = async (payload: Payload, id: number) =>
  payload.findByID({ collection: 'posts', id, depth: 0, draft: true });

/** Records which version the import wrote, without creating a new version. */
async function markImported(payload: Payload, id: number) {
  const latest = await latestVersion(payload, id);
  await payload.db.drizzle.execute(
    sql`UPDATE "posts" SET "legacy_imported_at" = ${latest.updatedAt} WHERE "id" = ${id}`
  );
}

export async function importLegacyContent(
  payload: Payload,
  { root, only = null, force = false }: ImportOptions
): Promise<ImportResult> {
  const legacyDir = path.join(root, 'migration/legacy');
  const result: ImportResult = {
    created: [],
    updated: [],
    skipped: [],
    stats: { native: {}, blocks: {}, fallbacks: {} },
  };

  const categoryIds = new Map<string, number>();
  for (const { slug, data } of readYamlDir(root, 'content/categories')) {
    categoryIds.set(
      slug,
      await upsertBySlug(
        payload,
        'categories',
        slug,
        {
          name: data.name,
          order: typeof data.order === 'number' ? data.order : 99,
          showInFilters: data.show_in_filters !== false,
        },
        force
      )
    );
  }
  payload.logger.info(`Categories: ${categoryIds.size}`);

  const authorIds = new Map<string, number>();
  for (const { slug, data } of readYamlDir(root, 'content/authors')) {
    authorIds.set(
      slug,
      await upsertBySlug(
        payload,
        'authors',
        slug,
        {
          name: data.name,
          imageUrl: str(data.image),
          profileUrl: str(data.profile_url),
          github: str(data.github),
          twitter: str(data.twitter),
        },
        force
      )
    );
  }
  payload.logger.info(`Authors: ${authorIds.size}`);

  const posts = JSON.parse(
    readFileSync(path.join(legacyDir, 'posts.json'), 'utf8')
  ) as LegacyPost[];
  if (only) {
    const missing = only.filter((s) => !posts.some((p) => p.slug === s));
    if (missing.length)
      throw new Error(`Unknown post slugs: ${missing.join(', ')}`);
  }
  const selected = only ? posts.filter((p) => only.includes(p.slug)) : posts;

  const add = (a: Record<string, number>, b: Record<string, number>) => {
    for (const [k, v] of Object.entries(b)) a[k] = (a[k] ?? 0) + v;
  };

  for (const post of selected) {
    const body = readFileSync(
      path.join(legacyDir, 'bodies', `${post.slug}.html`),
      'utf8'
    );
    const { content, stats } = htmlToLexical(body);
    add(result.stats.native, stats.native);
    add(result.stats.blocks, stats.blocks);
    add(result.stats.fallbacks, stats.fallbacks);

    const category = categoryIds.get(post.category);
    const author = authorIds.get(post.author);
    if (!category)
      throw new Error(`${post.slug}: unknown category ${post.category}`);
    if (!author) throw new Error(`${post.slug}: unknown author ${post.author}`);

    const data = {
      title: post.title,
      subtitle: post.subtitle,
      slug: post.slug,
      // Date-only: noon UTC, so the day is the same in every time zone.
      publishedDate: `${post.date}T12:00:00.000Z`,
      category,
      author,
      tags: post.tags,
      thumbnailUrl: post.thumbnail,
      featured: post.featured,
      legacyReadingTime: post.readingTime,
      legacySourceFile: post.sourceFile,
      content: content as never,
      _status: 'published' as const,
    };
    // Old posts break some editorial rules (title length, tag count).
    const context = { legacyImport: true };

    const skip = (reason: string) => {
      result.skipped.push({ slug: post.slug, reason });
      payload.logger.warn(`Skipped /blog/${post.slug}/: ${reason}`);
    };

    const existing = (
      await payload.find({
        collection: 'posts',
        where: { legacySourceFile: { equals: post.sourceFile } },
        limit: 1,
        depth: 0,
        draft: true,
      })
    ).docs[0];

    if (!existing) {
      const slugTaken = await payload.count({
        collection: 'posts',
        where: { slug: { equals: post.slug } },
      });
      if (slugTaken.totalDocs > 0) {
        skip('a post created in the CMS already uses this slug');
        continue;
      }
      const doc = await payload.create({
        collection: 'posts',
        data,
        context,
        depth: 0,
      });
      await markImported(payload, doc.id);
      result.created.push(post.slug);
      payload.logger.info(`Created /blog/${post.slug}/`);
      continue;
    }

    // The main document holds the published state and the import marker.
    const main = await payload.findByID({
      collection: 'posts',
      id: existing.id,
      depth: 0,
    });
    if (main._status !== 'published') {
      skip('unpublished in the CMS (the import never re-publishes a post)');
      continue;
    }
    if (!force) {
      const latest = await latestVersion(payload, existing.id);
      const importedAt = main.legacyImportedAt
        ? new Date(main.legacyImportedAt).getTime()
        : null;
      if (
        importedAt === null ||
        new Date(latest.updatedAt).getTime() !== importedAt
      ) {
        skip(
          importedAt === null
            ? 'not imported by this script version (no import marker); use --force to overwrite'
            : 'edited in the CMS since the import; use --force to overwrite'
        );
        continue;
      }
    }
    await payload.update({
      collection: 'posts',
      id: existing.id,
      data,
      context,
      depth: 0,
    });
    await markImported(payload, existing.id);
    result.updated.push(post.slug);
    payload.logger.info(`Updated /blog/${post.slug}/`);
  }

  payload.logger.info(
    `Posts: ${selected.length} (created ${result.created.length}, updated ${result.updated.length}, skipped ${result.skipped.length}). Native nodes: ${JSON.stringify(result.stats.native)}. Blocks: ${JSON.stringify(result.stats.blocks)}. Fallbacks: ${JSON.stringify(result.stats.fallbacks)}`
  );
  return result;
}
