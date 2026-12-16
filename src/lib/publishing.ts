import type {
  Access,
  CollectionBeforeOperationHook,
  CollectionSlug,
  PayloadRequest,
} from 'payload';
import { APIError } from 'payload';

import { isAdminUser } from '../access';

/**
 * Only admins publish. Editors save drafts (autosave included) of the posts assigned to them;
 * everything that changes what is live is refused for any other signed-in user:
 *
 * - create with `_status: 'published'`;
 * - update with `_status: 'published'` (Publish; also what a scheduled publish job runs, as
 *   the user who scheduled it);
 * - any update that writes the main document of a published post (`draft` not set):
 *   Unpublish (`_status: 'draft'`) or changing the live content directly;
 * - bulk updates that write main documents (`draft` not set), e.g. bulk publish/unpublish;
 * - restoring a version onto the main document when the version or the post is published.
 *
 * How Payload (3.94) stores these: with `draft: true` (and `_status` not 'published') an
 * update only adds a draft version; the main row, which is what the public site reads as
 * the published post, is untouched. Without `draft`, the main row is rewritten with the
 * incoming `_status` (or the stored one). A create with `draft: true` is always a draft;
 * without it, `_status` decides (default 'draft').
 *
 * Runs as `beforeOperation`, which sees `draft` (collection `beforeChange` hooks don't), and
 * applies whenever the signed-in user isn't an admin, also through the Local API. The Local
 * API without a user (the content import, scripts) is not affected.
 */
export const PUBLISH_DENIED =
  'Only admins can publish, unpublish or schedule a post, or change a published post directly. Your changes are saved as a draft; ask an admin to publish them.';

/** A 403 with the message above, logged at `info` like Payload's own `Forbidden`. */
class PublishingForbidden extends APIError {
  constructor() {
    super(PUBLISH_DENIED, 403, undefined, true);
    this.name = 'Forbidden';
  }
}

const deny = (): never => {
  throw new PublishingForbidden();
};

const isNonAdmin = (req: PayloadRequest) =>
  Boolean(req.user) && !isAdminUser(req.user);

type Status = 'draft' | 'published' | null | undefined;

const mainStatus = async (
  req: PayloadRequest,
  collection: CollectionSlug,
  id: number | string
): Promise<Status> => {
  const doc = (await req.payload.db.findOne({
    collection,
    where: { id: { equals: id } },
    req,
  })) as { _status?: Status } | null;
  return doc?._status;
};

export const onlyAdminsPublish: CollectionBeforeOperationHook = async ({
  args,
  collection,
  operation,
  req,
}) => {
  if (!isNonAdmin(req)) return args;
  const slug = collection.slug as CollectionSlug;
  const op = args as {
    data?: Record<string, unknown> & { _status?: unknown };
    draft?: boolean;
    id?: number | string | null;
    publishSpecificLocale?: string;
  };

  if (operation === 'create') {
    // Only admins create posts (create access); kept in case that ever changes.
    if (op.data?._status === 'published' || op.publishSpecificLocale) deny();
    // Explicit, so a duplicate of a published post can't inherit its status.
    return { ...args, data: { ...(op.data ?? {}), _status: 'draft' } };
  }

  if (operation === 'update') {
    if (op.data?._status === 'published' || op.publishSpecificLocale) deny();
    // A draft version: the published version stays as it is.
    if (op.draft) return args;
    // Writes the main document: refused in bulk; for one post, only while it isn't
    // published, and it stays a draft. (`draft` is truthy-checked like Payload does.)
    if (op.id === undefined || op.id === null) return deny();
    if ((await mainStatus(req, slug, op.id)) === 'published') deny();
    return { ...args, data: { ...(op.data ?? {}), _status: 'draft' } };
  }

  if (operation === 'restoreVersion') {
    if (op.draft) return args;
    const { docs } = await req.payload.db.findVersions({
      collection: slug,
      where: { id: { equals: op.id } },
      limit: 1,
      pagination: false,
      req,
    });
    const version = docs[0] as
      { parent?: number | string; version?: { _status?: Status } } | undefined;
    if (!version) return args; // Payload answers 404.
    if (version.version?._status === 'published') deny();
    if (
      version.parent !== undefined &&
      (await mainStatus(req, slug, version.parent)) === 'published'
    ) {
      deny();
    }
  }
  return args;
};

/**
 * Update access that refuses publishing to non-admins (`data._status === 'published'`), on top
 * of `access`. Payload asks the update access with `_status: 'published'` to decide whether
 * the admin shows Publish, Unpublish and Schedule Publish (`hasPublishPermission`) and whether
 * the schedule-publish server function may queue a job, so editors get neither. The
 * `onlyAdminsPublish` hook enforces the rest (and gives the error message).
 */
export const publishingForAdminsOnly =
  (access: Access): Access =>
  (args) => {
    const data = args.data as { _status?: unknown } | undefined;
    if (data?._status === 'published' && !isAdminUser(args.req.user)) {
      return false;
    }
    return access(args);
  };
