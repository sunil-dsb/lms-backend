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

export const courseDueSoonTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ?? data.title;
  const dueDate = metadataString(data.metadata, 'dueDate');
  const days = metadataNumber(data.metadata, 'daysUntilDue') ?? 1;
  const dayLabel = `${days} day${days === 1 ? '' : 's'}`;
  const safeTitle = escapeHtml(courseTitle);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  return renderEmail(
    `Reminder: "${courseTitle}" is due in ${dayLabel}`,
    {
      badge: `Due in ${dayLabel}`,
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `Heads up${greeting}.`,
      body: `Your assigned course <strong>${safeTitle}</strong> is due in <strong>${dayLabel}</strong>${
        dueDate ? ` (${escapeHtml(dueDate)})` : ''
      }.`,
      details: [
        {
          label: 'Course',
          title: safeTitle,
          subtitle: `Due in ${dayLabel}`,
        },
      ],
      ctaLabel: 'Continue course',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
      tipTitle: 'Quick tip',
      tipBody: 'Complete the remaining chapters before the due date.',
    },
    `Reminder: "${courseTitle}" is due in ${dayLabel}\n\n${data.message}`,
  );
};
