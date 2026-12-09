import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const promoAnnouncementTemplate: EmailTemplate = (data) => {
  const promoTitle =
    metadataString(data.metadata, 'promoTitle') ??
    metadataString(data.metadata, 'procedureTitle') ??
    data.title.replace(/^New promo(?: dish)?:\s*/i, '');
  const safeTitle = escapeHtml(promoTitle);

  return renderEmail(
    `New promo: ${promoTitle}`,
    {
      badge: 'New Promo',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Promo',
      headline: 'A new promo is live.',
      body: `<strong>${safeTitle}</strong> is now available. Take a look!`,
      details: [{ label: 'Promo', title: safeTitle }],
      ctaLabel: 'View promo',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `New promo: ${promoTitle}\n\n${data.message}`,
  );
};
