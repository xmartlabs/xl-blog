import type {
  CollectionAfterChangeHook,
  CollectionBeforeDeleteHook,
  CollectionConfig,
} from 'payload';
import { APIError } from 'payload';

import { admins, adminsOrCreator, anyone, authenticated } from '../access';
import {
  blobPrefix,
  blobStoragePaths,
  isInFolder,
  type StoredUpload,
} from '../lib/blob-storage';
import { createdByField, setCreatedBy } from '../lib/created-by';
import { refuseLargeUploads } from '../lib/upload-limits';
import {
  revalidateAfterChange,
  revalidateAfterDelete,
} from '../lib/revalidate';

/**
 * A new upload isn't on any page yet; changes to an existing file (alt text, focal point, a
 * replaced file) show on every page that uses it.
 */
const revalidateMediaAfterChange: CollectionAfterChangeHook = (args) =>
  args.operation === 'create' ? args.doc : revalidateAfterChange(args);

/**
 * Preview deployments start from a copy of the production database, so they list production's
 * media rows, whose files live under the `production/` prefix of the shared Blob store.
 * Deleting such a row on a preview would delete the production file: only the environment
 * that uploaded a file may delete it. Checks the object keys the storage plugin deletes
 * (`blobStoragePaths`: prefix, `_objectKey` and every image size), not just `prefix`.
 */
const keepOtherEnvironmentsFiles: CollectionBeforeDeleteHook = async ({
  id,
  req,
}) => {
  const doc = (await req.payload.findByID({
    collection: 'media',
    id,
    depth: 0,
    req,
  })) as StoredUpload & { prefix?: string | null };
  const own = blobPrefix();
  const foreign = blobStoragePaths(doc, own).filter(
    (key) => !isInFolder(key, own)
  );
  if (foreign.length) {
    throw new APIError(
      `This file is stored outside this environment's folder ("${own}/"): ${foreign.join(', ')}. Delete it from the environment that uploaded it${doc.prefix ? ` ("${doc.prefix}")` : ''}.`,
      403,
      undefined,
      true
    );
  }
};

export const Media: CollectionConfig = {
  slug: 'media',
  labels: { singular: 'Media file', plural: 'Media' },
  admin: {
    useAsTitle: 'filename',
    defaultColumns: ['filename', 'alt', 'mimeType', 'updatedAt'],
    description:
      'Images and videos used in posts, up to 50 MB each. Upload images at least 1600 px wide; click the image after uploading to set the focal point (the part that crops keep).',
  },
  hooks: {
    beforeOperation: [refuseLargeUploads],
    beforeChange: [setCreatedBy],
    beforeDelete: [keepOtherEnvironmentsFiles],
    afterChange: [revalidateMediaAfterChange],
    afterDelete: [revalidateAfterDelete],
  },
  access: {
    read: anyone,
    create: authenticated,
    // Admins: any file. Editors: the files they uploaded.
    update: adminsOrCreator,
    delete: admins,
  },
  fields: [
    {
      // Storage folder of the file (see src/lib/blob-storage.ts). Declared here so its default
      // is computed per environment at runtime: the storage plugin's own default is a fixed
      // string, which would end up as an environment-specific column default in migrations.
      // Not writable through the API (field access added in src/lib/blob-storage.ts).
      name: 'prefix',
      type: 'text',
      defaultValue: () => blobPrefix(),
      admin: { hidden: true, readOnly: true },
    },
    {
      name: 'alt',
      label: 'Alt text',
      type: 'text',
      required: true,
      admin: {
        description:
          'Describe what the image shows, for screen readers and search engines, e.g. “Team at the 2024 offsite”. For videos, a short title.',
      },
    },
    createdByField(
      'The user who uploaded the file. They can edit it. Set automatically; admins can change it.'
    ),
  ],
  upload: {
    // Images, plus MP4/WebM for video blocks (they play in every browser).
    mimeTypes: ['image/*', 'video/mp4', 'video/webm'],
    focalPoint: true,
    // Generated for new image uploads only (legacy posts use image URLs). Sizes larger than
    // the original are skipped and the original is used instead (src/lib/post-utils.ts).
    imageSizes: [
      // Post cards: 16:9 (`pb-[56.25%]` in card.jsx), cropped around the focal point.
      { name: 'card', width: 800, height: 450 },
      // Post page hero: ~51.3rem (≈820 px) wide, 2x for high-density screens.
      { name: 'hero', width: 1600 },
    ],
    adminThumbnail: 'card',
  },
};
