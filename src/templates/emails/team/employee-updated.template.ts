import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const employeeUpdatedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    'Your team profile was updated',
    {
      badge: 'Profile Update',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Team',
      headline: `Profile updated${greeting}.`,
      body: escapeHtml(data.message),
      ctaLabel: 'Open Baysics',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Your team profile was updated\n\n${data.message}`,
  );
};
