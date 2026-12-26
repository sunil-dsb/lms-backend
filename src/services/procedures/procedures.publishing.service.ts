import ApiError from '../../shared/utils/ApiError.ts';

import * as notificationsService from '../notifications/notifications.service.ts';
import { eq, inArray } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import { procedures } from '../../db/index.ts';

import { logger } from '../../config/logger.ts';
import { recordAudit, type AuditActor } from '../audit/audit.service.ts';

import { subcategories } from '../../db/schema/subcategories.schema.ts';

import { stations } from '../../db/schema/stations.schema.ts';

import type { PublicProcedure } from './procedures.shared.ts';

import {
  assertCanPublish,
  announcePromoIfActivated,
  assertValidAssignedEmployees,
  publicProcedure,
  resolveAssignedUsers,
  resolveProcedureNotificationRecipients,
  sendProcedurePublishedNotifications,
} from './procedures.shared.ts';

export interface UpdateProcedurePromoInput {
  isPromo: boolean;
  promoStartsAt?: string | null | undefined;
  promoExpiresAt?: string | null | undefined;
  promoAudience?: 'station' | 'everyone' | undefined;
  assignUsers?: string[] | undefined;
  stationIds?: string[] | undefined;
}

export async function updateProcedurePromo(
  id: string,
  input: UpdateProcedurePromoInput,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (input.stationIds && input.stationIds.length > 0) {
    const st = await db
      .select({ id: stations.id })
      .from(stations)
      .where(inArray(stations.id, input.stationIds));
    if (st.length !== input.stationIds.length) {
      throw Object.assign(new ApiError('Station not found', 404), {
        errorCode: 'STATION_NOT_FOUND',
      });
    }
  }

  if (input.assignUsers && input.assignUsers.length > 0) {
    await assertValidAssignedEmployees(input.assignUsers);
  }

  await db
    .update(procedures)
    .set({
      isPromo: input.isPromo,
      promoStartsAt:
        input.isPromo && input.promoStartsAt
          ? new Date(input.promoStartsAt)
          : null,
      promoExpiresAt:
        input.isPromo && input.promoExpiresAt
          ? new Date(input.promoExpiresAt)
          : null,
      promoAudience: input.isPromo
        ? (input.promoAudience ?? 'station')
        : 'station',
      // Promo configuration no longer edits employee assignments. Preserve the
      // procedure's regular assignUsers unless a legacy caller explicitly sent
      // them; otherwise saving a promo used to wipe "Assigned to me" data.
      ...(input.assignUsers !== undefined && {
        assignUsers: input.isPromo ? input.assignUsers : null,
      }),
      // Station targeting reuses procedures.station_ids (the same stations
      // picked in the promo modal / procedure Access step).
      ...(input.stationIds !== undefined && {
        stationIds: input.stationIds.length > 0 ? input.stationIds : null,
        showInListing: input.stationIds.length === 0,
      }),
    })
    .where(eq(procedures.id, id));

  const [row] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!row) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: row.proc.titleEn,
    action: 'update',
    changes: {
      isPromo: {
        from: existing.proc.isPromo,
        to: row.proc.isPromo,
      },
    },
  });

  announcePromoIfActivated({
    procedureId: id,
    titleEn: row.proc.titleEn,
    slug: row.proc.slug,
    status: row.proc.status,
    isPromo: row.proc.isPromo,
    promoStartsAt: row.proc.promoStartsAt,
    promoExpiresAt: row.proc.promoExpiresAt,
    promoAudience: row.proc.promoAudience,
    stationIds: row.proc.stationIds,
    wasPromo: existing.proc.isPromo === true,
  });

  const pub = publicProcedure({ ...row.proc, subcategory: row.subcategory });
  if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  }
  return pub;
}

/** Publish a procedure (draft → published).
 *  Throws 404 when the id doesn't exist, 409 when already published or archived. */
export async function publishProcedure(
  id: string,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (existing.proc.status === 'published') {
    throw Object.assign(new ApiError('Procedure is already published', 409), {
      errorCode: 'ALREADY_PUBLISHED',
    });
  }

  if (existing.proc.status === 'archived') {
    throw Object.assign(
      new ApiError(
        'Archived procedure cannot be published. Unarchive it first.',
        409,
      ),
      { errorCode: 'ARCHIVED' },
    );
  }

  if (
    (existing.proc.version ?? 1) > 1 &&
    !existing.proc.changeSummaryEn?.trim() &&
    !existing.proc.changeSummaryEs?.trim()
  ) {
    throw Object.assign(
      new ApiError(
        'Add a short change summary before publishing procedure updates',
        400,
      ),
      { errorCode: 'PROCEDURE_CHANGE_SUMMARY_REQUIRED' },
    );
  }

  const hasStations = (existing.proc.stationIds ?? []).length > 0;
  const isGeneral = !hasStations && existing.proc.showInListing !== false;

  await assertCanPublish({
    titleEn: existing.proc.titleEn,
    titleEs: existing.proc.titleEs,
    purposeEn: existing.proc.purposeEn,
    purposeEs: existing.proc.purposeEs,
    subcategoryId: existing.proc.subcategoryId,
    stationIds: existing.proc.stationIds,
    assignUsers: existing.proc.assignUsers,
    isGeneral,
    blocksEn: existing.proc.blocksEn,
    blocksEs: existing.proc.blocksEs,
  });

  const now = new Date();
  const isFirstPublish =
    (existing.proc.version ?? 1) === 1 && !existing.proc.previousStatus;
  await db
    .update(procedures)
    .set({
      status: 'published',
      showInListing: isGeneral,
      ...(isFirstPublish && {
        createdAt: now,
        contentRevision: 1,
        previousBlocksEn: null,
        previousBlocksEs: null,
      }),
      updatedAt: now,
    })
    .where(eq(procedures.id, id));

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: existing.proc.titleEn,
    action: 'publish',
    changes: {
      status: { from: existing.proc.status, to: 'published' },
    },
  });

  // Notify everyone affected:
  // - Audience: employees who can see the procedure (station / assignment rules).
  // - Oversight: all super admins + all active supervisors/managers.
  // Deduped, and the actor is never notified about their own action.
  if (existing.proc.isPromo) {
    resolveProcedureNotificationRecipients({
      assignUsers: existing.proc.assignUsers,
      stationIds: existing.proc.stationIds,
      actorUserId: actor?.userId,
    })
      .then((userIds) => {
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(userIds, 'promo_announcement', {
          title: `New promo dish: ${existing.proc.titleEn}`,
          message: `"${existing.proc.titleEn}" is now live. Please review it.`,
          actionUrl: `/procedures/${existing.proc.slug}`,
          metadata: {
            procedureId: id,
            procedureTitle: existing.proc.titleEn,
            slug: existing.proc.slug,
          },
        });
      })
      .catch((err) => {
        logger.error(
          { err, procedureId: id },
          'Failed to send procedure notifications',
        );
      });
  } else {
    sendProcedurePublishedNotifications({
      procedureId: id,
      titleEn: existing.proc.titleEn,
      slug: existing.proc.slug,
      assignUsers: existing.proc.assignUsers,
      stationIds: existing.proc.stationIds,
      actorUserId: actor?.userId,
      isUpdate: !isFirstPublish,
    }).catch((err) => {
      logger.error(
        { err, procedureId: id },
        'Failed to send procedure notifications',
      );
    });
  }

  // Publishing a promo (draft → live) is the moment it becomes available.
  announcePromoIfActivated({
    procedureId: id,
    titleEn: existing.proc.titleEn,
    slug: existing.proc.slug,
    status: 'published',
    isPromo: existing.proc.isPromo,
    promoStartsAt: existing.proc.promoStartsAt,
    promoExpiresAt: existing.proc.promoExpiresAt,
    promoAudience: existing.proc.promoAudience,
    stationIds: existing.proc.stationIds,
    wasPromo: false,
  });

  return publicProcedure({
    ...existing.proc,
    status: 'published',
    updatedAt: now,
    subcategory: existing.subcategory,
  });
}

/** Delete a procedure by ID.
 *  Also cascade deletes any quiz linked to this procedure.
 *  Throws 404 when the id doesn't exist. */
