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

export const courseOverdueTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const courseTitle =
    metadataString(data.metadata, 'courseTitle') ?? data.title;
  const employeeName = metadataString(data.metadata, 'employeeName');
  const escalationRole = metadataString(data.metadata, 'escalationRole');
  const days = metadataNumber(data.metadata, 'daysOverdue') ?? 1;
  const dayLabel = `${days} day${days === 1 ? '' : 's'}`;
  const safeTitle = escapeHtml(courseTitle);
  const isEscalation = Boolean(
    employeeName && escalationRole && escalationRole !== 'employee',
  );

  if (isEscalation && employeeName) {
    const safeEmployee = escapeHtml(employeeName);
    return renderEmail(
      `Overdue training (${dayLabel}): ${employeeName}`,
      {
        badge: `Overdue · +${dayLabel}`,
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Training',
        headline: `Training overdue for ${safeEmployee}.`,
        body: `${safeEmployee} is <strong>${dayLabel}</strong> past the due date for <strong>${safeTitle}</strong>.`,
        details: [
          { label: 'Employee', title: safeEmployee },
          { label: 'Course', title: safeTitle },
        ],
        ctaLabel: 'View course',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
      },
      `Overdue training (${dayLabel}): ${employeeName}\n\n${data.message}`,
    );
  }

  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';
  return renderEmail(
    `Action required: "${courseTitle}" is overdue by ${dayLabel}`,
    {
      badge: `Overdue · +${dayLabel}`,
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `Your training is overdue${greeting}.`,
      body: `<strong>${safeTitle}</strong> is <strong>${dayLabel}</strong> past its due date. Please complete it as soon as possible.`,
      details: [
        {
          label: 'Course',
          title: safeTitle,
          subtitle: `Overdue by ${dayLabel}`,
        },
      ],
      ctaLabel: 'Complete course now',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Action required: "${courseTitle}" is overdue by ${dayLabel}\n\n${data.message}`,
  );
};
