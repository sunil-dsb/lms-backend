import { renderBaysicsEmail } from './base.template.ts';

export function signInCodeTemplate(params: { code: string }) {
  const digits = params.code.trim().split('').slice(0, 6);
  const boxesHtml = digits
    .map(
      (d) =>
        `<td align="center" valign="middle" width="44" height="52" style="background:#f0e7d7;border-radius:10px;font-family:Inter,Helvetica,Arial,sans-serif;font-size:22px;font-weight:600;color:#370808;">${d}</td>`,
    )
    .join('<td width="8"></td>');

  return {
    subject: `Your baysics sign-in code: ${params.code}`,
    html: renderBaysicsEmail({
      badge: 'Sign-in',
      headline: 'Your sign-in code',
      body: `
        <table cellpadding="0" cellspacing="0" role="presentation" style="margin:20px 0 8px;">
          <tr>${boxesHtml}</tr>
        </table>
        <p style="margin:16px 0 0;font-size:14px;color:#5b3a35;">
          This code expires in 10 minutes. If you didn't ask for it, you can ignore this email.
        </p>
      `,
    }),
  };
}

export function addedToTeamTemplate(params: {
  restaurantName: string;
  managerName: string;
  appUrl: string;
  heroImageUrl?: string;
}) {
  const heroUrl =
    params.heroImageUrl ??
    'https://pub-bf1d03b5de414708850b356ceb319657.r2.dev/images/2026/09/hero.webp';
  return {
    subject: `You're on the team at ${params.restaurantName}.`,
    html: renderBaysicsEmail({
      badge: 'Welcome',
      heroImageUrl: heroUrl,
      heroImageAlt: 'Baysics team',
      headline: `You're on the team at ${params.restaurantName}.`,
      body: `${params.managerName} invited you to join ${params.restaurantName} on Baysics. Click below to set your password and activate your account.`,
      ctaLabel: 'Set your password',
      ctaUrl: params.appUrl,
      footerNote: `¿Prefieres español? Toca ES en la app.`,
    }),
  };
}
