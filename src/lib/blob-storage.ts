import {
  buildStoragePathData,
  sanitizePrefix,
} from '@payloadcms/plugin-cloud-storage/utilities';
import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob';
import {
  generateClientTokenFromReadWriteToken,
  getPayloadFromClientToken,
} from '@vercel/blob/client';
import type {
  CollectionBeforeOperationHook,
  CollectionConfig,
  Config,
  Endpoint,
  Field,
  FieldAccess,
  Plugin,
} from 'payload';

import { MAX_UPLOAD_BYTES } from './upload-limits';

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

const MEDIA = 'media';
/** Path of the storage plugin's client-upload endpoint (initClientUploads). */
const CLIENT_UPLOAD_ROUTE = '/vercel-blob-client-upload-route';

/** The stored fields the storage plugin builds object keys from. */
export interface StoredUpload {
  filename?: string | null;
  prefix?: string | null;
  _objectKey?: string | null;
  sizes?: Record<
    string,
    { filename?: string | null } | null | undefined
  > | null;
}

/**
 * The Blob object keys of a media row (the file and its image sizes), computed like the
 * storage plugin does when it deletes them (plugin-cloud-storage `getAfterDeleteHook`: the
 * folder is `prefix` + `_objectKey`, falling back to the collection prefix).
 */
export const blobStoragePaths = (
  doc: StoredUpload,
  collectionPrefix: string
): string[] => {
  const prefix = sanitizePrefix(doc.prefix ?? '');
  const objectKey = sanitizePrefix(doc._objectKey ?? '');
  // plugin-cloud-storage `buildPrefixWithObjectKey` (not exported).
  const docPrefix =
    prefix && objectKey ? `${prefix}/${objectKey}` : prefix || objectKey;
  const filenames = [
    doc.filename,
    ...Object.values(doc.sizes ?? {}).map((size) => size?.filename),
  ].filter((name): name is string => typeof name === 'string' && !!name);
  return filenames.map(
    (filename) =>
      buildStoragePathData({ collectionPrefix, docPrefix, filename })
        .storageFilePath
  );
};

/** Whether an object key is inside `folder/`. */
export const isInFolder = (key: string, folder: string) =>
  key.startsWith(`${sanitizePrefix(folder)}/`);

/**
 * Re-signs a Vercel Blob client token with `maximumSizeInBytes` (at most `maxBytes`), keeping
 * everything else the plugin put in it (path, expiry, content types, overwrite, callback).
 * The token is signed with the read-write token, so the browser can't change the limit, and
 * Vercel Blob refuses larger uploads.
 */
export const withMaxUploadSize = async (
  clientToken: string,
  maxBytes: number,
  readWriteToken: string
) => {
  const payload = getPayloadFromClientToken(clientToken) as Record<
    string,
    unknown
  >;
  const current = payload.maximumSizeInBytes;
  const maximumSizeInBytes =
    typeof current === 'number' && current > 0
      ? Math.min(current, maxBytes)
      : maxBytes;
  return generateClientTokenFromReadWriteToken({
    ...(payload as object),
    pathname: String(payload.pathname),
    maximumSizeInBytes,
    token: readWriteToken,
  });
};

/**
 * The plugin's client-upload endpoint, with the upload size limit added to the tokens it
 * issues (the plugin has no option for it). Other responses pass through unchanged.
 */
export const limitClientUploadSize =
  (handler: Endpoint['handler'], maxBytes: number, readWriteToken: string) =>
  async (...args: Parameters<Endpoint['handler']>) => {
    const response = await handler(...args);
    if (!response.ok) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { type?: unknown; clientToken?: unknown } | null;
    if (
      body?.type !== 'blob.generate-client-token' ||
      typeof body.clientToken !== 'string'
    ) {
      return response;
    }
    return Response.json(
      {
        ...body,
        clientToken: await withMaxUploadSize(
          body.clientToken,
          maxBytes,
          readWriteToken
        ),
      },
      { status: response.status }
    );
  };

/**
 * `req.context` key: the upload destination (`prefix`, `_objectKey`) Payload took from the
 * verified client-upload receipt of the current request's file.
 */
const VERIFIED_DESTINATION = 'mediaVerifiedUploadDestination';
type Destination = { prefix?: unknown; _objectKey?: unknown };

/**
 * Records the destination of a client upload (browser → Blob). Payload copies it from the
 * signed receipt into `data` before the operation's hooks, and the storage plugin's
 * `beforeOperation` hook may normalize it; this runs after both. Server uploads and
 * metadata-only saves record nothing.
 */
const recordVerifiedDestination: CollectionBeforeOperationHook = ({
  args,
  operation,
  req,
}) => {
  if (operation !== 'create' && operation !== 'update') return args;
  req.context ??= {};
  const context = (req.file as { clientUploadContext?: unknown } | undefined)
    ?.clientUploadContext;
  const data = args.data as Destination | undefined;
  req.context[VERIFIED_DESTINATION] =
    context && typeof context === 'object' && data
      ? { prefix: data.prefix, _objectKey: data._objectKey }
      : undefined;
  return args;
};

/**
 * `prefix` and `_objectKey` decide which Blob object a media row serves and deletes. Through
 * the API (REST, admin, Local API with `overrideAccess: false`) nobody may write them, admins
 * included: a value is only kept when it is the one Payload took from the verified
 * client-upload receipt of this request. Otherwise Payload keeps the stored value (update) or
 * the default, this environment's folder (create). The Local API with access overridden (the
 * content import, scripts) is not affected.
 */
const onlyVerifiedDestination =
  (name: keyof Destination): FieldAccess =>
  ({ req, siblingData }) => {
    const verified = req.context?.[VERIFIED_DESTINATION] as
      Destination | undefined;
    const value = (siblingData as Destination | undefined)?.[name];
    return (
      Boolean(verified) && value !== undefined && value === verified?.[name]
    );
  };

const lockDestinationField = (field: Field): Field =>
  field.type === 'text' &&
  (field.name === 'prefix' || field.name === '_objectKey')
    ? {
        ...field,
        access: {
          ...field.access,
          create: onlyVerifiedDestination(field.name),
          update: onlyVerifiedDestination(field.name),
        },
      }
    : field;

/** Applied after the storage plugin, which adds `_objectKey` (and merges `prefix`). */
export const lockUploadDestination = (config: Config): Config => ({
  ...config,
  collections: config.collections?.map((collection): CollectionConfig =>
    collection.slug !== MEDIA
      ? collection
      : {
          ...collection,
          fields: collection.fields.map(lockDestinationField),
          hooks: {
            ...collection.hooks,
            beforeOperation: [
              ...(collection.hooks?.beforeOperation ?? []),
              recordVerifiedDestination,
            ],
          },
        }
  ),
});

/** Adds the upload size limit to the plugin's client-upload endpoint (if it is enabled). */
export const limitClientUploads = (
  config: Config,
  readWriteToken: string | undefined,
  maxBytes = MAX_UPLOAD_BYTES
): Config =>
  !readWriteToken
    ? config
    : {
        ...config,
        endpoints: config.endpoints?.map((endpoint) =>
          endpoint.method === 'post' &&
          endpoint.path.startsWith(CLIENT_UPLOAD_ROUTE)
            ? {
                ...endpoint,
                handler: limitClientUploadSize(
                  endpoint.handler,
                  maxBytes,
                  readWriteToken
                ),
              }
            : endpoint
        ),
      };

/**
 * New uploads go to Vercel Blob when BLOB_READ_WRITE_TOKEN is set, else to ./media.
 *
 * `alwaysInsertFields`: the storage plugin adds fields to `media` (`prefix`, `_objectKey`).
 * Without this option it adds them only when the token is set, so the schema on Vercel would
 * differ from the one the migrations were generated from (local and CI run without a token)
 * and every media query would fail on the missing columns. With it, the schema is the same
 * with or without a token.
 *
 * On top of the plugin: uploads are limited to MAX_UPLOAD_BYTES also for client uploads
 * (`limitClientUploads`), and `prefix`/`_objectKey` can't be written through the API
 * (`lockUploadDestination`).
 */
export const blobStoragePlugin =
  (env: Env = process.env): Plugin =>
  async (incoming) => {
    const config = await vercelBlobStorage({
      enabled: Boolean(env.BLOB_READ_WRITE_TOKEN),
      alwaysInsertFields: true,
      collections: { media: { prefix: blobPrefix(env) } },
      clientUploads: true,
      token: env.BLOB_READ_WRITE_TOKEN,
    })(incoming);
    return lockUploadDestination(
      limitClientUploads(config, env.BLOB_READ_WRITE_TOKEN)
    );
  };
