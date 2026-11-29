// CSRF protection utilities
// Uses HMAC-SHA256 signed tokens via Web Crypto API

import { signPayload, verifyPayload } from './crypto.ts';

const CSRF_TOKEN_NAME = '__cms_csrf';
const CSRF_HEADER_NAME = 'X-CSRF-Token';
const TOKEN_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours
const CLOCK_SKEW_MS = 60_000; // 1 minute tolerance for clock drift

/**
 * The authenticated session a CSRF token is bound to.
 *
 * The auth `JwtPayload` satisfies this, so the verified payload can be passed
 * as-is. `iat` changes with each login, so a token issued to one login is not
 * accepted for a later one.
 */
export interface CsrfSession {
  /** Subject - the user ID */
  sub: string;
  /** When the session's JWT was issued (unix seconds) */
  iat: number;
}

/**
 * The string that is actually signed. The `csrf` prefix separates these
 * signatures from source tokens, which use the same secret. The session goes in
 * as JSON so no `sub` value can collide with another, or with `null`.
 */
function signedPayload(
  timestamp: string,
  randomPart: string,
  session: CsrfSession | null,
): string {
  const binding = JSON.stringify(session ? [session.sub, session.iat] : null);
  return `csrf.${timestamp}.${randomPart}.${binding}`;
}

/**
 * Generate a CSRF token
 * Token format: timestamp.randomPart.signature
 *
 * The signature also covers the session, which is not carried in the token:
 * validation re-derives it from the request.
 *
 * @param secret - HMAC secret for signing (should be at least 32 bytes of entropy)
 * @param session - Session to bind the token to, or `null` for a client that
 *   is not logged in (the login page)
 * @returns Signed CSRF token string
 *
 * @example
 * ```ts
 * const token = await generateCsrfToken(csrfSecret, jwtPayload);
 * // Include in form: <input type="hidden" name="__cms_csrf" value="${token}">
 * ```
 */
export async function generateCsrfToken(
  secret: string,
  session: CsrfSession | null,
): Promise<string> {
  if (!secret || secret.length < 32) {
    throw new Error('CSRF secret must be at least 32 characters');
  }

  const timestamp = Date.now().toString(36);
  const random = crypto.getRandomValues(new Uint8Array(16));
  const randomPart = Array.from(random)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const signature = await signPayload(
    signedPayload(timestamp, randomPart, session),
    secret,
  );

  return `${timestamp}.${randomPart}.${signature}`;
}

/**
 * Validate a CSRF token
 *
 * @param token - The token to validate
 * @param secret - HMAC secret used for signing
 * @param session - The current request's session, or `null` when the client
 *   is not logged in. A token issued for any other session, or for no session,
 *   is rejected.
 * @returns true if valid, false otherwise
 *
 * @example
 * ```ts
 * const isValid = await validateCsrfToken(formToken, csrfSecret, jwtPayload);
 * if (!isValid) {
 *   return new Response('Invalid CSRF token', { status: 403 });
 * }
 * ```
 */
export async function validateCsrfToken(
  token: string | null,
  secret: string,
  session: CsrfSession | null,
): Promise<boolean> {
  if (!token || !secret) return false;

  const parts = token.split('.');
  if (parts.length !== 3) return false;

  const [timestamp, randomPart, signature] = parts;
  if (!timestamp || !randomPart || !signature) return false;

  // Verify signature using timing-safe comparison
  const isValidSignature = await verifyPayload(
    signedPayload(timestamp, randomPart, session),
    signature,
    secret,
  );

  if (!isValidSignature) {
    return false;
  }

  // Check token age (not too old AND not in the future)
  const tokenTime = parseInt(timestamp, 36);
  const now = Date.now();

  if (
    isNaN(tokenTime) ||
    now - tokenTime > TOKEN_MAX_AGE_MS ||
    tokenTime > now + CLOCK_SKEW_MS
  ) {
    return false;
  }

  return true;
}

/**
 * Extract CSRF token from request header
 */
export function getCsrfTokenFromHeader(request: Request): string | null {
  return request.headers.get(CSRF_HEADER_NAME);
}

/**
 * Get CSRF token from parsed form data
 */
export function getCsrfTokenFromFormData(
  formData: Record<string, string | string[]>,
): string | null {
  const token = formData[CSRF_TOKEN_NAME];
  if (!token) return null;
  return Array.isArray(token) ? token[0] ?? null : token;
}

/**
 * Get the form field name for CSRF tokens
 */
export function getCsrfFieldName(): string {
  return CSRF_TOKEN_NAME;
}
