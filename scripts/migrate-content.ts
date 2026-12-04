/**
 * Imports the legacy blog content into Payload: categories, authors and the 175 posts
 * (src/migration/import-content.ts has the rules). Safe to run again after launch: posts
 * edited or unpublished in the CMS are skipped (`--force` overwrites edited ones; unpublished
 * posts are never re-published), existing authors/categories are kept unless `--force`.
 *
 * Usage:
 *   npm run seed:migrate-content                       # every post
 *   npm run seed:migrate-content -- --only a-look-back-at-2020 vytallink-app
 *   MIGRATE_ONLY=a-look-back-at-2020,vytallink-app npm run seed:migrate-content
 *   npm run seed:migrate-content -- --force            # overwrite CMS edits
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import config from '@payload-config';
import { getPayload } from 'payload';

import { importLegacyContent } from '../src/migration/import-content';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const selectedSlugs = (): string[] | null => {
  const args = process.argv.slice(2);
  const i = args.indexOf('--only');
  const fromArgs =
    i >= 0
      ? args
          .slice(i + 1)
          .filter((a) => !a.startsWith('--'))
          .flatMap((a) => a.split(/[\s,]+/))
      : [];
  const fromEnv = (process.env.MIGRATE_ONLY ?? '').split(',');
  const slugs = [...fromArgs, ...fromEnv].map((s) => s.trim()).filter(Boolean);
  return slugs.length ? slugs : null;
};

async function main() {
  const payload = await getPayload({ config });
  const result = await importLegacyContent(payload, {
    root,
    only: selectedSlugs(),
    force: process.argv.slice(2).includes('--force'),
  });
  if (result.skipped.length) {
    console.log(
      `Skipped ${result.skipped.length} post(s):\n${result.skipped.map((s) => `  ${s.slug}: ${s.reason}`).join('\n')}`
    );
  }
}

/**
 * Pages pre-rendered before the import (home, tags, sitemap on a first deploy) keep their old
 * content until revalidated. With REVALIDATE_URL (the site's origin, e.g.
 * https://blog.xmartlabs.com) and CRON_SECRET set, ask the running site to regenerate them.
 */
async function revalidateSite() {
  const origin = process.env.REVALIDATE_URL?.replace(/\/+$/, '');
  if (!origin) {
    console.log(
      'Done. If the site is already deployed, revalidate it: set REVALIDATE_URL and CRON_SECRET and run again, or POST to <site>/next/revalidate/ with `Authorization: Bearer $CRON_SECRET`.'
    );
    return;
  }
  const response = await fetch(`${origin}/next/revalidate/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CRON_SECRET ?? ''}` },
  });
  if (!response.ok) {
    throw new Error(`Revalidating ${origin} failed: HTTP ${response.status}`);
  }
  console.log(`Revalidated ${origin}`);
}

await main();
await revalidateSite();
process.exit(0);
