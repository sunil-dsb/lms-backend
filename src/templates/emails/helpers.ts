import config from '../../config/env.ts';
import type { EmailRecipient } from './types.ts';

export const DEFAULT_HERO_IMAGE_URL =
  'https://pub-bf1d03b5de414708850b356ceb319657.r2.dev/images/2026/09/hero.webp';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export function getFirstName(recipient?: EmailRecipient): string | undefined {
  const name = recipient?.name?.trim();
  if (!name) return undefined;
  return name.split(/\s+/)[0];
}

/** Build an absolute, locale-prefixed CTA URL for an email. */
export function buildEmailActionUrl(actionUrl?: string): string {
  const base = config.frontendBaseUrl.replace(/\/+$/, '');
  if (!actionUrl) return base;

  if (/^https?:\/\//i.test(actionUrl)) return actionUrl;

  const path = actionUrl.startsWith('/') ? actionUrl : `/${actionUrl}`;
  if (path.startsWith('/courses')) {
    return `${base}/en/employee/training${path.slice('/courses'.length)}`;
  }
  if (path.startsWith('/procedures')) {
    return `${base}/en/procedures${path.slice('/procedures'.length)}`;
  }
  return `${base}/en${path}`;
}

export function metadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function metadataNumber(
  metadata: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = metadata?.[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function metadataStringArray(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string[] {
  const value = metadata?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string =>
      typeof item === 'string' && item.trim().length > 0,
  );
}

export function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
