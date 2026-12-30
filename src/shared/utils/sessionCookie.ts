import type { Request } from 'express';
import { constantTimeEqual, makeSignature } from 'better-auth/crypto';
import config from '../../config/index.ts';

const SESSION_COOKIE_RE =
  /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=([^;]+)/;

/**
 * Return the session token only when the Better Auth cookie carries a valid
 * HMAC signature. Unsigned/forged cookies must not get their own rate-limit
 * bucket, otherwise an unauthenticated caller can rotate fake cookies forever.
 */
export async function getVerifiedSessionToken(
  req: Request,
): Promise<string | null> {
  const cookieHeader = req.headers.cookie ?? '';
  const match = cookieHeader.match(SESSION_COOKIE_RE);
  if (!match?.[1]) return null;

  let value = match[1];
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the raw value if it is not URL-encoded.
  }

  const signatureStart = value.lastIndexOf('.');
  if (signatureStart < 1) return null;
  const signedValue = value.slice(0, signatureStart);
  const signature = value.slice(signatureStart + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) return null;

  try {
    const expected = await makeSignature(signedValue, config.betterAuthSecret);
    return constantTimeEqual(signature, expected) ? signedValue : null;
  } catch {
    return null;
  }
}
