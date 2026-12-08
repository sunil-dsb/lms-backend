import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const courseCompletedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ??
    data.title.replace(/^Course completed:\s*/i, '');
  const safeTitle = escapeHtml(courseTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    `Course completed: ${courseTitle}`,
    {
      badge: 'Course Completed',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `Course complete${greeting}.`,
      body: `Great work — you finished <strong>${safeTitle}</strong>.`,
      details: [{ label: 'Course', title: safeTitle }],
      ctaLabel: 'View course',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
      tipTitle: 'Nice work',
      tipBody: 'Your progress is saved. Keep an eye out for your next course.',
    },
    `Course completed: ${courseTitle}\n\n${data.message}`,
  );
};
