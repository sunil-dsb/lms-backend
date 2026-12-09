import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const courseArchivedTemplate: EmailTemplate = (data) => {
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ??
    data.title.replace(/^(Course archived|Course unassigned):\s*/i, '');
  const reason = metadataString(data.metadata, 'reason');
  const safeTitle = escapeHtml(courseTitle);

  if (reason === 'unassigned') {
    return renderEmail(
      `Course unassigned: ${courseTitle}`,
      {
        badge: 'Course Update',
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Training',
        headline: 'Course unassigned.',
        body: `You are no longer assigned to <strong>${safeTitle}</strong>.`,
        details: [{ label: 'Course', title: safeTitle }],
        ctaLabel: 'View courses',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
      },
      `Course unassigned: ${courseTitle}\n\n${data.message}`,
    );
  }

  return renderEmail(
    `Course archived: ${courseTitle}`,
    {
      badge: 'Course Update',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: 'A course was archived.',
      body: `<strong>${safeTitle}</strong> is no longer available.`,
      details: [{ label: 'Course', title: safeTitle }],
      ctaLabel: 'View courses',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Course archived: ${courseTitle}\n\n${data.message}`,
  );
};
