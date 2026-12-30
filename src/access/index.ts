import type { Access, FieldAccess, PayloadRequest } from 'payload';

import { authorIdOfUser } from '../lib/linked-author';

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
 * Update access for the documents a user created (`createdBy`; media). Admins: every
 * document. Returned as a Where query, so the admin shows other documents read-only.
 */
export const adminsOrCreator: Access = ({ req: { user } }) => {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  return { createdBy: { equals: user.id } };
};

/**
 * Update access for the documents whose `path` (a relationship to authors) is the author an
 * admin linked to the user (`users.author`; never derived from Google data). Admins: every
 * document. A user with no linked author gets none. Returned as a Where query, so the admin
 * shows other documents read-only.
 */
export const adminsOrLinkedAuthor =
  (path: string): Access =>
  ({ req: { user } }) => {
    if (!user) return false;
    if (isAdminUser(user)) return true;
    const authorId = authorIdOfUser(user);
    if (authorId === undefined) return false;
    return { [path]: { equals: authorId } };
  };
