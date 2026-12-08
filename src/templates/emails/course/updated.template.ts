import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const courseUpdatedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ??
    data.title.replace(/^(Course updated|Due date updated):\s*/i, '');
  const dueDate = metadataString(data.metadata, 'dueDate');
  const changeType = metadataString(data.metadata, 'changeType');
  const safeTitle = escapeHtml(courseTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  if (changeType === 'due_date' || (dueDate && !changeType)) {
    return renderEmail(
      `Due date updated: ${courseTitle}`,
      {
        badge: 'Due Date Updated',
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Training',
        headline: `Due date updated${greeting}.`,
        body: `The due date for <strong>${safeTitle}</strong> has been updated to <strong>${escapeHtml(dueDate ?? 'a new date')}</strong>.`,
        details: [
          {
            label: 'Course',
            title: safeTitle,
            ...(dueDate
              ? { subtitle: `New due date: ${escapeHtml(dueDate)}` }
              : {}),
          },
        ],
        ctaLabel: 'View course',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
      },
      `Due date updated: ${courseTitle}\n\n${data.message}`,
    );
  }

  return renderEmail(
    `Course updated: ${courseTitle}`,
    {
      badge: 'Course Updated',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `Course updated${greeting}.`,
      body: `<strong>${safeTitle}</strong> has been updated. Please review the changes.`,
      details: [{ label: 'Course', title: safeTitle }],
      ctaLabel: 'Review changes',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Course updated: ${courseTitle}\n\n${data.message}`,
  );
};
