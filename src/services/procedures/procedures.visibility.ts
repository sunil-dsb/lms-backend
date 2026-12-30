import { type SQL, or, sql } from 'drizzle-orm';
import { procedures } from '../../db/index.ts';

function stationOverlapPredicate(stationIds?: string[]): SQL | undefined {
  if (!stationIds || stationIds.length === 0) return undefined;
  return sql`coalesce(${procedures.stationIds}, ARRAY[]::uuid[]) && ARRAY[${sql.join(
    stationIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;
}

/** Audience half of promo visibility: promos target the stations picked in
 *  the promo config. `everyone` (or no stations) is kitchen-wide, and every
 *  supervisor sees all promos regardless of station. */
export function buildPromoAudiencePredicate(params: {
  stationIds?: string[] | undefined;
  viewerIsSupervisor?: boolean | undefined;
}): SQL {
  if (params.viewerIsSupervisor) return sql`true`;
  const stationMatch = stationOverlapPredicate(params.stationIds);
  return sql`(
    ${procedures.promoAudience} = 'everyone'
    OR coalesce(array_length(${procedures.stationIds}, 1), 0) = 0
    ${stationMatch ? sql`OR ${stationMatch}` : sql``}
  )`;
}

export interface ProcedureVisibilityParams {
  employeeId: string;
  stationIds?: string[] | undefined;
  viewerIsSupervisor?: boolean | undefined;
}

/** Single source of truth for employee-facing procedure visibility, shared by
 *  the list/directory query and the detail-page access check.
 *
 *  - General (no stationIds) → visible to every employee, no course gate.
 *  - Station-specific → only employees whose stations overlap, and once the
 *    procedure is linked to a course, only after completing that course. If it
 *    has no linked course yet, station match is enough.
 *  - Promo dishes → employees at the promo's selected stations, plus all
 *    supervisors, while the promo has not expired; course completion does not
 *    gate an active promo.
 *  - Explicit assignUsers always grant visibility (no station or course
 *    completion gate), for both employees and supervisors. */
export function buildProcedureVisibilityPredicate(
  params: ProcedureVisibilityParams,
): SQL {
  const { employeeId: empId } = params;
  const stationMatch = stationOverlapPredicate(params.stationIds);
  const promoAudience = buildPromoAudiencePredicate(params);
  const promoVisibility = sql`(${procedures.isPromo} = true AND (${procedures.promoExpiresAt} IS NULL OR ${procedures.promoExpiresAt} > NOW()) AND ${promoAudience})`;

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
  return or(...visibilityMatches)!;
}
