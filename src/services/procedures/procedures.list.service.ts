import {
  SQL,
  and,
  desc,
  eq,
  inArray,
  sql,
  count,
  ilike,
  or,
  ne,
} from 'drizzle-orm';
import {
  formatPaginatedResult,
  type PaginatedResult,
} from '../../shared/utils/pagination.ts';
import { db } from '../../db/client.ts';
import {
  procedures,
  procedureReviews,
  type ProcedureStatus,
} from '../../db/index.ts';

import { subcategories } from '../../db/subcategories.schema.ts';
import { categories } from '../../db/categories.schema.ts';

import { employees } from '../../db/employee.schema.ts';

import { autoArchiveExpiredPromos } from './procedures.lifecycle.service.ts';
import type { PublicProcedure } from './procedures.shared.ts';

import { publicProcedure } from './procedures.shared.ts';

export async function listProcedures(
  filter: {
    status?: ProcedureStatus | undefined;
    isPromo?: boolean | undefined;
    stationIds?: string[] | undefined;
    assignedEmployeeId?: string | undefined;
    procedureIds?: string[] | undefined;
    scope?: string | undefined;
    subcategoryIds?: string[] | undefined;
    categoryIds?: string[] | undefined;
    categoryType?: string | undefined;
    search?: string | undefined;
    includeBody?: boolean | undefined;
    employeeId?: string | undefined;
    showInListing?: boolean | undefined;
  } = {},
  page: number = 1,
  limit: number = 10,
): Promise<PaginatedResult<PublicProcedure>> {
  // 1. Auto-archive any expired promo dishes in background so read queries are not blocked
  void autoArchiveExpiredPromos();

  const conditions: SQL[] = [];

  if (filter.procedureIds && filter.procedureIds.length > 0) {
    conditions.push(inArray(procedures.id, filter.procedureIds));
  }

  if (filter.status) {
    conditions.push(eq(procedures.status, filter.status));
  } else if (filter.assignedEmployeeId) {
    // Non-admin employee views must never include archived procedures
    conditions.push(ne(procedures.status, 'archived'));
  }

  if (filter.isPromo === true || filter.scope === 'promos') {
    conditions.push(eq(procedures.isPromo, true));
    // Must be currently active (started and not expired)
    conditions.push(
      sql`(${procedures.promoStartsAt} IS NULL OR ${procedures.promoStartsAt} <= NOW())`,
    );
    conditions.push(
      sql`(${procedures.promoExpiresAt} IS NULL OR ${procedures.promoExpiresAt} > NOW())`,
    );
  } else if (filter.isPromo === false) {
    conditions.push(eq(procedures.isPromo, false));
  }

  let completedCourseMatchForListing: SQL | undefined;

  if (filter.assignedEmployeeId) {
    const empId = filter.assignedEmployeeId;
    const hasStations = filter.stationIds && filter.stationIds.length > 0;
    const userMatch = sql`coalesce(${procedures.assignUsers}, ARRAY[]::uuid[]) && ARRAY[${empId}::uuid]`;
    const stationMatch = hasStations
      ? sql`coalesce(${procedures.stationIds}, ARRAY[]::uuid[]) && ARRAY[${sql.join(
          filter.stationIds!.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]`
      : undefined;

    if (filter.scope === 'mine') {
      conditions.push(userMatch);
    } else if (filter.scope === 'promos') {
      // Active promo dishes are visible kitchen-wide for all staff
      conditions.push(sql`${procedures.isPromo} = true`);
    } else {
      // Employees can see procedures assigned to them or their stations,
      // as well as procedures referenced by completed assigned courses
      // (even if the procedure's stations don't match the employee's stations).
      const completedCourseProcedureMatch = sql`EXISTS (
        SELECT 1 FROM training_chapters tc
        JOIN training_course_assignments tca ON tca.course_id = tc.course_id
        WHERE tca.employee_id = ${empId}::uuid
          AND tca.course_completed_at IS NOT NULL
          AND (
            tc.procedure_id = ${procedures.id}
            OR (
              ${procedures.rootProcedureId} IS NOT NULL
              AND tc.procedure_id = ${procedures.rootProcedureId}
            )
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(tc.blocks) AS blk
              WHERE blk->>'kind' = 'linked_procedures'
                AND (
                  blk->'procedureIds' @> jsonb_build_array(${procedures.id}::text)
                  OR (${procedures.rootProcedureId} IS NOT NULL AND blk->'procedureIds' @> jsonb_build_array(${procedures.rootProcedureId}::text))
                )
            )
          )
          AND (${procedures.rootProcedureId} IS NULL OR ${procedures.id} = ${procedures.rootProcedureId})
      )`;
      completedCourseMatchForListing = completedCourseProcedureMatch;
      const visibilityMatches: SQL[] = [
        userMatch,
        completedCourseProcedureMatch,
      ];
      // Active published promo dishes are featured kitchen-wide for staff
      visibilityMatches.push(sql`${procedures.isPromo} = true`);
      if (stationMatch) {
        // Non-promo rows: station overlap
        visibilityMatches.push(
          sql`${procedures.isPromo} = false AND ${stationMatch}`,
        );
      }
      const kitchenWideMatch = sql`${procedures.isPromo} = false AND coalesce(array_length(${procedures.stationIds}, 1), 0) = 0`;
      visibilityMatches.push(kitchenWideMatch);

      conditions.push(or(...visibilityMatches)!);
    }
  } else if (filter.stationIds && filter.stationIds.length > 0) {
    conditions.push(
      sql`${procedures.stationIds} && ${sql`ARRAY[${sql.join(
        filter.stationIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]`}`,
    );
  }

  if (filter.subcategoryIds && filter.subcategoryIds.length > 0) {
    conditions.push(inArray(procedures.subcategoryId, filter.subcategoryIds));
  }

  if (filter.categoryIds && filter.categoryIds.length > 0) {
    conditions.push(inArray(subcategories.categoryId, filter.categoryIds));
  }

  if (filter.categoryType && filter.categoryType.trim().length > 0) {
    conditions.push(
      sql`lower(${categories.categoryType}) = lower(${filter.categoryType.trim()})`,
    );
  }

  if (filter.search) {
    conditions.push(
      or(
        ilike(procedures.titleEn, `%${filter.search}%`),
        ilike(procedures.titleEs, `%${filter.search}%`),
      )!,
    );
  }

  // Hide procedures with showInListing=false from employee directory listings,
  // unless the procedure is linked to a course the employee has completed.
  // Kitchen-wide procedures (no stationIds) are always visible regardless of showInListing.
  if (Boolean(filter.assignedEmployeeId) || filter.showInListing === true) {
    const kitchenWide = sql`coalesce(array_length(${procedures.stationIds}, 1), 0) = 0`;
    if (completedCourseMatchForListing) {
      conditions.push(
        or(
          eq(procedures.showInListing, true),
          completedCourseMatchForListing,
          kitchenWide,
        )!,
      );
    } else {
      conditions.push(or(eq(procedures.showInListing, true), kitchenWide)!);
    }
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const offset = (page - 1) * limit;

  const needsCategoryJoin = Boolean(
    (filter.categoryIds && filter.categoryIds.length > 0) ||
    (filter.categoryType && filter.categoryType.trim().length > 0),
  );

  const baseQuery = db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId));

  const rows = needsCategoryJoin
    ? await baseQuery
        .leftJoin(categories, eq(categories.id, subcategories.categoryId))
        .where(whereClause)
        .orderBy(desc(procedures.updatedAt))
        .limit(limit)
        .offset(offset)
    : await baseQuery
        .where(whereClause)
        .orderBy(desc(procedures.updatedAt))
        .limit(limit)
        .offset(offset);

  const baseCountQuery = db
    .select({ total: count() })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId));

  const [countRes] = needsCategoryJoin
    ? await baseCountQuery
        .leftJoin(categories, eq(categories.id, subcategories.categoryId))
        .where(whereClause)
    : await baseCountQuery.where(whereClause);

  const allAssignedIds = new Set<string>();
  for (const row of rows) {
    if (row.proc.assignUsers) {
      for (const uid of row.proc.assignUsers) {
        allAssignedIds.add(uid);
      }
    }
  }

  const userMap = new Map<string, { id: string; name: string }>();
  if (allAssignedIds.size > 0) {
    const userRows = await db
      .select({ id: employees.id, name: employees.name })
      .from(employees)
      .where(inArray(employees.id, Array.from(allAssignedIds)));
    for (const u of userRows) {
      userMap.set(u.id, u);
    }
  }

  const mapped = rows.map((row) => {
    const pub = publicProcedure(
      { ...row.proc, subcategory: row.subcategory },
      { includeBody: filter.includeBody ?? false },
    );

    if (filter.assignedEmployeeId) {
      pub.isDirectlyAssigned = Boolean(
        row.proc.assignUsers &&
        filter.assignedEmployeeId &&
        row.proc.assignUsers.includes(filter.assignedEmployeeId),
      );
      delete pub.assignUsers;
    } else if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
      pub.assignUsers = row.proc.assignUsers.map(
        (uid) => userMap.get(uid) ?? { id: uid, name: 'Unknown' },
      );
    }
    return pub;
  });
  if (filter.employeeId && rows.length > 0) {
    const reviewRows = await db
      .select({
        procedureId: procedureReviews.procedureId,
        reviewedRevision: procedureReviews.reviewedRevision,
      })
      .from(procedureReviews)
      .where(
        and(
          eq(procedureReviews.employeeId, filter.employeeId),
          inArray(
            procedureReviews.procedureId,
            rows.map((row) => row.proc.id),
          ),
        ),
      );
    const reviewedByProcedure = new Map(
      reviewRows.map((review) => [review.procedureId, review.reviewedRevision]),
    );
    for (const [i, row] of rows.entries()) {
      const reviewedRevision = reviewedByProcedure.get(row.proc.id);
      const procedure = mapped[i];
      if (procedure) {
        procedure.hasUnreviewedChanges =
          reviewedRevision !== undefined
            ? (row.proc.contentRevision ?? 1) > reviewedRevision
            : (row.proc.contentRevision ?? 1) > 1;
      }
    }
  }
  return formatPaginatedResult(mapped, countRes?.total ?? 0, page, limit);
}
