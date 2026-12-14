import { buildEmailActionUrl, escapeHtml, getFirstName } from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const supervisorUnlockedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';
  const body = escapeHtml(
    data.message ??
      'You completed all your assigned training. Your supervisor portal is now unlocked.',
  );
  const actionUrl = buildEmailActionUrl(data.actionUrl ?? '/admin/employees');

  return renderEmail(
    'Supervisor portal unlocked',
    {
      badge: 'Training complete',
      headline: `Your supervisor portal is unlocked${greeting}.`,
      body,
      ctaLabel: 'Open your team',
      ctaUrl: actionUrl,
    },
    `Your supervisor portal is unlocked${greeting}.\n\n${body}\n\nOpen your team: ${actionUrl}`,
  );
};
