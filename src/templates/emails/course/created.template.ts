import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const courseCreatedTemplate: EmailTemplate = (data) => {
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ??
    data.title.replace(/^New course created:\s*/i, '');
  const createdBy = metadataString(data.metadata, 'createdByName');
  const safeTitle = escapeHtml(courseTitle);
  const actor = createdBy
    ? `<strong>${escapeHtml(createdBy)}</strong>`
    : 'A teammate';

  return renderEmail(
    `New course created: ${courseTitle}`,
    {
      badge: 'New Course',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: 'A new course is ready for review.',
      body: `${actor} created <strong>${safeTitle}</strong> on Baysics LMS. Review it and assign it to the right team members.`,
      details: [{ label: 'Course', title: safeTitle }],
      ctaLabel: 'View course',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
      tipTitle: 'Next step',
      tipBody: 'Add chapters and assign the course to employees who need it.',
    },
    `New course created: ${courseTitle}\n\n${data.message}`,
  );
};
