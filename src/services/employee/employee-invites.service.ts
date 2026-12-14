import { and, gt, desc, ilike } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { verification } from '../../db/index.ts';

import type { LanguagePref } from '../../db/index.ts';
import { auth, magicLinkUrls } from '../../config/auth.ts';
import config from '../../config/index.ts';

export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').normalize('NFC');
}

// Removed uniqueEmployeeName as per user request

// ============================================================================
import { sendEmail } from '../../shared/utils/EmailClient.ts';
import { addedToTeamTemplate } from '../../templates/emails/auth/added-to-team.template.ts';
// ============================================================================

/**
 * Sends a Better Auth magic link to the employee email.
 * Returns the invite URL so the caller can also share it manually.
 *
 * Better Auth generates and hashes the token internally, storing it
 * in the verification table. No custom crypto needed here.
 */
export async function sendInviteMagicLink(input: {
  email: string;
  languagePref: LanguagePref;
  name?: string;
}): Promise<string> {
  const frontendUrl = config.frontendBaseUrl.replace(/\/+$/, '');
  await auth.api.signInMagicLink({
    body: {
      email: input.email,
      name: input.name,
      newUserCallbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
      callbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
    },
    headers: new Headers({ 'Content-Type': 'application/json' }),
  });

  const uglyUrl = magicLinkUrls.get(input.email) || '';
  magicLinkUrls.delete(input.email);

  if (!uglyUrl) return '';

  const parsed = new URL(uglyUrl);
  const token = parsed.searchParams.get('token');

  const inviteUrl = `${frontendUrl}/${input.languagePref}/invite/token?token=${token}`;

  const tpl = addedToTeamTemplate({
    restaurantName: 'Baysics',
    managerName: 'Your manager',
    appUrl: inviteUrl,
  });

  try {
    const emailRes = await sendEmail({
      to: input.email,
      subject: tpl.subject,
      html: tpl.html,
      text: `You're on the team! Open Baysics: ${inviteUrl}`,
    });
    if (!emailRes.ok) {
      console.error(
        `[INVITE EMAIL] Failed to send to ${input.email}: ${emailRes.error ?? 'Unknown error'}`,
      );
    } else {
      console.log(
        `[INVITE EMAIL] Sent successfully to ${input.email} (messageId: ${emailRes.messageId ?? 'n/a'})`,
      );
    }
  } catch (error) {
    console.error(`[INVITE EMAIL] Failed to send to ${input.email}:`, error);
    throw error;
  }

  return inviteUrl;
}

/**
 * Looks up the latest active (non-expired) invite magic link URL for a pending employee.
 */
export async function getActiveInviteUrl(
  email: string,
  languagePref: LanguagePref,
): Promise<string | undefined> {
  const [ver] = await db
    .select({ identifier: verification.identifier })
    .from(verification)
    .where(
      and(
        ilike(verification.value, `%"email":"${email}"%`),
        gt(verification.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(verification.createdAt))
    .limit(1);

  if (!ver) return undefined;
  const baseUrl = config.frontendBaseUrl.replace(/\/+$/, '');
  return `${baseUrl}/${languagePref}/invite/token?token=${ver.identifier}`;
}

// ============================================================================
// Employee creation transaction (Admin invite - admin fields only)
// ============================================================================
