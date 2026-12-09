import { DEFAULT_HERO_IMAGE_URL, escapeHtml } from '../helpers.ts';
import { renderBaysicsEmail } from '../base.template.ts';

export function addedToTeamTemplate(params: {
  restaurantName: string;
  managerName: string;
  appUrl: string;
  heroImageUrl?: string;
}) {
  const heroUrl = params.heroImageUrl ?? DEFAULT_HERO_IMAGE_URL;
  return {
    subject: `You're on the team at ${params.restaurantName}.`,
    html: renderBaysicsEmail({
      badge: 'Welcome',
      heroImageUrl: heroUrl,
      heroImageAlt: 'Baysics team',
      headline: `You're on the team at ${escapeHtml(params.restaurantName)}.`,
      body: `${escapeHtml(params.managerName)} invited you to join ${escapeHtml(params.restaurantName)} on Baysics. Click below to set your password and activate your account.`,
      ctaLabel: 'Set your password',
      ctaUrl: params.appUrl,
      footerNote: `¿Prefieres español? Toca ES en la app.`,
    }),
  };
}
