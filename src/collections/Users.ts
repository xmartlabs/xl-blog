import { Forbidden } from 'payload';
import type {
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  Endpoint,
} from 'payload';

import {
  admins,
  adminsField,
  adminsOrSelf,
  authenticated,
  isAdminUser,
} from '../access';
import { authCookieOptions } from '../auth/cookies';
import { LOCK_TIME_MS, MAX_LOGIN_ATTEMPTS } from '../auth/password-login';
import { SEED_FIRST_ADMIN_CONTEXT } from '../auth/seedFirstAdmin';

/**
 * Editors sign in with Google only: they can't give themselves a password or change their
 * email (the Google identity). Admins can, e.g. for the break-glass account.
 */
const editorsKeepGoogleIdentity: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update' || !req.user || isAdminUser(req.user)) return data;
  const changesEmail =
    typeof data.email === 'string' &&
    data.email.toLowerCase() !== String(originalDoc?.email ?? '').toLowerCase();
  if (data.password || changesEmail) throw new Forbidden(req.t);
  return data;
};

/**
 * Only the server's own code may create an admin without being signed in as one: the Local API
 * (scripts, the import, tests) and the first-admin seed (`seedFirstAdmin` context). A user
 * created through an endpoint by an anonymous request (Google sign-in, or Payload's
 * first-register form) is never an admin, whatever the request says.
 */
const noAnonymousAdmins: CollectionBeforeChangeHook = ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create' || req.user) return data;
  if (req.payloadAPI === 'local' || req.context?.[SEED_FIRST_ADMIN_CONTEXT]) {
    return data;
  }
  const roles = Array.isArray(data.roles)
    ? data.roles.filter((role: unknown) => role !== 'admin')
    : [];
  data.roles = roles.length ? roles : ['editor'];
  return data;
};

/**
 * Password resets are for the break-glass admin only. Editors sign in with Google; a reset
 * link would let them (or a former employee, after their Google account is gone) set a
 * password and keep access.
 *
 * - forgot-password for anyone but an admin: the request "succeeds" as usual (so it doesn't
 *   reveal which emails exist or their role) but no email is sent. With password login off
 *   (DISABLE_PASSWORD_LOGIN), Payload refuses forgot/reset password for everyone already.
 * - reset-password with a valid token of a non-admin (e.g. issued before this rule): refused.
 * Admins can still set any user's password from Users (e.g. reset the break-glass account).
 */
const passwordResetsForAdminsOnly: CollectionBeforeOperationHook = async ({
  args,
  operation,
  req,
}) => {
  if (operation === 'forgotPassword') {
    const email =
      typeof args.data?.email === 'string'
        ? args.data.email.toLowerCase().trim()
        : '';
    const target = email
      ? await req.payload.db.findOne({
          collection: 'users',
          where: { email: { equals: email } },
          req,
        })
      : null;
    if (!isAdminUser(target as never)) return { ...args, disableEmail: true };
  }
  if (operation === 'resetPassword') {
    const token = args.data?.token;
    const target =
      typeof token === 'string' && token
        ? await req.payload.db.findOne({
            collection: 'users',
            where: { resetPasswordToken: { equals: token } },
            req,
          })
        : null;
    if (target && !isAdminUser(target as never)) throw new Forbidden(req.t);
  }
  return args;
};

/**
 * Payload's "create first user" endpoint (anyone can POST it while the users table is empty)
 * is replaced: the first admin comes from FIRST_ADMIN_EMAIL (`seedFirstAdmin`), so an empty
 * production database can't be claimed by whoever finds it first. Custom endpoints take
 * precedence over Payload's own at the same path.
 */
const firstRegisterDisabled: Endpoint = {
  path: '/first-register',
  method: 'post',
  handler: () =>
    Response.json(
      {
        errors: [
          {
            message:
              'Creating the first user here is disabled. The first admin is created from FIRST_ADMIN_EMAIL on startup.',
          },
        ],
      },
      { status: 403 }
    ),
};

export const Users: CollectionConfig = {
  slug: 'users',
  admin: {
    useAsTitle: 'email',
    defaultColumns: ['email', 'name', 'roles', 'author'],
    listSearchableFields: ['email', 'name'],
    description:
      'People who can sign in. A user is created on their first Google sign-in, as an editor.',
  },
  auth: {
    // Server-side sessions: logging out or deleting a user revokes its tokens.
    useSessions: true,
    tokenExpiration: 60 * 60 * 24 * 7,
    // Password login (the break-glass admin): lock the account after 5 wrong passwords for
    // 10 minutes. DISABLE_PASSWORD_LOGIN turns password login off (payload.config.ts).
    maxLoginAttempts: MAX_LOGIN_ATTEMPTS,
    lockTime: LOCK_TIME_MS,
    // payload-token cookie: Secure on https, SameSite=Lax (src/auth/cookies.ts). Used by
    // password login and by Google sign-in (payload-oauth2's generatePayloadCookie).
    cookies: authCookieOptions(),
  },
  hooks: {
    beforeOperation: [passwordResetsForAdminsOnly],
    beforeChange: [editorsKeepGoogleIdentity, noAnonymousAdmins],
  },
  endpoints: [firstRegisterDisabled],
  access: {
    // Any signed-in user can use the admin panel.
    admin: ({ req: { user } }) => Boolean(user),
    // Accounts are created by Google sign-in (or by an admin), never by self sign-up.
    create: admins,
    // Editors see the other users too: the "<user> is editing this post" lock notice needs it.
    read: authenticated,
    update: adminsOrSelf,
    delete: admins,
    // Unlocking an account locked by wrong passwords (POST /api/users/unlock) is for admins
    // only. Payload's default lets any signed-in user unlock any account, e.g. the
    // break-glass admin while someone is guessing its password.
    unlock: admins,
  },
  fields: [
    {
      name: 'name',
      type: 'text',
      admin: {
        description: 'Filled from the Google account on the first sign-in.',
      },
    },
    {
      // Not linked automatically on Google sign-in (an author with the same name may be a
      // different person); admins set it. Editors edit the posts with this author.
      name: 'author',
      type: 'relationship',
      relationTo: 'authors',
      access: {
        create: adminsField,
        update: adminsField,
      },
      admin: {
        position: 'sidebar',
        description:
          'This person’s author profile. Editors can edit the posts with this author, so set it before assigning them posts. Set by admins.',
      },
    },
    {
      // Google account id, set by Google sign-in. Declared here (payload-oauth2 adds it only
      // when Google is enabled) so the database schema doesn't depend on env vars.
      name: 'sub',
      type: 'text',
      index: true,
      access: { update: () => false },
      admin: {
        readOnly: true,
        position: 'sidebar',
        description: 'Google account id',
      },
    },
    {
      name: 'roles',
      type: 'select',
      hasMany: true,
      required: true,
      defaultValue: ['editor'],
      saveToJWT: true,
      options: [
        { label: 'Admin', value: 'admin' },
        { label: 'Editor', value: 'editor' },
      ],
      access: {
        // Only admins can promote or demote users.
        create: adminsField,
        update: adminsField,
      },
      admin: {
        position: 'sidebar',
        description:
          'Editors edit the posts whose author is linked to them (the Author field) and save drafts, upload media and edit the files they uploaded, and change their own name. Admins create posts and authors, edit everything, publish, unpublish and schedule posts, manage users, roles and categories, and delete content.',
      },
    },
  ],
};
