import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob';
import type { Plugin } from 'payload';

type Env = Record<string, string | undefined>;

/**
 * Folder of this environment's uploads in the Vercel Blob store: `production`, `preview`,
 * `development` (Vercel's VERCEL_ENV), or `local`. Production and Preview deployments share
 * one store (one BLOB_READ_WRITE_TOKEN); the prefix keeps a preview upload from overwriting a
 * production file with the same name. Each media row stores its prefix, so rows copied from
 * production into a preview database branch keep pointing at `production/…` (and can't be
 * deleted there: `keepOtherEnvironmentsFiles` in collections/Media.ts).
 */
export const blobPrefix = (env: Env = process.env) =>
  env.VERCEL_ENV?.trim() || 'local';

/**
 * New uploads go to Vercel Blob when BLOB_READ_WRITE_TOKEN is set, else to ./media.
 *
 * `alwaysInsertFields`: the storage plugin adds fields to `media` (`prefix`, `_objectKey`).
 * Without this option it adds them only when the token is set, so the schema on Vercel would
 * differ from the one the migrations were generated from (local and CI run without a token)
 * and every media query would fail on the missing columns. With it, the schema is the same
 * with or without a token.
 */
export const blobStoragePlugin = (env: Env = process.env): Plugin =>
  vercelBlobStorage({
    enabled: Boolean(env.BLOB_READ_WRITE_TOKEN),
    alwaysInsertFields: true,
    collections: { media: { prefix: blobPrefix(env) } },
    clientUploads: true,
    token: env.BLOB_READ_WRITE_TOKEN,
  });
