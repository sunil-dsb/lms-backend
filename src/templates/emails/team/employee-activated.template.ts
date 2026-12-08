import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataString,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const employeeActivatedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';
  const employeeName = escapeHtml(
    metadataString(data.metadata, 'employeeName') ?? 'A new employee',
  );
  const role = escapeHtml(metadataString(data.metadata, 'role') ?? 'employee');

  return renderEmail(
    'Employee activated',
    {
      badge: 'Team update',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS',
      headline: `Employee activated${greeting}.`,
      body: escapeHtml(
        data.message ??
          `${employeeName} (${role}) has completed their profile and is now active.`,
      ),
      ctaLabel: 'View employee',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `Employee activated\n\n${employeeName} (${role}) has completed their profile and is now active.`,
  );
};
