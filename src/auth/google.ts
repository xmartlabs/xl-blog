import crypto from 'node:crypto';

import { jwtVerify } from 'jose';
import { OAuth2Plugin } from 'payload-oauth2';
import type { PluginTypes } from 'payload-oauth2';
import { extractJWT, parseCookies } from 'payload';
import type {
  AuthStrategy,
  CollectionConfig,
  Config,
  Endpoint,
  PayloadRequest,
  Plugin,
} from 'payload';

import { safeInternalPath } from '../lib/redirects';
import { resolveServerURL } from '../lib/server-url.mjs';

/**
 * "Sign in with Google" for the admin panel, restricted to one Google Workspace domain.
 *
 * Flow: /api/users/oauth/google[?redirect=/admin/…] (our authorize endpoint: state, PKCE
 *   verifier and return-path cookies + `hd` hint) → Google → /api/users/oauth/google/callback
 *   (payload-oauth2: state check, code exchange with the PKCE verifier, `getUserInfo` below,
 *   find-or-create the user by email, Payload session cookie; our wrapper expires the flow
 *   cookies) → the sanitized return path (default /admin).
 *
 * The domain rule lives in `checkGoogleIdentity`. Google's `hd` claim is only present for
 * Workspace accounts, so a personal Gmail (or any other domain) is rejected even if the
 * `hd=` authorize parameter (a UX hint that users can strip) is bypassed.
 */

export const GOOGLE_STRATEGY = 'google';
export const AUTH_COLLECTION = 'users';
export const AUTHORIZE_PATH = '/oauth/google';
export const CALLBACK_PATH = '/oauth/google/callback';
export const GOOGLE_LOGIN_HREF = `/api/${AUTH_COLLECTION}${AUTHORIZE_PATH}`;
export const LOGIN_ERROR_REDIRECT = '/admin/login?error=google';

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** OIDC userinfo: unlike the v3 endpoint, it includes `hd` and `email_verified`. */
export const GOOGLE_USERINFO_URL =
  'https://openidconnect.googleapis.com/v1/userinfo';
const SCOPES = ['openid', 'email', 'profile'];
export const STATE_COOKIE = 'xl-google-oauth-state';
/** Name fixed by payload-oauth2's `defaultGetToken`, which sends it as `code_verifier`. */
export const PKCE_COOKIE = 'pkce_verifier';
export const REDIRECT_COOKIE = 'xl-google-oauth-redirect';
const FLOW_COOKIES = [STATE_COOKIE, PKCE_COOKIE, REDIRECT_COOKIE];
/** Covers the authorize endpoint and its `/callback`, nothing else. */
const FLOW_COOKIE_PATH = `/api/${AUTH_COLLECTION}${AUTHORIZE_PATH}`;
const FLOW_MAX_AGE = 10 * 60;
export const DEFAULT_SUCCESS_REDIRECT = '/admin';

/** Claims returned by Google's OIDC userinfo endpoint (or ID token). */
export interface GoogleIdentity {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
  name?: unknown;
  [claim: string]: unknown;
}

export type IdentityCheck =
  | { ok: true; email: string; sub: string; name?: string }
  | { ok: false; reason: string };

/**
 * Accepts only verified emails of the given Google Workspace domain:
 * `email_verified === true`, `hd === allowedDomain` and the email ends with `@allowedDomain`
 * (domain comparisons are case-insensitive). Returns the normalized (lower-case) email.
 */
export function checkGoogleIdentity(
  info: GoogleIdentity | null | undefined,
  allowedDomain: string | null | undefined
): IdentityCheck {
  const domain = (allowedDomain ?? '').trim().toLowerCase();
  if (!domain) return { ok: false, reason: 'No allowed domain configured' };
  if (!info || typeof info !== 'object') {
    return { ok: false, reason: 'No user info' };
  }
  if (info.email_verified !== true) {
    return { ok: false, reason: 'Email is not verified' };
  }
  if (typeof info.hd !== 'string' || info.hd.toLowerCase() !== domain) {
    return { ok: false, reason: `Not a ${domain} Google Workspace account` };
  }
  if (typeof info.email !== 'string') {
    return { ok: false, reason: 'No email' };
  }
  const email = info.email.trim().toLowerCase();
  if (
    !email.endsWith(`@${domain}`) ||
    email.indexOf('@') !== email.lastIndexOf('@')
  ) {
    return { ok: false, reason: `Email is not an @${domain} address` };
  }
  if (typeof info.sub !== 'string' || !info.sub) {
    return { ok: false, reason: 'No subject' };
  }
  const name =
    typeof info.name === 'string' && info.name.trim()
      ? info.name.trim()
      : undefined;
  return { ok: true, email, sub: info.sub, name };
}

export interface GoogleAuthSettings {
  clientId: string;
  clientSecret: string;
  allowedDomain: string;
  serverURL: string;
}

/**
 * Reads the Google settings from the environment. Returns null (Google sign-in disabled,
 * no login button) unless the client id, secret, allowed domain and server URL are all set.
 */
export function getGoogleAuthSettings(
  env: Record<string, string | undefined> = process.env
): GoogleAuthSettings | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const allowedDomain = env.GOOGLE_ALLOWED_DOMAIN?.trim().toLowerCase();
  // NEXT_PUBLIC_SERVER_URL, else the Vercel production domain / branch URL (only the hosts
  // registered in the Google OAuth client work), else localhost outside production.
  const serverURL = resolveServerURL(env);
  if (!clientId || !clientSecret || !allowedDomain || !serverURL) return null;
  return { clientId, clientSecret, allowedDomain, serverURL };
}

export const isGoogleAuthEnabled = () => getGoogleAuthSettings() !== null;

const callbackUrl = (settings: GoogleAuthSettings) =>
  `${settings.serverURL}/api/${AUTH_COLLECTION}${CALLBACK_PATH}`;

/** PKCE (RFC 7636, S256): 32 random bytes as base64url, and its SHA-256 as the challenge. */
export const createPkcePair = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto
    .createHash('sha256')
    .update(verifier)
    .digest('base64url');
  return { verifier, challenge };
};

const flowCookie = (
  settings: GoogleAuthSettings,
  name: string,
  value: string,
  maxAge: number
) => {
  const secure = settings.serverURL.startsWith('https://') ? '; Secure' : '';
  return `${name}=${value}; Path=${FLOW_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
};

/**
 * Our own authorize endpoint (payload-oauth2 keeps an endpoint that already exists at the
 * same path). Compared to the plugin's, it adds a CSRF `state` bound to a short-lived
 * HttpOnly cookie, PKCE, Google's `hd` hint, the account chooser, and the page to return to
 * after signing in (`?redirect=`, as on Payload's login page; sanitized to a same-site path).
 */
export const createAuthorizeEndpoint = (
  settings: GoogleAuthSettings
): Endpoint => ({
  method: 'get',
  path: AUTHORIZE_PATH,
  handler: async (req) => {
    const state = crypto.randomBytes(32).toString('base64url');
    const { verifier, challenge } = createPkcePair();
    const returnTo = safeInternalPath(
      req?.searchParams?.get('redirect'),
      DEFAULT_SUCCESS_REDIRECT
    );
    const url = new URL(GOOGLE_AUTHORIZE_URL);
    url.searchParams.set('client_id', settings.clientId);
    url.searchParams.set('redirect_uri', callbackUrl(settings));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SCOPES.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('hd', settings.allowedDomain);
    url.searchParams.set('prompt', 'select_account');
    const headers = new Headers({ Location: url.toString() });
    headers.append(
      'Set-Cookie',
      flowCookie(settings, STATE_COOKIE, state, FLOW_MAX_AGE)
    );
    headers.append(
      'Set-Cookie',
      flowCookie(settings, PKCE_COOKIE, verifier, FLOW_MAX_AGE)
    );
    headers.append(
      'Set-Cookie',
      flowCookie(
        settings,
        REDIRECT_COOKIE,
        encodeURIComponent(returnTo),
        FLOW_MAX_AGE
      )
    );
    return new Response(null, { status: 302, headers });
  },
});

/** The page to land on after a successful sign-in: the sanitized return-path cookie. */
export const successRedirect = (req: PayloadRequest) => {
  const raw = parseCookies(req.headers).get(REDIRECT_COOKIE);
  let decoded: string | undefined;
  try {
    decoded = raw ? decodeURIComponent(raw) : undefined;
  } catch {
    decoded = undefined;
  }
  return safeInternalPath(decoded, DEFAULT_SUCCESS_REDIRECT);
};

/**
 * Wraps payload-oauth2's callback handler so every outcome (success or failure redirect)
 * expires the one-time state, PKCE verifier and return-path cookies.
 */
export const withExpiredFlowCookies =
  (
    settings: GoogleAuthSettings,
    handler: Endpoint['handler']
  ): Endpoint['handler'] =>
  async (req) => {
    const response = await handler(req);
    const headers = new Headers(response.headers);
    for (const name of FLOW_COOKIES) {
      headers.append('Set-Cookie', flowCookie(settings, name, '', 0));
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

const safeEqual = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

/** Validates `state` against the cookie, then returns the authorization code. */
export const extractCallbackCode = async (
  req: PayloadRequest
): Promise<string> => {
  const params = req.searchParams ?? new URLSearchParams();
  const providerError = params.get('error');
  if (providerError)
    throw new Error(`Google returned an error: ${providerError}`);
  const state = params.get('state');
  const expected = parseCookies(req.headers).get(STATE_COOKIE);
  if (!state || !expected || !safeEqual(state, expected)) {
    throw new Error('Invalid OAuth state');
  }
  const code = params.get('code');
  if (!code) throw new Error('No authorization code');
  return code;
};

/**
 * Fetches the OIDC user info, applies the domain rule and returns the fields stored on the
 * user. payload-oauth2 then finds the user by email and updates it, or creates it (with a
 * random password and the default `editor` role, since `roles` is never returned here).
 * An existing user's name is not overwritten, so admins can edit it.
 */
export const createGetUserInfo =
  (settings: GoogleAuthSettings, fetchImpl: typeof fetch = fetch) =>
  async (accessToken: string, req: PayloadRequest) => {
    const response = await fetchImpl(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(`Google userinfo request failed: ${response.status}`);
    }
    const identity = (await response.json()) as GoogleIdentity;
    const check = checkGoogleIdentity(identity, settings.allowedDomain);
    if (!check.ok) {
      req.payload.logger.warn(`Google sign-in rejected: ${check.reason}`);
      throw new Error(`Google sign-in rejected: ${check.reason}`);
    }

    const existing = await req.payload.find({
      collection: AUTH_COLLECTION,
      where: { email: { equals: check.email } },
      limit: 1,
      depth: 0,
      req,
    });
    const user = existing.docs[0] as { name?: string | null } | undefined;

    const data: Record<string, unknown> = {
      email: check.email,
      sub: check.sub,
    };
    if (check.name && !user?.name) data.name = check.name;
    return data;
  };

export const googlePluginOptions = (
  settings: GoogleAuthSettings | null
): PluginTypes => ({
  enabled: settings !== null,
  strategyName: GOOGLE_STRATEGY,
  authCollection: AUTH_COLLECTION,
  useEmailAsIdentity: true,
  serverURL: settings?.serverURL ?? '',
  clientId: settings?.clientId ?? '',
  clientSecret: settings?.clientSecret ?? '',
  tokenEndpoint: GOOGLE_TOKEN_URL,
  // Unused (we serve the authorize endpoint ourselves) but kept accurate.
  providerAuthorizationUrl: GOOGLE_AUTHORIZE_URL,
  scopes: SCOPES,
  // Our authorize endpoint sets the `pkce_verifier` cookie; with this flag the plugin's
  // token request sends it as `code_verifier`.
  pkceEnabled: true,
  authorizePath: AUTHORIZE_PATH,
  callbackPath: CALLBACK_PATH,
  onUserNotFoundBehavior: 'create',
  callbackExtractToken: extractCallbackCode,
  getUserInfo: settings
    ? createGetUserInfo(settings)
    : async () => {
        throw new Error('Google sign-in is not configured');
      },
  successRedirect,
  failureRedirect: () => LOGIN_ERROR_REDIRECT,
});

/** payload-oauth2's rule: Payload sessions are used while the local (password) strategy is on. */
const usesPayloadSessions = (config: CollectionConfig) =>
  typeof config.auth === 'object' &&
  config.auth.useSessions === true &&
  !config.auth.disableLocalStrategy;

/**
 * The `google` auth strategy (verifies the login token of a Google sign-in on each request).
 *
 * Replaces payload-oauth2's: with password login off (DISABLE_PASSWORD_LOGIN, no Payload
 * sessions) that one looks the user up by the token's email and, when there is none, creates
 * it from the token's claims, roles included. So a deleted user (e.g. an offboarded admin)
 * came back on their next request with their old token. This one never creates users: the
 * token must belong to an existing user (same id and email), otherwise it's ignored. Tokens
 * with a session id (`sid`, issued before password login was turned off) are ignored too.
 * With sessions on, the plugin's strategy (which checks the session id and never creates) is
 * used as is.
 */
export const createGoogleAuthStrategy = (
  pluginStrategy: AuthStrategy | undefined,
  { usesSessions = usesPayloadSessions } = {}
): AuthStrategy => ({
  name: GOOGLE_STRATEGY,
  authenticate: async (args) => {
    const { headers, payload } = args;
    const collection = payload.collections[AUTH_COLLECTION]?.config;
    if (!collection) return { user: null };
    if (usesSessions(collection)) {
      return pluginStrategy
        ? pluginStrategy.authenticate(args)
        : { user: null };
    }
    try {
      const token = extractJWT({ headers, payload });
      if (!token) return { user: null };
      let claims: Record<string, unknown>;
      try {
        ({ payload: claims } = await jwtVerify(
          token,
          new TextEncoder().encode(payload.secret),
          { algorithms: ['HS256'] }
        ));
      } catch {
        return { user: null };
      }
      if (
        claims.collection !== undefined &&
        claims.collection !== AUTH_COLLECTION
      )
        return { user: null };
      // Tokens issued without sessions (Google sign-in with password login off) carry no
      // `sid`. One with a `sid` was issued while sessions were on (password login, or Google
      // sign-in before DISABLE_PASSWORD_LOGIN): logging out can no longer revoke it, so it
      // stops working after the switch.
      if (claims.sid !== undefined) return { user: null };
      const id = claims.id;
      const email = claims.email;
      if (
        (typeof id !== 'string' && typeof id !== 'number') ||
        typeof email !== 'string'
      ) {
        return { user: null };
      }
      const user = await payload.findByID({
        collection: AUTH_COLLECTION,
        id,
        depth: typeof collection.auth === 'object' ? collection.auth.depth : 0,
        disableErrors: true,
        overrideAccess: true,
      });
      if (
        !user ||
        String((user as { email?: unknown }).email ?? '').toLowerCase() !==
          email.toLowerCase()
      ) {
        return { user: null };
      }
      return {
        user: {
          ...user,
          collection: AUTH_COLLECTION,
          _strategy: GOOGLE_STRATEGY,
        } as never,
      };
    } catch (error) {
      payload.logger.error({ err: error }, 'Google auth strategy failed');
      return { user: null };
    }
  },
});

/** Swaps payload-oauth2's `google` strategy for `createGoogleAuthStrategy`. */
export const withSafeGoogleStrategy = (
  collection: CollectionConfig
): CollectionConfig => {
  if (typeof collection.auth !== 'object') return collection;
  const strategies = collection.auth.strategies ?? [];
  const pluginStrategy = strategies.find((s) => s.name === GOOGLE_STRATEGY);
  return {
    ...collection,
    auth: {
      ...collection.auth,
      strategies: [
        ...strategies.filter((s) => s.name !== GOOGLE_STRATEGY),
        createGoogleAuthStrategy(pluginStrategy),
      ],
    },
  };
};

/**
 * Payload plugin: Google sign-in on the `users` collection. A no-op (fail closed: no
 * endpoints, no strategy, no button) unless every Google setting is present.
 */
export const googleAuthPlugin =
  (settings: GoogleAuthSettings | null = getGoogleAuthSettings()): Plugin =>
  async (incoming: Config) => {
    if (!settings) return incoming;
    const config: Config = {
      ...incoming,
      collections: incoming.collections?.map((collection) =>
        collection.slug === AUTH_COLLECTION
          ? {
              ...collection,
              endpoints: [
                ...(collection.endpoints || []),
                createAuthorizeEndpoint(settings),
              ],
            }
          : collection
      ),
    };
    const withPlugin = await OAuth2Plugin(googlePluginOptions(settings))(
      config
    );
    return {
      ...withPlugin,
      collections: withPlugin.collections?.map((collection) =>
        collection.slug === AUTH_COLLECTION
          ? {
              ...withSafeGoogleStrategy(collection),
              endpoints: (collection.endpoints || []).map((endpoint) =>
                endpoint.path === CALLBACK_PATH
                  ? {
                      ...endpoint,
                      handler: withExpiredFlowCookies(
                        settings,
                        endpoint.handler
                      ),
                    }
                  : endpoint
              ),
            }
          : collection
      ),
    };
  };
