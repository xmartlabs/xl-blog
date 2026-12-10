import type { Access, FieldAccess, PayloadRequest, Where } from 'payload';

import { authorIdOfUser } from '../lib/default-author';

type MaybeUser = PayloadRequest['user'];

export const hasRole = (user: MaybeUser, role: 'admin' | 'editor') =>
  Boolean(
    user &&
    'roles' in user &&
    Array.isArray(user.roles) &&
    user.roles.includes(role)
  );

export const isAdminUser = (user: MaybeUser) => hasRole(user, 'admin');

/** Any signed-in user (editors and admins). */
export const authenticated: Access = ({ req: { user } }) => Boolean(user);

export const admins: Access = ({ req: { user } }) => isAdminUser(user);

export const adminsField: FieldAccess = ({ req: { user } }) =>
  isAdminUser(user);

export const anyone: Access = () => true;

/** Admins can touch any user; everyone else only themselves. */
export const adminsOrSelf: Access = ({ req: { user } }) => {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  return { id: { equals: user.id } };
};

/** Signed-in users see drafts; the public only sees published documents. */
export const authenticatedOrPublished: Access = ({ req: { user } }) => {
  if (user) return true;
  return { _status: { equals: 'published' } };
};

/** Signed-in users only (field-level). */
export const authenticatedField: FieldAccess = ({ req: { user } }) =>
  Boolean(user);

/**
 * Update access by ownership. Admins: every document. Other signed-in users: the documents
 * they created (`createdBy`), plus, with `linkedAuthorPath`, those whose `linkedAuthorPath`
 * is the author an admin linked to the user (`users.author`; never derived from Google data).
 * Returned as a Where query, so the admin shows other documents read-only.
 */
export const adminsOrOwner =
  (linkedAuthorPath?: string): Access =>
  ({ req: { user } }) => {
    if (!user) return false;
    if (isAdminUser(user)) return true;
    const created: Where = { createdBy: { equals: user.id } };
    const authorId = linkedAuthorPath ? authorIdOfUser(user) : undefined;
    if (!linkedAuthorPath || authorId === undefined) return created;
    return { or: [created, { [linkedAuthorPath]: { equals: authorId } }] };
  };
