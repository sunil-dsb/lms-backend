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
  const isAssigned = data.metadata?.assigned === true;
  const procedureTitle =
    metadataString(data.metadata, 'procedureTitle') ??
    data.title.replace(
      /^(?:New procedure published|Procedure assigned to you):\s*/i,
      '',
    );
  const safeTitle = escapeHtml(procedureTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  if (isAssigned) {
    return renderEmail(
      `Procedure assigned to you: ${procedureTitle}`,
      {
        badge: 'Assigned Procedure',
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Procedures',
        headline: `Procedure assigned to you${greeting}.`,
        body: `You have been assigned <strong>${safeTitle}</strong> on Baysics LMS. Please review it before your next shift.`,
        details: [{ label: 'Procedure', title: safeTitle }],
        ctaLabel: 'Review procedure',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
      },
      `Procedure assigned to you: ${procedureTitle}\n\n${data.message}`,
    );
  }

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
