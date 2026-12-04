type Env = Record<string, string | undefined>;

/**
 * Dev-mode schema push (Payload applies the config's schema to the database on startup and
 * records a `batch = -1` row in `payload_migrations`). Opt-in: only with PAYLOAD_DB_PUSH=true
 * (set in `.env` for local development), and never on Vercel or in CI, even with the flag.
 * Anything else (the production build, `payload run` scripts such as the content import
 * pointed at the production database, tests) uses migrations only: a push there would leave a
 * `batch = -1` row that makes the next `payload migrate` ask "you've run Payload in dev
 * mode…" and exit 0 without migrating.
 *
 * (Payload itself also never pushes when NODE_ENV=production or PAYLOAD_MIGRATING=true.)
 */
export function shouldPushSchema(env: Env = process.env): boolean {
  if (env.PAYLOAD_DB_PUSH?.trim().toLowerCase() !== 'true') return false;
  if (env.VERCEL || env.CI) return false;
  return env.NODE_ENV !== 'production';
}
