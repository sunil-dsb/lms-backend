import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const procedurePublishedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const procedureTitle =
    metadataString(data.metadata, 'procedureTitle') ??
    data.title.replace(/^New procedure published:\s*/i, '');
  const safeTitle = escapeHtml(procedureTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    `New procedure published: ${procedureTitle}`,
    {
      badge: 'New Procedure',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Procedures',
      headline: `New procedure to review${greeting}.`,
      body: `A new procedure <strong>${safeTitle}</strong> has been published on Baysics LMS. Please review it before your next shift.`,
      details: [{ label: 'Procedure', title: safeTitle }],
      ctaLabel: 'Review procedure',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `New procedure published: ${procedureTitle}\n\n${data.message}`,
  );
};
