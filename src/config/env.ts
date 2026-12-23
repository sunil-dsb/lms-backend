import * as dotenv from 'dotenv';
import { z } from 'zod';

// Only load the local development file outside production. In production every
// value must come from the real environment so a stray file cannot silently
// point auth/email links at localhost or reuse a development secret.
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: 'development.env' });
}

function isProductionHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host !== 'localhost' &&
      host !== '127.0.0.1' &&
      !host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

function deriveParentDomain(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const host = new URL(value.trim()).hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.localhost')
    ) {
      return undefined;
    }
    const labels = host.split('.');
    if (labels.length < 3) return undefined;
    return `.${labels.slice(1).join('.')}`;
  } catch {
    return undefined;
  }
}

const envVarsSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development'),
    PORT: z.preprocess(
      (val) => (typeof val === 'string' ? parseInt(val, 10) : val),
      z.number().default(8000),
    ),
    DATABASE_URL: z.string(),
    BETTER_AUTH_SECRET: z.string(),
    BETTER_AUTH_URL: z.string().optional(),
    FRONTEND_BASE_URL: z.string().optional(),
    CORS_ORIGINS: z.string().optional(),
    COOKIE_DOMAIN: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),

    // Hostinger SMTP
    SMTP_HOST: z.string().default('smtp.hostinger.com'),
    SMTP_PORT: z.preprocess(
      (val) => (typeof val === 'string' ? parseInt(val, 10) : val),
      z.number().default(465),
    ),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().default('support@baysics.app'),

    // Cloudflare R2
    R2_ACCOUNT_ID: z.string().optional(),
    R2_ENDPOINT: z.string().optional(),
    R2_ACCESS_KEY_ID: z.string().optional(),
    R2_SECRET_ACCESS_KEY: z.string().optional(),
    R2_BUCKET: z.string().optional(),
    R2_PUBLIC_BASE_URL: z.string().optional(),
    R2_UPLOAD_TTL_SECONDS: z.preprocess(
      (val) => (typeof val === 'string' ? parseInt(val, 10) : val),
      z.number().default(600),
    ),
    R2_UPLOAD_MAX_BYTES: z.preprocess(
      (val) => (typeof val === 'string' ? parseInt(val, 10) : val),
      z.number().default(10485760),
    ),

    // AI extraction
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().default('openai/gpt-4o-mini'),
    OPENAI_BASE_URL: z.string().optional(),

    // Logging
    LOG_LEVEL: z.string().default('info'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== 'production') return;

    if (!data.BETTER_AUTH_SECRET?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message: 'BETTER_AUTH_SECRET is required in production',
      });
    } else if (
      data.BETTER_AUTH_SECRET === 'dev-only-secret-do-not-use-in-prod-32+chars'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message:
          'BETTER_AUTH_SECRET must not use the development fallback in production',
      });
    } else if (data.BETTER_AUTH_SECRET.length < 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message:
          'BETTER_AUTH_SECRET must be at least 32 characters in production',
      });
    }

    if (!data.BETTER_AUTH_URL?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_URL'],
        message: 'BETTER_AUTH_URL is required in production',
      });
    } else if (!isProductionHttpsUrl(data.BETTER_AUTH_URL.trim())) {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_URL'],
        message:
          'BETTER_AUTH_URL must be a public HTTPS URL in production (for example https://api.baysics.app)',
      });
    }

    if (!data.FRONTEND_BASE_URL?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['FRONTEND_BASE_URL'],
        message: 'FRONTEND_BASE_URL is required in production',
      });
    } else if (!isProductionHttpsUrl(data.FRONTEND_BASE_URL.trim())) {
      ctx.addIssue({
        code: 'custom',
        path: ['FRONTEND_BASE_URL'],
        message:
          'FRONTEND_BASE_URL must be a public HTTPS URL in production (for example https://lms.baysics.app)',
      });
    }

    if (
      data.BETTER_AUTH_URL?.trim() &&
      isProductionHttpsUrl(data.BETTER_AUTH_URL.trim()) &&
      !data.COOKIE_DOMAIN?.trim() &&
      !deriveParentDomain(data.BETTER_AUTH_URL)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_DOMAIN'],
        message:
          'COOKIE_DOMAIN is required in production when BETTER_AUTH_URL has no parent subdomain (for example .baysics.app)',
      });
    }
  });

const response = envVarsSchema.safeParse(process.env);

if (!response.success) {
  // Name the offending variable in every issue. Without the path, a container
  // that is missing its whole environment just repeats "expected string,
  // received undefined" once per variable, which says nothing about which.
  const issues = response.error.issues.map((issue) => {
    const name = issue.path.join('.') || '(root)';
    return issue.code === 'invalid_type' && issue.input === undefined
      ? `${name} is missing`
      : `${name}: ${issue.message}`;
  });

  throw new Error(`Config validation error: ${issues.join(', ')}`);
}

const envVars = response.data;

const trimTrailingSlash = (value?: string): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/\/+$/, '') : undefined;
};

const frontendBaseUrl =
  trimTrailingSlash(envVars.FRONTEND_BASE_URL) ||
  (envVars.NODE_ENV === 'production' ? '' : 'http://localhost:3000');

const extraCorsOrigins = (envVars.CORS_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const configuredCookieDomain = envVars.COOKIE_DOMAIN?.trim();
const cookieDomain = configuredCookieDomain
  ? `.${configuredCookieDomain.replace(/^\.+/, '')}`
  : deriveParentDomain(envVars.BETTER_AUTH_URL);

const config = {
  env: envVars.NODE_ENV,
  port: envVars.PORT,
  databaseUrl: envVars.DATABASE_URL,
  betterAuthSecret: envVars.BETTER_AUTH_SECRET,
  betterAuthUrl: trimTrailingSlash(envVars.BETTER_AUTH_URL),
  cookieDomain,
  cors: Array.from(
    new Set(
      [
        frontendBaseUrl,
        ...(envVars.NODE_ENV === 'production'
          ? []
          : ['http://localhost:3001', 'http://127.0.0.1:3000']),
        ...extraCorsOrigins,
      ].filter((o): o is string => Boolean(o)),
    ),
  ),
  frontendBaseUrl,
  resendApiKey: envVars.RESEND_API_KEY,
  smtp: {
    host: envVars.SMTP_HOST,
    port: envVars.SMTP_PORT,
    user: envVars.SMTP_USER,
    pass: envVars.SMTP_PASS,
    from: envVars.SMTP_FROM,
  },
  r2AccountId: envVars.R2_ACCOUNT_ID,
  r2Endpoint:
    envVars.R2_ENDPOINT ||
    (envVars.R2_ACCOUNT_ID
      ? `https://${envVars.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
      : undefined),
  r2AccessKeyId: envVars.R2_ACCESS_KEY_ID,
  r2SecretAccessKey: envVars.R2_SECRET_ACCESS_KEY,
  r2Bucket: envVars.R2_BUCKET,
  r2PublicBaseUrl: envVars.R2_PUBLIC_BASE_URL,
  r2UploadTtlSeconds: envVars.R2_UPLOAD_TTL_SECONDS,
  r2UploadMaxBytes: envVars.R2_UPLOAD_MAX_BYTES,
  openaiApiKey: envVars.OPENAI_API_KEY,
  openaiModel: envVars.OPENAI_MODEL,
  openaiBaseUrl: envVars.OPENAI_BASE_URL,
  logLevel: envVars.LOG_LEVEL,
};

export default config;
