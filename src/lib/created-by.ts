import type { CollectionBeforeChangeHook, Field } from 'payload';

import { adminsField, authenticatedField } from '../access';

/**
 * `createdBy`: the user who created the document (posts, authors, media). Editors can update
 * the media they uploaded (`adminsOrCreator` in src/access); on posts and authors (created by
 * admins only) it is for information and grants nothing.
 *
 * - Set by the server on create (`setCreatedBy`), from the signed-in user; whatever the
 *   request sends is ignored. Null for the Local API without a user (the content import,
 *   scripts).
 * - Only admins can change it (e.g. to hand a media file to another editor); editors see it
 *   read-only.
 * - Not readable by anonymous visitors, and never populated (`maxDepth: 0`): pages and API
 *   responses carry the user id at most, never the user.
 */
export const createdByField = (description: string): Field => ({
  name: 'createdBy',
  label: 'Created by',
  type: 'relationship',
  relationTo: 'users',
  maxDepth: 0,
  access: {
    read: authenticatedField,
    // Set by `setCreatedBy` (a collection hook, so it runs after field access).
    create: () => false,
    update: adminsField,
  },
  admin: { position: 'sidebar', description },
});

/** Stamps `createdBy` on create (see `createdByField`); runs after field access. */
export const setCreatedBy: CollectionBeforeChangeHook = ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create') return data;
  const user = req.user;
  data.createdBy = user && user.collection === 'users' ? user.id : null;
  return data;
};
