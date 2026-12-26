import ApiError from '../../shared/utils/ApiError.ts';
import crypto from 'node:crypto';
import * as notificationsService from '../notifications/notifications.service.ts';
import { eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import { procedures, procedureRevisionHistory } from '../../db/index.ts';

import { logger } from '../../config/logger.ts';
import {
  recordAudit,
  diffChanges,
  type AuditActor,
} from '../audit/audit.service.ts';
import {
  procedureBodySchema,
  type UpdateProcedureInput,
} from '../../db/schema/procedures.schema.ts';
import { subcategories } from '../../db/schema/subcategories.schema.ts';
import { categories } from '../../db/schema/categories.schema.ts';
import { stations } from '../../db/schema/stations.schema.ts';
import { employees } from '../../db/schema/employees.schema.ts';
import { trainingChapters } from '../../db/schema/training-chapters.schema.ts';
import { updateCourse } from '../courses/courses.service.ts';
import { pruneProcedureVersions } from '../versioning/version-limit.service.ts';

import type { PublicProcedure } from './procedures.shared.ts';

import {
  assertCanPublish,
  assertRecipeIngredientsAlign,
  announcePromoIfActivated,
  publicProcedure,
  resolveAssignedUsers,
  resolveAssignedEmployeeUserIds,
  sendProcedurePublishedNotifications,
} from './procedures.shared.ts';

export async function updateProcedure(
  id: string,
  input: UpdateProcedureInput,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select()
    .from(procedures)
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  let bodyEn, bodyEs;

  if (input.bodyEn !== undefined) {
    bodyEn = procedureBodySchema.parse(input.bodyEn);
    assertRecipeIngredientsAlign(bodyEn.blocks, 'en');
  }

  if (input.bodyEs !== undefined) {
    bodyEs = procedureBodySchema.parse(input.bodyEs);
    assertRecipeIngredientsAlign(bodyEs.blocks, 'es');
  }

  const targetStatus = input.status ?? existing.status;

  // Scope is controlled per procedure. General procedures force no stations;
  // station-specific procedures keep their selected stations. Legacy rows
  // whose showInListing drifted are normalized from their stationIds.
  const existingStationIds = existing.stationIds ?? [];
  const nextStationIds =
    input.stationIds !== undefined
      ? (input.stationIds ?? [])
      : existingStationIds;
  // Scope is controlled per procedure. Non-empty stations always mean
  // station-specific, even if a legacy client still sends showInListing=true;
  // this protects existing procedures from being generalized on a partial
  // update. With no stations, an explicit showInListing decides; otherwise
  // preserve the row's existing scope (legacy rows with no flag were general).
  const targetIsGeneral =
    nextStationIds.length > 0
      ? false
      : input.showInListing !== undefined
        ? input.showInListing
        : existing.showInListing !== false;
  if (targetIsGeneral) {
    input.stationIds = [];
  }

  if (targetStatus === 'published') {
    await assertCanPublish({
      titleEn: input.titleEn ?? existing.titleEn,
      titleEs: input.titleEs ?? existing.titleEs,
      purposeEn: input.purposeEn ?? existing.purposeEn,
      purposeEs: input.purposeEs ?? existing.purposeEs,
      subcategoryId:
        input.subcategoryId !== undefined
          ? input.subcategoryId
          : existing.subcategoryId,
      stationIds:
        input.stationIds !== undefined ? input.stationIds : existing.stationIds,
      assignUsers:
        input.assignUsers !== undefined
          ? input.assignUsers
          : existing.assignUsers,
      isGeneral: targetIsGeneral,
      blocksEn: bodyEn ?? existing.blocksEn,
      blocksEs: bodyEs ?? existing.blocksEs,
    });
  }

  // Category type no longer controls station scope; only verify the picked
  // subcategory exists and its parent category is not archived.
  if (input.subcategoryId !== undefined && input.subcategoryId !== null) {
    const [subcat] = await db
      .select({
        id: subcategories.id,
        categoryStatus: categories.status,
      })
      .from(subcategories)
      .innerJoin(categories, eq(categories.id, subcategories.categoryId))
      .where(eq(subcategories.id, input.subcategoryId))
      .limit(1);
    if (!subcat) {
      throw Object.assign(new ApiError('Subcategory not found', 404), {
        errorCode: 'SUBCATEGORY_NOT_FOUND',
      });
    }
    if (subcat.categoryStatus === 'archived') {
      throw Object.assign(
        new ApiError(
          'Cannot assign procedure to a subcategory of an archived category',
          400,
        ),
        { errorCode: 'CATEGORY_ARCHIVED' },
      );
    }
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
    const assigned = await db
      .select({ id: employees.id, role: employees.role })
      .from(employees)
      .where(
        sql`${employees.id} = ANY(ARRAY[${sql.join(
          input.assignUsers.map((uid) => sql`${uid}::uuid`),
          sql`, `,
        )}])`,
      );

    if (assigned.length !== input.assignUsers.length) {
      throw Object.assign(
        new ApiError('One or more assigned users do not exist', 400),
        { errorCode: 'ASSIGNED_USER_NOT_FOUND' },
      );
    }
    const invalidRoles = assigned.filter(
      (a) => a.role !== 'employee' && a.role !== 'supervisor',
    );
    if (invalidRoles.length > 0) {
      throw Object.assign(
        new ApiError(
          'Only employees and supervisors can be assigned to procedures',
          400,
        ),
        { errorCode: 'INVALID_ASSIGNED_USER_ROLE' },
      );
    }
  }

  const contentOrQuizChanged =
    (input.titleEn !== undefined && input.titleEn !== existing.titleEn) ||
    (input.titleEs !== undefined && input.titleEs !== existing.titleEs) ||
    (input.purposeEn !== undefined && input.purposeEn !== existing.purposeEn) ||
    (input.purposeEs !== undefined && input.purposeEs !== existing.purposeEs) ||
    (input.procedureImage !== undefined &&
      input.procedureImage !== existing.procedureImage) ||
    (input.quizId !== undefined && input.quizId !== existing.quizId) ||
    (bodyEn !== undefined &&
      JSON.stringify(bodyEn) !== JSON.stringify(existing.blocksEn)) ||
    (bodyEs !== undefined &&
      JSON.stringify(bodyEs) !== JSON.stringify(existing.blocksEs));

  const procedureBodyChanged =
    (bodyEn !== undefined &&
      JSON.stringify(bodyEn) !== JSON.stringify(existing.blocksEn)) ||
    (bodyEs !== undefined &&
      JSON.stringify(bodyEs) !== JSON.stringify(existing.blocksEs));

  if (
    existing.status === 'published' &&
    input.createNewVersion === true &&
    !input.changeSummaryEn?.trim() &&
    !input.changeSummaryEs?.trim()
  ) {
    throw Object.assign(
      new ApiError(
        'Add a short change summary before publishing procedure updates',
        400,
      ),
      { errorCode: 'PROCEDURE_CHANGE_SUMMARY_REQUIRED' },
    );
  }

  // Validate first so a rejected version update cannot leave an archive row
  // behind without publishing the updated procedure.
  const rootId = existing.rootProcedureId ?? existing.id;

  const now = new Date();
  const isFirstPublish =
    existing.status === 'draft' &&
    targetStatus === 'published' &&
    (existing.version ?? 1) === 1 &&
    !existing.previousStatus;

  const shouldBumpUpdatedAt =
    isFirstPublish || input.createNewVersion === true || contentOrQuizChanged;

  const procedureUpdate = {
    ...(input.titleEn !== undefined && { titleEn: input.titleEn }),
    ...(input.titleEs !== undefined && { titleEs: input.titleEs }),
    ...(input.purposeEn !== undefined && { purposeEn: input.purposeEn }),
    ...(input.purposeEs !== undefined && { purposeEs: input.purposeEs }),
    ...(input.subcategoryId !== undefined && {
      subcategoryId: input.subcategoryId,
    }),
    ...(input.stationIds !== undefined && { stationIds: input.stationIds }),
    ...(input.quizId !== undefined && { quizId: input.quizId }),
    ...(input.procedureImage !== undefined && {
      procedureImage: input.procedureImage,
    }),
    ...(input.assignUsers !== undefined && {
      assignUsers: input.assignUsers,
    }),
    ...(input.isPromo !== undefined && { isPromo: input.isPromo }),
    ...(input.promoExpiresAt !== undefined && {
      promoExpiresAt: input.promoExpiresAt
        ? new Date(input.promoExpiresAt)
        : null,
    }),
    ...(input.promoAudience !== undefined && {
      promoAudience: input.promoAudience,
    }),
    ...(input.promoStartsAt !== undefined && {
      promoStartsAt: input.promoStartsAt ? new Date(input.promoStartsAt) : null,
    }),
    ...(input.status !== undefined && {
      status: input.status,
      previousStatus: null,
    }),
    ...(input.createNewVersion === true && {
      version: (existing.version ?? 1) + 1,
      rootProcedureId: rootId,
    }),
    showInListing: targetIsGeneral,
    ...(input.changeSummaryEn !== undefined && {
      changeSummaryEn: input.changeSummaryEn,
    }),
    ...(input.changeSummaryEs !== undefined && {
      changeSummaryEs: input.changeSummaryEs,
    }),
    ...(bodyEn !== undefined && { blocksEn: bodyEn }),
    ...(bodyEs !== undefined && { blocksEs: bodyEs }),
    // Keep the prior body and revision history only for published procedures
    // (draft edits must not trigger "Review changes" on first publish).
    ...(existing.status !== 'draft' &&
      procedureBodyChanged && {
        previousBlocksEn: existing.blocksEn,
        previousBlocksEs: existing.blocksEs,
      }),
    ...(existing.status !== 'draft' &&
      contentOrQuizChanged && {
        contentRevision: (existing.contentRevision ?? 1) + 1,
      }),
    ...(isFirstPublish && {
      createdAt: now,
      contentRevision: 1,
      previousBlocksEn: null,
      previousBlocksEs: null,
    }),
    ...(shouldBumpUpdatedAt && { updatedAt: now }),
  };

  // One transaction: lock the live row, snapshot the version being replaced,
  // save the new content, then FIFO-prune the oldest archived versions. If
  // anything fails, no stray snapshot or extra version is left behind.
  await db.transaction(async (tx) => {
    await tx
      .select({ id: procedures.id })
      .from(procedures)
      .where(eq(procedures.id, id))
      .for('update');

    if (input.createNewVersion === true) {
      const archiveSlug = `${existing.slug}-v${existing.version ?? 1}-${crypto.randomUUID().slice(0, 6)}`;
      await tx.insert(procedures).values({
        id: crypto.randomUUID(),
        slug: archiveSlug,
        titleEn: existing.titleEn,
        titleEs: existing.titleEs,
        purposeEn: existing.purposeEn,
        purposeEs: existing.purposeEs,
        subcategoryId: existing.subcategoryId,
        stationIds: existing.stationIds,
        quizId: existing.quizId,
        procedureImage: existing.procedureImage,
        assignUsers: existing.assignUsers,
        status: 'archived',
        version: existing.version ?? 1,
        rootProcedureId: rootId,
        showInListing: false,
        changeSummaryEn: existing.changeSummaryEn,
        changeSummaryEs: existing.changeSummaryEs,
        blocksEn: existing.blocksEn,
        blocksEs: existing.blocksEs,
        isPromo: false,
        promoExpiresAt: null,
        promoStartsAt: null,
        promoAudience: existing.promoAudience ?? 'station',
        createdBy: existing.createdBy,
        createdAt: existing.createdAt,
        updatedAt: new Date(),
      });
    }

    if (
      existing.status !== 'draft' &&
      procedureBodyChanged &&
      contentOrQuizChanged
    ) {
      const revision = (existing.contentRevision ?? 1) + 1;
      await tx
        .update(procedures)
        .set(procedureUpdate)
        .where(eq(procedures.id, id));
      await tx.insert(procedureRevisionHistory).values({
        procedureId: id,
        revision,
        previousBlocksEn: existing.blocksEn,
        previousBlocksEs: existing.blocksEs,
      });
    } else {
      await tx
        .update(procedures)
        .set(procedureUpdate)
        .where(eq(procedures.id, id));
    }

    if (input.createNewVersion === true) {
      // Hard cap: keep the newest MAX_LINEAGE_VERSIONS. Deleted versions are
      // permanently removed, so each prune is recorded in the audit log.
      const pruned = await pruneProcedureVersions(tx, rootId, id);
      for (const victim of pruned) {
        await recordAudit({
          actor,
          executor: tx,
          itemType: 'procedure',
          itemId: victim.id,
          itemName: `${existing.titleEn} (v${victim.version})`,
          action: 'delete',
          changes: { version: { from: victim.version, to: null } },
        });
      }
    }
  });

  const [row] = await db
    .select({
      proc: procedures,
      subcategory: subcategories,
    })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!row) {
    throw Object.assign(new ApiError('Updated procedure not found', 500), {
      errorCode: 'INTERNAL_ERROR',
    });
  }
  const pub = publicProcedure({
    ...row.proc,
    subcategory: row.subcategory,
  });
  if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  }

  const changes = diffChanges(
    existing as unknown as Record<string, unknown>,
    row.proc as unknown as Record<string, unknown>,
    [
      'titleEn',
      'titleEs',
      'purposeEn',
      'purposeEs',
      'status',
      'subcategoryId',
      'stationIds',
      'assignUsers',
      'isPromo',
      'blocksEn',
      'blocksEs',
    ],
  );
  if (changes) {
    await recordAudit({
      actor,
      itemType: 'procedure',
      itemId: id,
      itemName: row.proc.titleEn,
      action: 'update',
      changes,
    });
  }

  // Notify everyone affected when a live procedure's content changes:
  // employees who can see it, all super admins, and all active supervisors /
  // managers. Edits to an *already published* procedure used to save silently:
  // employees saw the "Review changes" badge yet never received a bell.
  const contentChanged =
    contentOrQuizChanged || input.createNewVersion === true;
  const promoJustActivated = Boolean(row.proc.isPromo && !existing.isPromo);
  const prevAssignedSet = new Set(existing.assignUsers ?? []);
  const newlyAssignedEmployeeIds = (row.proc.assignUsers ?? []).filter(
    (empId) => !prevAssignedSet.has(empId),
  );
  if (targetStatus === 'published' && contentChanged && !promoJustActivated) {
    const wasPublished = existing.status === 'published';
    sendProcedurePublishedNotifications({
      procedureId: id,
      titleEn: row.proc.titleEn,
      slug: row.proc.slug,
      revision: row.proc.contentRevision ?? 1,
      assignUsers: row.proc.assignUsers,
      stationIds: row.proc.stationIds,
      actorUserId: actor?.userId,
      isUpdate: wasPublished,
      newlyAssignedEmployeeIds,
    }).catch((err) => {
      logger.error(
        { err, procedureId: id },
        'Failed to send procedure update notifications',
      );
    });
  } else if (
    targetStatus === 'published' &&
    newlyAssignedEmployeeIds.length > 0 &&
    !promoJustActivated
  ) {
    resolveAssignedEmployeeUserIds(newlyAssignedEmployeeIds, actor?.userId)
      .then((assignedUserIds) => {
        if (assignedUserIds.length === 0) return;
        return notificationsService.notifyMany(
          assignedUserIds,
          'procedure_published',
          {
            title: `Procedure assigned to you: ${row.proc.titleEn}`,
            message: `"${row.proc.titleEn}" has been assigned to you. Please review it.`,
            actionUrl: `/procedures/${row.proc.slug}`,
            metadata: {
              procedureId: id,
              procedureTitle: row.proc.titleEn,
              slug: row.proc.slug,
              revision: row.proc.contentRevision ?? 1,
              assigned: true,
            },
          },
        );
      })
      .catch((err) => {
        logger.error(
          { err, procedureId: id },
          'Failed to send procedure assignment notifications',
        );
      });
  }

  // A promo dish gets its own announcement instead of the generic procedure
  // notification when it first goes live.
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
    wasPromo: existing.isPromo === true,
  });

  // If requested, also create a new version for any course linking this procedure
  if (input.createNewVersion === true && input.bumpLinkedCourses === true) {
    try {
      const linkedChapters = await db
        .select({ courseId: trainingChapters.courseId })
        .from(trainingChapters)
        .where(eq(trainingChapters.procedureId, id));

      const linkedCourseIds = Array.from(
        new Set(linkedChapters.map((c) => c.courseId).filter(Boolean)),
      );

      for (const courseId of linkedCourseIds) {
        await updateCourse(
          courseId,
          {
            createNewVersion: true,
            changeSummaryEn: `Updated linked procedure: ${input.titleEn || existing.titleEn}`,
            changeSummaryEs: `Procedimiento vinculado actualizado: ${input.titleEs || existing.titleEs}`,
          },
          actor,
        );
      }
    } catch (err) {
      logger.warn(
        `Failed to auto-bump linked courses for procedure ${id}: ${err}`,
      );
    }
  }

  return pub;
}

/**
 * Automatically archives promo dishes whose expiration date has passed.
 * Once archived, they are no longer visible on the kitchen floor or to employees.
 */
