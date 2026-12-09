import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const employeeRoleChangedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    data.title,
    {
      badge: 'Role Update',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Team',
      headline: `Your role has changed${greeting}.`,
      body: escapeHtml(data.message),
      ctaLabel: 'Open your workspace',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `${data.title}\n\n${data.message}`,
  );
};
