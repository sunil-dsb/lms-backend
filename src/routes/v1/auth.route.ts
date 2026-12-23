import express, { type Request, type Router } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import crypto from 'node:crypto';
import { getVerifiedSessionToken } from '../../shared/utils/sessionCookie.ts';
import {
  me,
  login,
  setPassword,
  lookupInvite,
  verifyInvite,
  forgotPassword,
  resetPasswordWithOtp,
  completeProfile,
} from '../../controllers/v1/auth.controller.ts';
import { createLimiter } from '../../shared/middleware/rateLimit.middleware.ts';

import { validate } from '../../shared/middleware/validate.ts';
import {
  setPasswordSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordWithOtpSchema,
  completeProfileSchema,
} from '../../shared/validations/auth.schema.ts';

const authRoute: Router = express.Router();

/**
 * /me is called by both the browser and the Next.js server on every layout
 * render. Keying by the session cookie avoids putting every SSR user behind
 * the frontend server's single egress IP. Unauthenticated calls still fall
 * back to the client IP.
 */
async function meRateLimitKey(req: Request): Promise<string> {
  const sessionToken = await getVerifiedSessionToken(req);
  if (sessionToken) {
    return `session:${crypto.createHash('sha256').update(sessionToken).digest('hex')}`;
  }
  return `ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;
}

authRoute.get(
  '/me',
  createLimiter({
    limit: 600,
    keyGenerator: meRateLimitKey,
    message: 'Too many session checks, please try again in 15 minutes.',
  }),
  me,
);
authRoute.post(
  '/login',
  createLimiter({
    limit: 10,
    skipSuccessfulRequests: true,
    message: 'Too many sign in attempts, please try again in 15 minutes.',
  }),
  validate(loginSchema),
  login,
);
authRoute.post(
  '/set-password',
  createLimiter({
    limit: 5,
    message: 'Too many attempts, please try again in 15 minutes.',
  }),
  validate(setPasswordSchema),
  setPassword,
);

authRoute.post(
  '/complete-profile',
  createLimiter({
    limit: 5,
    message: 'Too many attempts, please try again in 15 minutes.',
  }),
  validate(completeProfileSchema),
  completeProfile,
);

authRoute.get('/invites/lookup/:token', lookupInvite);
authRoute.get('/invites/:lang/:token', verifyInvite);

// OTP-based password reset flow (2 steps)
authRoute.post(
  '/password/forget',
  createLimiter({
    limit: 5,
    message:
      'Too many password reset requests, please try again in 15 minutes.',
  }),
  validate(forgotPasswordSchema),
  forgotPassword,
);
authRoute.post(
  '/password/reset',
  createLimiter({
    limit: 5,
    message:
      'Too many password reset attempts, please try again in 15 minutes.',
  }),
  validate(resetPasswordWithOtpSchema),
  resetPasswordWithOtp,
);

export default authRoute;
