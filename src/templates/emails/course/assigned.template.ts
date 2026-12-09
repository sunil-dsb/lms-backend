import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataNumber,
  metadataString,
  metadataStringArray,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const courseAssignedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ??
    data.title.replace(/^New course assigned:\s*/i, '');
  const dueDate = metadataString(data.metadata, 'dueDate');
  const courseIds = metadataStringArray(data.metadata, 'courseIds');
  const courseCount =
    metadataNumber(data.metadata, 'courseCount') ??
    (courseIds.length > 0 ? courseIds.length : 1);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  if (courseCount > 1) {
    return renderEmail(
      data.title,
      {
        badge: 'New Training',
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Training',
        headline: `New training assigned${greeting}.`,
        body: `You have <strong>${courseCount} new courses</strong> assigned on Baysics LMS. Open your training to review them.`,
        details: [{ label: 'Courses', title: `${courseCount} courses` }],
        ctaLabel: 'Open training',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
        tipTitle: 'Quick tip',
        tipBody:
          'You can complete courses at your own pace before the due date.',
      },
      `${data.title}\n\n${data.message}`,
    );
  }

  const safeTitle = escapeHtml(courseTitle);
  return renderEmail(
    `New course assigned: ${courseTitle}`,
    {
      badge: 'Course Assigned',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `New training for you${greeting}.`,
      body: `You have been assigned <strong>${safeTitle}</strong>${
        dueDate ? `, due by <strong>${escapeHtml(dueDate)}</strong>` : ''
      }. Review the chapters and complete it on time.`,
      details: [
        {
          label: 'Course',
          title: safeTitle,
          ...(dueDate ? { subtitle: `Due by ${escapeHtml(dueDate)}` } : {}),
        },
      ],
      ctaLabel: 'Start course',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
      tipTitle: 'Quick tip',
      tipBody:
        'You can complete chapters at your own pace before the due date.',
    },
    `New course assigned: ${courseTitle}\n\n${data.message}`,
  );
};
