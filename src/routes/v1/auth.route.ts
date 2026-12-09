import express, { type Router } from 'express';
import {
  me,
  login,
  setPassword,
  signUp,
  verifyInvite,
  forgotPassword,
  resetPasswordWithOtp,
  completeProfile,
} from '../../controllers/v1/auth.controller.ts';
import { createLimiter } from '../../shared/middleware/rateLimit.middleware.ts';

import { validate } from '../../shared/middleware/validate.ts';
import {
  setPasswordSchema,
  signUpSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordWithOtpSchema,
  completeProfileSchema,
} from '../../shared/validations/auth.schema.ts';

const authRoute: Router = express.Router();

authRoute.get('/me', me);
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

authRoute.post('/sign-up', validate(signUpSchema), signUp);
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
