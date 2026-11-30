import type { Payload } from 'payload';

/** `req.context` flag: the only unauthenticated user creation allowed to set `admin`. */
export const SEED_FIRST_ADMIN_CONTEXT = 'seedFirstAdmin';

type Env = Record<string, string | undefined>;

/**
 * A loud warning when the first-admin variables can't work: FIRST_ADMIN_EMAIL without
 * FIRST_ADMIN_PASSWORD while password login is on seeds nobody, so an empty database would
 * have no admin. (Payload's own "create first user" form is disabled; see collections/Users.)
 */
export function firstAdminConfigWarning(
  env: Env,
  { passwordLogin }: { passwordLogin: boolean }
): string | null {
  const email = env.FIRST_ADMIN_EMAIL?.trim();
  if (email && passwordLogin && !env.FIRST_ADMIN_PASSWORD) {
    return `FIRST_ADMIN_EMAIL is set but FIRST_ADMIN_PASSWORD is not, and password login is on: no first admin will be created. Set FIRST_ADMIN_PASSWORD (or DISABLE_PASSWORD_LOGIN=true with Google sign-in configured).`;
  }
  return null;
}

/**
 * Creates the first admin from FIRST_ADMIN_EMAIL, only while the users collection is empty.
 *
 * - Password login on (default): a break-glass admin with FIRST_ADMIN_PASSWORD.
 * - Password login off (DISABLE_PASSWORD_LOGIN): an admin without a password; that person
 *   becomes admin by signing in with Google with that address (sign-in matches users by email).
 */
export async function seedFirstAdmin(
  payload: Payload,
  { passwordLogin = true }: { passwordLogin?: boolean } = {}
) {
  const email = process.env.FIRST_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.FIRST_ADMIN_PASSWORD;
  if (!email || (passwordLogin && !password)) return;

  const { totalDocs } = await payload.count({ collection: 'users' });
  if (totalDocs > 0) return;

  await payload.create({
    collection: 'users',
    data: passwordLogin
      ? { email, password, name: 'Admin', roles: ['admin'] }
      : { email, name: 'Admin', roles: ['admin'] },
    // Unauthenticated creations can't set `admin` (Users hook), except this one.
    context: { [SEED_FIRST_ADMIN_CONTEXT]: true },
  });
  payload.logger.info(
    passwordLogin
      ? `Created the first admin user (${email}).`
      : `Created the first admin user (${email}); password login is off, so sign in with Google as ${email}.`
  );
}
