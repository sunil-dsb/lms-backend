import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataNumber,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const procedureUpdatedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const procedureTitle =
    metadataString(data.metadata, 'procedureTitle') ??
    data.title.replace(/^Procedure updated:\s*/i, '');
  const revision = metadataNumber(data.metadata, 'revision');
  const safeTitle = escapeHtml(procedureTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    `Procedure updated: ${procedureTitle}`,
    {
      badge: 'Procedure Updated',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Procedures',
      headline: `Procedure updated${greeting}.`,
      body: `<strong>${safeTitle}</strong> has been updated with a new revision${
        revision ? ` (v${revision})` : ''
      }. Please review the changes.`,
      details: [{ label: 'Procedure', title: safeTitle }],
      ctaLabel: 'Review changes',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Procedure updated: ${procedureTitle}\n\n${data.message}`,
  );
};
