/**
 * The site's public origin. Plain JS so next.config.mjs can use it too (the config can't
 * import TypeScript); typed with JSDoc.
 *
 * @typedef {Record<string, string | undefined>} Env
 */

/**
 * On Vercel without NEXT_PUBLIC_SERVER_URL: the production domain, or the branch URL on
 * preview deployments (stable per branch, unlike the per-deployment URL). Google only accepts
 * redirect URIs registered in the OAuth client, so sign-in works on the hosts registered there.
 * @param {Env} env
 * @returns {string}
 */
export const vercelURL = (env) => {
  const host =
    env.VERCEL_ENV === 'production'
      ? env.VERCEL_PROJECT_PRODUCTION_URL
      : env.VERCEL_BRANCH_URL || env.VERCEL_URL;
  return host?.trim() ? `https://${host.trim()}` : '';
};

/**
 * NEXT_PUBLIC_SERVER_URL, else the Vercel URL, else http://localhost:3000 outside production;
 * without a trailing slash. Empty when none applies.
 *
 * Read through the `env` object (not `process.env.NEXT_PUBLIC_…` literally) so Next doesn't
 * inline the build-time value: the e2e server runs the same build on another port.
 * @param {Env} [env]
 * @returns {string}
 */
export function resolveServerURL(env = process.env) {
  return (
    env.NEXT_PUBLIC_SERVER_URL?.trim() ||
    vercelURL(env) ||
    (env.NODE_ENV !== 'production' ? 'http://localhost:3000' : '')
  ).replace(/\/+$/, '');
}

/**
 * Origins allowed to use the login cookie for requests that carry an `Origin` header
 * (Payload's `csrf` list): the site URL, every Vercel URL of the deployment (production
 * domain, branch URL, per-deployment URL), and localhost outside production. Requests without
 * `Origin` (navigations, cron with a Bearer header) are judged by `Sec-Fetch-Site` instead.
 * @param {Env} [env]
 * @returns {string[]}
 */
export function allowedOrigins(env = process.env) {
  /** @type {Set<string>} */
  const origins = new Set();
  /** @param {string | undefined} value */
  const add = (value) => {
    if (!value?.trim()) return;
    try {
      const url = new URL(value.trim());
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        origins.add(url.origin);
      }
    } catch {
      // Not a URL: ignore.
    }
  };
  add(resolveServerURL(env));
  for (const host of [
    env.VERCEL_PROJECT_PRODUCTION_URL,
    env.VERCEL_BRANCH_URL,
    env.VERCEL_URL,
  ]) {
    if (host?.trim()) add(`https://${host.trim()}`);
  }
  if (env.NODE_ENV !== 'production') {
    add('http://localhost:3000');
    add('http://127.0.0.1:3000');
  }
  return [...origins];
}
