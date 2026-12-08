import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
  metadataString,
  metadataStringArray,
} from '../helpers.ts';
import { renderEmail } from '../render.ts';
import type { EmailTemplate } from '../types.ts';

export const employeeJoinedTemplate: EmailTemplate = (data) => {
  const firstName = getFirstName(data.recipient);
  const memberNames = metadataStringArray(data.metadata, 'memberNames');
  const leaderNames = metadataStringArray(data.metadata, 'leaderNames');
  const audience = metadataString(data.metadata, 'audience');

  const members =
    memberNames.length > 0
      ? memberNames.map(escapeHtml).join(', ')
      : 'A team member';
  const leaders =
    leaderNames.length > 0
      ? leaderNames.map(escapeHtml).join(', ')
      : 'your lead';
  const one = memberNames.length <= 1;
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';

  if (audience === 'admin') {
    return renderEmail(
      data.title,
      {
        badge: 'Team Update',
        heroImageUrl: DEFAULT_HERO_IMAGE_URL,
        heroImageAlt: 'Baysics LMS Team',
        headline: 'Team assignment updated.',
        body: `${members} ${one ? 'is' : 'are'} now under ${leaders}.`,
        ctaLabel: 'View team',
        ctaUrl: buildEmailActionUrl(data.actionUrl),
      },
      `${data.title}\n\n${data.message}`,
    );
  }

  return renderEmail(
    data.title,
    {
      badge: 'Team Update',
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Team',
      headline: `New team member${one ? '' : 's'}${greeting}.`,
      body: `${members} ${one ? 'is' : 'are'} now reporting to you.`,
      ctaLabel: 'View team',
      ctaUrl: buildEmailActionUrl(data.actionUrl),
    },
    `${data.title}\n\n${data.message}`,
  );
};
