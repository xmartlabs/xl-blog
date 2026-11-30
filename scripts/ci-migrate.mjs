#!/usr/bin/env node
/**
 * First step of `npm run ci` (the Vercel build command): applies the database migrations, but
 * only where the build owns its database.
 *
 * - VERCEL_ENV=production: `payload migrate` against the production database.
 * - VERCEL_ENV=preview/development: skipped. Preview databases are Neon branches copied
 *   from production, so they already have production's schema; a pull request that changes
 *   the schema must apply its migration to its own Neon branch (README, "Database
 *   migrations"). Migrating from every preview build would also run unreviewed migrations
 *   against whatever DATABASE_URL the Preview environment has.
 * - Not on Vercel (local rehearsal, CI): migrates, as before.
 *
 * Migrations run before `next build`, and the live deployment keeps serving the old code
 * during and after the build (also when it fails): migrations must be backward compatible
 * (expand/contract, see AGENTS.md).
 *
 * Fails the build (instead of exiting 0 without migrating) if the database was ever
 * schema-pushed in dev mode: `payload migrate` then asks for confirmation, which a build
 * can't give.
 */
import { spawn } from 'node:child_process';

const env = process.env.VERCEL_ENV?.trim();

if (env && env !== 'production') {
  console.log(
    `[ci-migrate] VERCEL_ENV=${env}: skipping migrations (only production builds migrate; see README "Database migrations").`
  );
  process.exit(0);
}

console.log(
  `[ci-migrate] ${env ? 'Production build' : 'Not on Vercel'}: running payload migrate.`
);

const DEV_PUSH_PROMPT = "It looks like you've run Payload in dev mode";
let sawDevPushPrompt = false;

const child = spawn('npx', ['payload', 'migrate'], {
  env: {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--no-deprecation']
      .filter(Boolean)
      .join(' '),
  },
  // No stdin: a confirmation prompt can't wait forever.
  stdio: ['ignore', 'pipe', 'pipe'],
});

for (const [stream, out] of [
  [child.stdout, process.stdout],
  [child.stderr, process.stderr],
]) {
  stream.on('data', (chunk) => {
    if (String(chunk).includes(DEV_PUSH_PROMPT)) sawDevPushPrompt = true;
    out.write(chunk);
  });
}

child.on('close', (code) => {
  if (sawDevPushPrompt) {
    console.error(
      '\n[ci-migrate] The database was schema-pushed in dev mode (a `batch = -1` row in payload_migrations), so no migration ran. Fix the database (see README "Database migrations") and redeploy.'
    );
    process.exit(1);
  }
  process.exit(code ?? 1);
});
