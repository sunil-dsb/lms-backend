import {
  SQL,
  and,
  desc,
  eq,
  inArray,
  sql,
  count,
  ilike,
  lte,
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
  procedureRevisionHistory,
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
    search?: string | undefined;
    includeBody?: boolean | undefined;
    employeeId?: string | undefined;
    /** Supervisors see every active promo regardless of their stations. */
    viewerIsSupervisor?: boolean | undefined;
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

  if (filter.assignedEmployeeId) {
    const empId = filter.assignedEmployeeId;
    const hasStations = filter.stationIds && filter.stationIds.length > 0;
    const stationMatch = hasStations
      ? sql`coalesce(${procedures.stationIds}, ARRAY[]::uuid[]) && ARRAY[${sql.join(
          filter.stationIds!.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]`
      : undefined;

    // Promo dishes target the stations picked in the promo config (the
    // procedure's linked `station_ids`): employees only see a station-targeted
    // promo when one of their stations overlaps. `everyone` (or no stations
    // selected) keeps them kitchen-wide, and every supervisor sees all promos
    // regardless of station.
    const promoVisibleToViewer = filter.viewerIsSupervisor
      ? sql`true`
      : sql`(
          ${procedures.promoAudience} = 'everyone'
          OR coalesce(array_length(${procedures.stationIds}, 1), 0) = 0
          ${stationMatch ? sql`OR ${stationMatch}` : sql``}
        )`;
    const promoVisibility = sql`(${procedures.isPromo} = true AND ${promoVisibleToViewer})`;

    if (filter.scope === 'promos') {
      conditions.push(promoVisibility);
    } else {
      // Visibility is controlled per procedure:
      //  - General (no stationIds) → visible to every employee, no course gate.
      //  - Station-specific → only employees whose stations overlap, and once
      //    the procedure is linked to a course, only after completing that
      //    course. If it has no linked course yet, station match is enough.
      //  - Promo dishes → employees at the promo's selected stations, plus all
      //    supervisors; course completion does not gate an active promo.
      //  - Explicit assignUsers always grant visibility (no station or course
      //    completion gate), for both employees and supervisors.
      const linkedChapterCondition = sql`(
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
      )`;
      const rootMatch = sql`(${procedures.rootProcedureId} IS NULL OR ${procedures.id} = ${procedures.rootProcedureId})`;
      const completedCourseProcedureMatch = sql`EXISTS (
        SELECT 1 FROM training_chapters tc
        JOIN training_course_assignments tca ON tca.course_id = tc.course_id
        WHERE tca.employee_id = ${empId}::uuid
          AND tca.course_completed_at IS NOT NULL
          AND ${linkedChapterCondition}
          AND ${rootMatch}
      )`;
      const hasLinkedCourse = sql`EXISTS (
        SELECT 1 FROM training_chapters tc
        WHERE ${linkedChapterCondition}
          AND ${rootMatch}
      )`;

      const visibilityMatches: SQL[] = [
        promoVisibility,
        sql`${procedures.isPromo} = false AND coalesce(array_length(${procedures.stationIds}, 1), 0) = 0 AND ${procedures.showInListing} IS DISTINCT FROM false`,
        sql`${procedures.isPromo} = false AND coalesce(${procedures.assignUsers}, ARRAY[]::uuid[]) && ARRAY[${empId}::uuid]`,
        sql`${procedures.isPromo} = false AND ${completedCourseProcedureMatch}`,
      ];
      if (stationMatch) {
        visibilityMatches.push(
          sql`${procedures.isPromo} = false AND ${stationMatch} AND NOT ${hasLinkedCourse}`,
        );
      }

      // "Assigned to me" shows procedures explicitly assigned to this viewer.
      if (filter.scope === 'mine') {
        conditions.push(
          sql`coalesce(${procedures.assignUsers}, ARRAY[]::uuid[]) && ARRAY[${empId}::uuid]`,
        );
      }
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

  if (filter.search) {
    conditions.push(
      or(
        ilike(procedures.titleEn, `%${filter.search}%`),
        ilike(procedures.titleEs, `%${filter.search}%`),
      )!,
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const offset = (page - 1) * limit;

  const needsCategoryJoin = Boolean(
    filter.categoryIds && filter.categoryIds.length > 0,
  );

  const rows = await db
    .select({
      proc: procedures,
      subcategory: subcategories,
      category: categories,
    })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .leftJoin(categories, eq(categories.id, subcategories.categoryId))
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
      { ...row.proc, subcategory: row.subcategory, category: row.category },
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

    // No explicit review row yet: everything published before the employee
    // account existed is new to them, not an "update" to review. Treat the
    // latest revision created before their account as their baseline.
    const unresolvedIds = rows
      .filter(
        (row) =>
          !reviewedByProcedure.has(row.proc.id) &&
          (row.proc.contentRevision ?? 1) > 1,
      )
      .map((row) => row.proc.id);
    const baselineByProcedure = new Map<string, number>();
    if (unresolvedIds.length > 0) {
      const [employeeRow] = await db
        .select({ createdAt: employees.createdAt })
        .from(employees)
        .where(eq(employees.id, filter.employeeId))
        .limit(1);
      const employeeCreatedAt = employeeRow?.createdAt ?? null;
      if (employeeCreatedAt) {
        const historyRows = await db
          .select({
            procedureId: procedureRevisionHistory.procedureId,
            revision: procedureRevisionHistory.revision,
          })
          .from(procedureRevisionHistory)
          .where(
            and(
              inArray(procedureRevisionHistory.procedureId, unresolvedIds),
              lte(procedureRevisionHistory.createdAt, employeeCreatedAt),
            ),
          );
        for (const historyRow of historyRows) {
          const currentBaseline =
            baselineByProcedure.get(historyRow.procedureId) ?? 1;
          if (historyRow.revision > currentBaseline) {
            baselineByProcedure.set(
              historyRow.procedureId,
              historyRow.revision,
            );
          }
        }
      }
    }

    for (const [i, row] of rows.entries()) {
      const reviewedRevision = reviewedByProcedure.get(row.proc.id);
      const procedure = mapped[i];
      if (!procedure) continue;
      const currentRevision = row.proc.contentRevision ?? 1;
      // Only show "Review changes" for employees who have already reviewed
      // this procedure previously and it has since been revised.
      procedure.hasUnreviewedChanges =
        reviewedRevision !== undefined && currentRevision > reviewedRevision;
    }
  }
  return formatPaginatedResult(mapped, countRes?.total ?? 0, page, limit);
}
