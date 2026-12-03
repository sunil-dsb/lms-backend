import { renderBaysicsEmail } from './base.template.ts';

export function courseAssignedTemplate(params: {
  firstName: string;
  courseTitle: string;
  dueDate: string;
  courseUrl: string;
  heroImageUrl?: string;
}) {
  const heroUrl =
    params.heroImageUrl ??
    'https://pub-bf1d03b5de414708850b356ceb319657.r2.dev/images/2026/09/hero.webp';
  return {
    subject: `New course assigned: ${params.courseTitle}`,
    html: renderBaysicsEmail({
      badge: 'Course Assigned',
      heroImageUrl: heroUrl,
      heroImageAlt: 'Baysics LMS Training',
      headline: `New training for you, ${params.firstName}.`,
      body: `You have been assigned a new course on Baysics LMS. Please review the chapters and complete it before the due date.`,
      details: [
        {
          label: 'Course',
          title: params.courseTitle,
          subtitle: `Due by ${params.dueDate}`,
        },
      ],
      ctaLabel: 'Start course',
      ctaUrl: params.courseUrl,
      tipTitle: 'Quick tip',
      tipBody:
        'You can complete chapters at your own pace before the due date.',
    }),
  };
}

export function courseDueSoonTemplate(params: {
  firstName: string;
  courseTitle: string;
  daysLeft: number;
  dueDate: string;
  courseUrl: string;
}) {
  const dayLabel = `${params.daysLeft} day${params.daysLeft > 1 ? 's' : ''}`;
  return {
    subject: `Reminder: "${params.courseTitle}" is due in ${dayLabel}`,
    html: renderBaysicsEmail({
      badge: `Due in ${dayLabel}`,
      headline: `Heads up, ${params.firstName}.`,
      body: `Your assigned course <strong>${params.courseTitle}</strong> is due in <strong>${dayLabel}</strong> (${params.dueDate}).`,
      ctaLabel: 'Continue course',
      ctaUrl: params.courseUrl,
    }),
  };
}

export function courseOverdueTemplate(params: {
  recipientName: string;
  employeeName?: string;
  courseTitle: string;
  daysOverdue: number;
  courseUrl: string;
  isEscalation?: boolean;
}) {
  const dayLabel = `${params.daysOverdue} day${params.daysOverdue > 1 ? 's' : ''}`;
  if (params.isEscalation && params.employeeName) {
    return {
      subject: `Overdue training (${dayLabel}): ${params.employeeName}`,
      html: renderBaysicsEmail({
        badge: `Overdue · +${dayLabel}`,
        headline: `Training overdue for ${params.employeeName}.`,
        body: `${params.employeeName} is <strong>${dayLabel}</strong> past the due date for <strong>${params.courseTitle}</strong>.`,
        ctaLabel: 'View course',
        ctaUrl: params.courseUrl,
      }),
    };
  }

  return {
    subject: `Action required: "${params.courseTitle}" is overdue by ${dayLabel}`,
    html: renderBaysicsEmail({
      badge: `Overdue · +${dayLabel}`,
      headline: `Your training is overdue, ${params.recipientName}.`,
      body: `<strong>${params.courseTitle}</strong> is <strong>${dayLabel}</strong> past its due date. Please complete it as soon as possible.`,
      ctaLabel: 'Complete course now',
      ctaUrl: params.courseUrl,
    }),
  };
}
