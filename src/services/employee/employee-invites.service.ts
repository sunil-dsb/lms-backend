import { and, gt, desc } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { verification } from '../../db/index.ts';

import type { LanguagePref } from '../../db/index.ts';
import { auth, magicLinkUrls } from '../../config/auth.ts';
import config from '../../config/index.ts';
import {
  cancelInvites,
  cancelLeftoverLogin,
  invitesForEmail,
  inviteTokenFromIdentifier,
} from '../auth/invite-tokens.service.ts';

export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').normalize('NFC');
}

// Removed uniqueEmployeeName as per user request

// ============================================================================
import { sendEmail } from '../../shared/utils/EmailClient.ts';
import { addedToTeamTemplate } from '../../templates/emails/auth/added-to-team.template.ts';
import { logger } from '../../config/logger.ts';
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
  logger.info(
    { email: input.email, name: input.name, languagePref: input.languagePref },
    '[INVITE] generating magic link',
  );
  try {
    await auth.api.signInMagicLink({
      body: {
        email: input.email,
        name: input.name,
        newUserCallbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
        callbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
      },
      headers: new Headers({ 'Content-Type': 'application/json' }),
    });
  } catch (error) {
    logger.error(
      { email: input.email, err: error },
      '[INVITE] magic link generation failed',
    );
    throw error;
  }

  const uglyUrl = magicLinkUrls.get(input.email) || '';
  magicLinkUrls.delete(input.email);

  if (!uglyUrl) {
    logger.error(
      { email: input.email },
      '[INVITE] magic link URL missing after generation — email not sent',
    );
    return '';
  }

  const parsed = new URL(uglyUrl);
  const token = parsed.searchParams.get('token');
  logger.info(
    { email: input.email, hasToken: Boolean(token) },
    '[INVITE] magic link generated',
  );

  // Only the newest invite may work, and nothing an earlier one created.
  if (token) {
    await cancelInvites(input.email, { keepToken: token });
    await cancelLeftoverLogin(input.email);
  }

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
      logger.error(
        {
          email: input.email,
          provider: 'hostinger-smtp',
          error: emailRes.error ?? 'Unknown error',
        },
        '[INVITE] email delivery failed',
      );
    } else {
      logger.info(
        {
          email: input.email,
          provider: 'hostinger-smtp',
          messageId: emailRes.messageId ?? 'n/a',
        },
        '[INVITE] email sent successfully',
      );
    }
  } catch (error) {
    logger.error(
      { email: input.email, provider: 'hostinger-smtp', err: error },
      '[INVITE] email send threw an error',
    );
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
    .where(and(invitesForEmail(email), gt(verification.expiresAt, new Date())))
    .orderBy(desc(verification.createdAt))
    .limit(1);

  if (!ver) return undefined;
  const baseUrl = config.frontendBaseUrl.replace(/\/+$/, '');
  return `${baseUrl}/${languagePref}/invite/token?token=${inviteTokenFromIdentifier(ver.identifier)}`;
}

// ============================================================================
// Employee creation transaction (Admin invite - admin fields only)
// ============================================================================
