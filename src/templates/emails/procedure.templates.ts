import { renderBaysicsEmail } from './base.template.ts';

export function procedurePublishedTemplate(params: {
  firstName: string;
  procedureTitle: string;
  procedureUrl: string;
}) {
  return {
    subject: `New procedure published: ${params.procedureTitle}`,
    html: renderBaysicsEmail({
      badge: 'New Procedure',
      headline: `New procedure to review, ${params.firstName}.`,
      body: `A new procedure <strong>${params.procedureTitle}</strong> has been published on Baysics LMS. Please review it before your next shift.`,
      ctaLabel: 'Review procedure',
      ctaUrl: params.procedureUrl,
    }),
  };
}

export function procedureUpdatedTemplate(params: {
  firstName: string;
  procedureTitle: string;
  procedureUrl: string;
}) {
  return {
    subject: `Procedure updated: ${params.procedureTitle}`,
    html: renderBaysicsEmail({
      badge: 'Procedure Updated',
      headline: `Procedure updated, ${params.firstName}.`,
      body: `<strong>${params.procedureTitle}</strong> has been updated with a new revision. Please review the changes.`,
      ctaLabel: 'Review changes',
      ctaUrl: params.procedureUrl,
    }),
  };
}
