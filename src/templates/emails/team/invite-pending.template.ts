import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const invitePendingTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    "You're invited to Baysics LMS",
    {
      badge: 'Invitation',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS',
      headline: `You're invited${greeting}.`,
      body: escapeHtml(data.message),
      ctaLabel: 'Open Baysics',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `You're invited to Baysics LMS\n\n${data.message}`,
  );
};
