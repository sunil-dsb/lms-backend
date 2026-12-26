import {
  SQL,
  and,
  desc,
  eq,
  getTableColumns,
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

import { subcategories } from '../../db/schema/subcategories.schema.ts';
import { categories } from '../../db/schema/categories.schema.ts';

import { employees } from '../../db/schema/employees.schema.ts';

import type { PublicProcedure } from './procedures.shared.ts';

import {
  buildProcedureVisibilityPredicate,
  buildPromoAudiencePredicate,
  publicProcedure,
} from './procedures.shared.ts';

// List responses omit the previous body snapshots; `publicProcedure` only
// reads them when `includeBody` is true. `blocksEn` / `blocksEs` are still
// selected because list cards derive `coverImage` from the current body.
const {
  previousBlocksEn: _previousBlocksEn,
  previousBlocksEs: _previousBlocksEs,
  ...procedureListColumns
} = getTableColumns(procedures);

type ProcedureListRow = Omit<
  typeof procedures.$inferSelect,
  'previousBlocksEn' | 'previousBlocksEs'
>;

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
  const includeBody = filter.includeBody ?? false;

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
    if (filter.scope === 'promos') {
      conditions.push(
        sql`(${procedures.isPromo} = true AND ${buildPromoAudiencePredicate({
          stationIds: filter.stationIds,
          viewerIsSupervisor: filter.viewerIsSupervisor,
        })})`,
      );
    } else {
      // "Assigned to me" shows procedures explicitly assigned to this viewer.
      if (filter.scope === 'mine') {
        conditions.push(
          sql`coalesce(${procedures.assignUsers}, ARRAY[]::uuid[]) && ARRAY[${empId}::uuid]`,
        );
      }
      conditions.push(
        buildProcedureVisibilityPredicate({
          employeeId: empId,
          stationIds: filter.stationIds,
          viewerIsSupervisor: filter.viewerIsSupervisor,
        }),
      );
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

  const baseCountQuery = db
    .select({ total: count() })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId));

  const [rows, countRows] = await Promise.all([
    db
      .select({
        proc: includeBody ? procedures : procedureListColumns,
        subcategory: subcategories,
        category: categories,
      })
      .from(procedures)
      .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
      .leftJoin(categories, eq(categories.id, subcategories.categoryId))
      .where(whereClause)
      .orderBy(desc(procedures.updatedAt))
      .limit(limit)
      .offset(offset),
    needsCategoryJoin
      ? baseCountQuery
          .leftJoin(categories, eq(categories.id, subcategories.categoryId))
          .where(whereClause)
      : baseCountQuery.where(whereClause),
  ]);
  const [countRes] = countRows;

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
    const proc = includeBody
      ? (row.proc as typeof procedures.$inferSelect)
      : {
          ...(row.proc as ProcedureListRow),
          previousBlocksEn: null,
          previousBlocksEs: null,
        };
    const pub = publicProcedure(
      { ...proc, subcategory: row.subcategory, category: row.category },
      { includeBody },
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
