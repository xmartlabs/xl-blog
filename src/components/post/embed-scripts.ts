import { EMBEDS } from '../../lib/csp.mjs';
import { isAllowedEmbedUrl } from '../../lib/safe-url';

/**
 * `src` of every external `<script>` in an HTML string (shared by server and client), limited
 * to the embed hosts the sanitizer allows (Twitter/X, Instagram). The body is already
 * sanitized; this keeps EmbedScripts from loading anything else even if it weren't.
 */
export const externalScriptSources = (html: string) =>
  [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)]
    .map((m) => m[1].replace(/&amp;/g, '&'))
    .filter((src) => isAllowedEmbedUrl(src, EMBEDS.script));
