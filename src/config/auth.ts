import { betterAuth } from 'better-auth';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import bcrypt from 'bcryptjs';
import { magicLink, bearer } from 'better-auth/plugins';
import { emailOTP } from 'better-auth/plugins/email-otp';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { db } from '../db/client.ts';
import config from '../config/index.ts';
import { logger } from './logger.ts';
import {
  user,
  session,
  account,
  verification,
  employees,
} from '../db/index.ts';
import { eq } from 'drizzle-orm';
import { sendEmail } from '../shared/utils/EmailClient.ts';
import { passwordResetTemplate } from '../templates/emails/auth/password-reset.template.ts';

/**
 * Better Auth instance.
 *
 * - Owns: user/session/account/verification tables, session rotation,
 *   sliding expiry, HttpOnly cookies, bcrypt password hashing.
 * - Does NOT own: employees (LMS-specific), invites (5-digit code flow),
 *   rate-limiting (we wrap it externally), employee deactivation (we delete
 *   session rows directly).
 *
 * Required env: BETTER_AUTH_SECRET (32+ random bytes).
 *   Generate one with: openssl rand -base64 48
 */
export const magicLinkUrls = new Map<string, string>();

const isProd = config.env === 'production';

export const auth = betterAuth({
  baseURL: config.betterAuthUrl,
  // 1. Drizzle adapter — points at the existing Postgres pool in db/client.ts.
  //    Tables are referenced via the schema barrel so we don't depend on
  //    auth-schema.ts being imported directly elsewhere.
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: { user, session, account, verification },
  }),

  // 2. Email + password provider — the only credential type we use.
  //    Email is a synthetic `<employeeId>@lms.internal` and never sent anywhere,
  //    so email verification stays disabled.
  plugins: [
    bearer(),
    magicLink({
      expiresIn: 60 * 60 * 24,
      sendMagicLink: async ({ email, url }) => {
        // Find employee to get name and languagePref
        const [emp] = await db
          .select()
          .from(employees)
          .where(eq(employees.email, email))
          .limit(1);

        if (!emp) {
          logger.warn('magic link requested for unknown employee');
          return;
        }

        if (emp.status === 'deactivated') {
          logger.warn('suppressing invite magic link for deactivated employee');
          return;
        }

        magicLinkUrls.set(email, url); // retained in-memory for Postman tests only

        // Duplicate invite email disabled — employee.service.ts sends the single
        // source-of-truth invite email (`addedToTeamTemplate`) via sendEmail.
        // try {
        //   const html = inviteEmailTemplate(emp.name, invitationUrl);
        //   await sendEmail({
        //     to: email,
        //     subject: 'Welcome to Alimentaria Mexicana LMS',
        //     html,
        //   });
        //   console.log(`[MAGIC LINK] Email sent successfully to ${email}`);
        // } catch (error) {
        //   console.error('[MAGIC LINK] Failed to send email:', error);
        // }
      },
    }),

    // OTP-based password reset — provides:
    //   auth.api.requestPasswordResetEmailOTP({ body: { email } })
    //   auth.api.resetPassword({ body: { email, otp, password } })
    emailOTP({
      otpLength: 6,
      expiresIn: 60 * 10, // 10 minutes
      sendVerificationOTP: async ({ email, otp, type }) => {
        // We only use this plugin for password-reset OTPs.
        if (type !== 'forget-password') return;

        // Defense-in-depth: check if employee is deactivated
        const [emp] = await db
          .select({ status: employees.status })
          .from(employees)
          .where(eq(employees.email, email))
          .limit(1);

        if (emp && emp.status === 'deactivated') {
          logger.warn(
            'suppressing password reset OTP for deactivated employee',
          );
          return;
        }

        try {
          const { subject, html, text } = passwordResetTemplate({ otp });
          await sendEmail({
            to: email,
            subject,
            html,
            text,
          });
          logger.info('password reset OTP email sent');
        } catch (error) {
          logger.error(
            { err: error },
            'failed to send password reset OTP email',
          );
        }
      },
    }),
  ],
  emailAndPassword: {
    enabled: true,
    // Public self sign-up is not part of LMS. Invites create users through the
    // magic-link plugin, so only the password provider is locked down.
    disableSignUp: isProd,
    requireEmailVerification: false,
    minPasswordLength: 8,
    autoSignIn: false, // we sign in explicitly from the activate controller
    password: {
      hash: async (password: string) => hashPassword(password),
      verify: async ({
        password,
        hash,
      }: {
        password: string;
        hash: string;
      }) => {
        if (hash.startsWith('$2a$') || hash.startsWith('$2b$')) {
          return bcrypt.compare(password, hash);
        }
        return verifyPassword({ password, hash });
      },
    },
  },

  // 3. Session shape — kept conservative. Sliding refresh, no cookie cache:
  //    the in-memory cache previously caused two near-simultaneous reads on
  //    the same cookie to return different verdicts (one from cache, one
  //    fresh from the DB), which made /api/auth/me succeed and requireAuth
  //    reject the same cookie inside one SSR render. With one tenant and a
  //    handful of seats the per-request DB hit is negligible.
  session: {
    expiresIn: 60 * 60 * 8, // 8 hours absolute
    updateAge: 60 * 15, // sliding: extend expiry every 15 min of activity
  },

  // 4. Cookie hardening — in production Better Auth adds the __Secure- prefix
  //    itself (do not set cookiePrefix to "__Secure-" or the name gets doubled).
  //    Sharing the cookie on the parent domain lets the frontend and API use
  //    the same HttpOnly session cookie without a proxy. The parent domain is
  //    derived from BETTER_AUTH_URL unless COOKIE_DOMAIN is set explicitly.
  advanced: {
    generateId: () => crypto.randomUUID(),
    useSecureCookies: isProd,
    crossSubDomainCookies:
      isProd && config.cookieDomain
        ? { enabled: true, domain: config.cookieDomain }
        : { enabled: false },
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: 'lax',
    },
  },

  // 5. CORS — only the frontend origin can call the auth endpoints.
  trustedOrigins: Array.from(
    new Set([config.frontendBaseUrl, ...(config.cors || [])]),
  ),
  // 6. Signing secret. Validated at startup; required in production.
  secret: config.betterAuthSecret,
});
