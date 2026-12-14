import ApiError from '../../shared/utils/ApiError.ts';

import { and, desc, eq, gt, sql, or } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  procedures,
  procedureReviews,
  procedureRevisionHistory,
} from '../../db/index.ts';
import { trainingCourseAssignments } from '../../db/schema/training-course-assignments.schema.ts';

import { subcategories } from '../../db/subcategories.schema.ts';

import { trainingChapters } from '../../db/schema/training-chapters.schema.ts';

import type { PublicProcedure } from './procedures.shared.ts';

import {
  parseStoredBody,
  publicProcedure,
  resolveAssignedUsers,
} from './procedures.shared.ts';
import { listProcedures } from './procedures.list.service.ts';

async function checkSupervisorProcedureVisibility(
  employeeId: string,
  procedureId: string,
  trainingCourseId?: string,
): Promise<boolean> {
  // First, check standard visibility (completed courses, etc.)
  const standardVisible = await listProcedures(
    {
      assignedEmployeeId: employeeId,
      procedureIds: [procedureId],
    },
    1,
    1,
  );
  if (standardVisible.items.length > 0) return true;

  // If no trainingCourseId context, standard visibility is the only check
  if (!trainingCourseId) return false;

  // Verify the employee is assigned to this course
  const [assignment] = await db
    .select({ id: trainingCourseAssignments.id })
    .from(trainingCourseAssignments)
    .where(
      and(
        eq(trainingCourseAssignments.employeeId, employeeId),
        eq(trainingCourseAssignments.courseId, trainingCourseId),
      ),
    )
    .limit(1);
  if (!assignment) return false;

  // Get the procedure's rootProcedureId (if any)
  const [procRow] = await db
    .select({ rootProcedureId: procedures.rootProcedureId })
    .from(procedures)
    .where(eq(procedures.id, procedureId))
    .limit(1);
  const rootProcId = procRow?.rootProcedureId ?? null;

  // Check if the procedure is linked to this course (via chapters)
  const conditions = [
    eq(trainingChapters.courseId, trainingCourseId),
    or(
      eq(trainingChapters.procedureId, procedureId),
      ...(rootProcId ? [eq(trainingChapters.procedureId, rootProcId)] : []),
      sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(training_chapters.blocks) AS blk
        WHERE blk->>'kind' = 'linked_procedures'
          AND blk->'procedureIds' @> jsonb_build_array(${procedureId}::text)
      )`,
    ),
  ];

  const linked = await db
    .select({ id: trainingChapters.id })
    .from(trainingChapters)
    .where(and(...conditions))
    .limit(1);

  return linked.length > 0;
}

/** Fetch a single procedure by slug (used by the public doc view). Returns
 *  `null` when the slug doesn't match anything ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â the caller decides whether
 *  404 or just an empty result. Works for both drafts and published;
 *  status-based gating happens at the route layer. */
export async function getProcedureBySlug(
  slug: string,
  actor?:
    | {
        role?: string | undefined;
        employeeId?: string | undefined;
        isSuperAdmin?: boolean | undefined;
        /** Optional: course assignment context. If provided, the procedure is
         *  visible if linked to this course assignment (even if not completed). */
        trainingCourseId?: string | undefined;
      }
    | undefined,
): Promise<PublicProcedure | null> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      slug,
    );
  const condition = isUuid
    ? or(eq(procedures.id, slug), eq(procedures.slug, slug))
    : eq(procedures.slug, slug);

  const [row] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(condition)
    .limit(1);
  if (!row) return null;

  // Auto-archive promo dish if expired
  if (
    row.proc.isPromo &&
    row.proc.promoExpiresAt &&
    new Date(row.proc.promoExpiresAt).getTime() <= Date.now() &&
    row.proc.status !== 'archived'
  ) {
    const now = new Date();
    await db
      .update(procedures)
      .set({
        previousStatus: row.proc.status,
        status: 'archived',
        updatedAt: now,
      })
      .where(eq(procedures.id, row.proc.id));
    row.proc.status = 'archived';
  }

  const isAdmin =
    Boolean(actor?.isSuperAdmin) ||
    actor?.role === 'super_admin' ||
    actor?.role === 'manager';

  // Archived procedures are not visible to regular employees
  if (!isAdmin && row.proc.status === 'archived') {
    return null;
  }

  // Supervisors have no stations, so direct URLs must still respect the
  // employee-style visibility rules: general/kitchen-wide rows, promos,
  // explicitly assigned rows, and procedures linked to completed courses.
  // Additionally, if accessing in the context of a specific course assignment
  // (trainingCourseId), allow procedures linked to that assignment even if
  // the course is not yet completed (e.g., chapter procedure during study).
  if (actor?.role === 'supervisor' && actor.employeeId) {
    const isVisible = await checkSupervisorProcedureVisibility(
      actor.employeeId,
      row.proc.id,
      actor.trainingCourseId,
    );
    if (!isVisible) return null;
  }

  const pub = publicProcedure({ ...row.proc, subcategory: row.subcategory });

  if (!isAdmin && actor?.employeeId) {
    const [review] = await db
      .select({ reviewedRevision: procedureReviews.reviewedRevision })
      .from(procedureReviews)
      .where(
        and(
          eq(procedureReviews.employeeId, actor.employeeId),
          eq(procedureReviews.procedureId, row.proc.id),
        ),
      )
      .limit(1);
    const reviewedRevision = review?.reviewedRevision;
    const effectiveReviewedRevision = reviewedRevision ?? 1;
    pub.hasUnreviewedChanges =
      reviewedRevision !== undefined
        ? (row.proc.contentRevision ?? 1) > reviewedRevision
        : (row.proc.contentRevision ?? 1) > 1;
    if (pub.hasUnreviewedChanges) {
      const [firstPendingBodyChange] = await db
        .select({
          previousBlocksEn: procedureRevisionHistory.previousBlocksEn,
          previousBlocksEs: procedureRevisionHistory.previousBlocksEs,
        })
        .from(procedureRevisionHistory)
        .where(
          and(
            eq(procedureRevisionHistory.procedureId, row.proc.id),
            gt(procedureRevisionHistory.revision, effectiveReviewedRevision),
          ),
        )
        .orderBy(procedureRevisionHistory.revision)
        .limit(1);
      if (firstPendingBodyChange) {
        pub.previousBodyEn = firstPendingBodyChange.previousBlocksEn
          ? parseStoredBody(
              firstPendingBodyChange.previousBlocksEn,
              `${row.proc.id}/pendingPreviousBlocksEn`,
            )
          : null;
        pub.previousBodyEs = firstPendingBodyChange.previousBlocksEs
          ? parseStoredBody(
              firstPendingBodyChange.previousBlocksEs,
              `${row.proc.id}/pendingPreviousBlocksEs`,
            )
          : null;
      }
    } else {
      pub.previousBodyEn = null;
      pub.previousBodyEs = null;
    }
  }

  if (isAdmin) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  } else {
    const employeeId = actor?.employeeId;
    pub.isDirectlyAssigned = Boolean(
      employeeId &&
      row.proc.assignUsers &&
      row.proc.assignUsers.includes(employeeId),
    );
    delete pub.assignUsers;
  }

  return pub;
}

/** Save the latest employee-reviewed procedure content revision. */
export async function markProcedureReviewed(
  idOrSlug: string,
  employeeId: string,
  requestedRevision: number,
): Promise<{ reviewedRevision: number }> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrSlug,
    );
  const [procedure] = await db
    .select({ id: procedures.id, contentRevision: procedures.contentRevision })
    .from(procedures)
    .where(isUuid ? eq(procedures.id, idOrSlug) : eq(procedures.slug, idOrSlug))
    .limit(1);
  if (!procedure) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  const currentRevision = procedure.contentRevision ?? 1;
  if (
    !Number.isInteger(requestedRevision) ||
    requestedRevision < 1 ||
    requestedRevision > currentRevision
  ) {
    throw Object.assign(new ApiError('Invalid procedure revision', 400), {
      errorCode: 'INVALID_INPUT',
    });
  }
  await db
    .insert(procedureReviews)
    .values({
      employeeId,
      procedureId: procedure.id,
      reviewedRevision: requestedRevision,
    })
    .onConflictDoUpdate({
      target: [procedureReviews.employeeId, procedureReviews.procedureId],
      set: {
        reviewedRevision: sql`greatest(${procedureReviews.reviewedRevision}, ${requestedRevision})`,
        reviewedAt: new Date(),
      },
    });
  return { reviewedRevision: requestedRevision };
}

/**
 * Returns all versions sharing the same root procedure lineage.
 * Ordered newest version first.
 */
export async function getProcedureVersions(
  idOrSlug: string,
): Promise<PublicProcedure[]> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrSlug,
    );

  let current = isUuid
    ? (
        await db
          .select({
            id: procedures.id,
            rootProcedureId: procedures.rootProcedureId,
          })
          .from(procedures)
          .where(eq(procedures.id, idOrSlug))
          .limit(1)
      )[0]
    : undefined;

  if (!current) {
    const [bySlug] = await db
      .select({
        id: procedures.id,
        rootProcedureId: procedures.rootProcedureId,
      })
      .from(procedures)
      .where(eq(procedures.slug, idOrSlug))
      .limit(1);
    current = bySlug;
  }

  if (!current) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  const rootId = current.rootProcedureId ?? current.id;

  const rows = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(
      or(eq(procedures.id, rootId), eq(procedures.rootProcedureId, rootId)),
    )
    .orderBy(desc(procedures.version), desc(procedures.updatedAt));

  return rows.map((r) =>
    publicProcedure({ ...r.proc, subcategory: r.subcategory }),
  );
}

/** Archive a procedure (draft ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ archived or published ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ archived).
 *  Saves the current status in `previousStatus` so it can be restored.
 *  Throws 404 when the id doesn't exist or the procedure is already archived. */
