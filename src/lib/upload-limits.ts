import type { CollectionBeforeOperationHook } from 'payload';
import { APIError } from 'payload';

/**
 * Largest file a media upload may have: 50 MB (images and MP4/WebM videos). Enforced on
 * every path a file takes:
 * - server uploads (multipart to /api/media): Payload's body parser stops reading at the
 *   limit (`upload.limits` in payload.config.ts);
 * - client uploads (browser → Vercel Blob, when BLOB_READ_WRITE_TOKEN is set): the upload
 *   token carries `maximumSizeInBytes`, so Vercel Blob refuses a larger file
 *   (`limitClientUploadSize` in src/lib/blob-storage.ts);
 * - every create/update with a file, whatever the path (`refuseLargeUploads`).
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_LABEL = '50 MB';
export const UPLOAD_TOO_LARGE = `Files can be at most ${MAX_UPLOAD_LABEL}. Compress the image or video and try again.`;

/** Payload's multipart options (`upload` in the Payload config). */
export const uploadBodyLimits = {
  limits: { fileSize: MAX_UPLOAD_BYTES },
  // The whole request: the file plus the other form fields.
  requestSizeLimit: MAX_UPLOAD_BYTES + 1024 * 1024,
  abortOnLimit: true,
  responseOnLimit: UPLOAD_TOO_LARGE,
};

export const refuseLargeUploads: CollectionBeforeOperationHook = ({
  args,
  operation,
  req,
}) => {
  if (operation !== 'create' && operation !== 'update') return args;
  const size = req.file?.size;
  if (typeof size === 'number' && size > MAX_UPLOAD_BYTES) {
    throw new APIError(UPLOAD_TOO_LARGE, 413, undefined, true);
  }
  return args;
};
