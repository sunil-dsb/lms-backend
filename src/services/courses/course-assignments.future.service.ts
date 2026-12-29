import { and, asc, eq, isNull, type SQL } from 'drizzle-orm';
import { db, type Tx } from '../../db/client.ts';
import {
  trainingCourseAssignmentRules,
  trainingCourses,
  type AssignmentRuleScope,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import { recordAudit, type AuditActor } from '../audit/audit.service.ts';

/** Who gets a course automatically from now on, one entry per scope. */
export interface FutureAssignment {
  scope: AssignmentRuleScope;
  locationIds: string[];
  jobIds: string[];
  stationIds: string[];
  isRequired: boolean;
  daysToComplete: number;
}

type CourseTargets = Pick<
  typeof trainingCourses.$inferSelect,
  'stationIds' | 'jobIds' | 'locationIds'
>;

/**
 * The stations, jobs and locations stored on a course also assign it
 * automatically (see syncEmployeeCourses), so they count as a setting too.
 */
function scopeOfCourseTargets(
  course: CourseTargets,
): AssignmentRuleScope | null {
  if (course.stationIds?.length || course.jobIds?.length) return 'role_station';
  return course.locationIds?.length ? 'everyone' : null;
}

// A supervisor's setting covers only their team and is kept apart from the
// course-wide one that managers and admins share.
function rulesOf(
  courseId: string,
  supervisorId: string | null,
  scope?: AssignmentRuleScope,
): SQL | undefined {
  const rules = trainingCourseAssignmentRules;
  return and(
    eq(rules.courseId, courseId),
    supervisorId
      ? eq(rules.supervisorId, supervisorId)
      : isNull(rules.supervisorId),
    scope ? eq(rules.scope, scope) : undefined,
  );
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

export async function getFutureAssignments(
  courseId: string,
  supervisorId: string | null = null,
): Promise<FutureAssignment[]> {
  const rules = await db
    .select()
    .from(trainingCourseAssignmentRules)
    .where(rulesOf(courseId, supervisorId))
    .orderBy(asc(trainingCourseAssignmentRules.createdAt));

  const byScope = new Map<AssignmentRuleScope, FutureAssignment>();
  for (const rule of rules) {
    const locationIds = rule.locationId ? [rule.locationId] : [];
    const seen = byScope.get(rule.scope);
    byScope.set(rule.scope, {
      scope: rule.scope,
      // No location means every location, which outranks a list.
      locationIds:
        !seen || (seen.locationIds.length > 0 && locationIds.length > 0)
          ? union(seen?.locationIds ?? [], locationIds)
          : [],
      jobIds: union(seen?.jobIds ?? [], rule.jobIds),
      stationIds: union(seen?.stationIds ?? [], rule.stationIds),
      isRequired: rule.isRequired,
      daysToComplete: rule.daysToComplete,
    });
  }

  if (!supervisorId) {
    const [course] = await db
      .select({
        stationIds: trainingCourses.stationIds,
        jobIds: trainingCourses.jobIds,
        locationIds: trainingCourses.locationIds,
      })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId))
      .limit(1);
    const scope = course && scopeOfCourseTargets(course);
    if (course && scope && !byScope.has(scope)) {
      byScope.set(scope, {
        scope,
        locationIds: course.locationIds ?? [],
        jobIds: course.jobIds ?? [],
        stationIds: course.stationIds ?? [],
        isRequired: true,
        daysToComplete: 7,
      });
    }
  }
  return [...byScope.values()];
}

/** Turns automatic assignment on, or replaces what it was set to. */
export async function saveFutureAssignment(
  tx: Tx,
  courseId: string,
  setting: FutureAssignment,
  owner: { supervisorId: string | null; createdBy: string | null },
): Promise<void> {
  const { scope, locationIds, isRequired, daysToComplete } = setting;
  const targeted = scope === 'role_station';
  const jobIds = targeted ? setting.jobIds : [];
  const stationIds = targeted ? setting.stationIds : [];
  if (targeted && jobIds.length === 0 && stationIds.length === 0) {
    throw new ApiError(
      'Choose at least one job role or station for automatic assignment.',
      400,
      true,
      '',
      { code: 'FUTURE_TARGET_REQUIRED' },
    );
  }

  const [course] = await tx
    .select({
      stationIds: trainingCourses.stationIds,
      jobIds: trainingCourses.jobIds,
      locationIds: trainingCourses.locationIds,
    })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, courseId))
    .for('update');

  await tx
    .delete(trainingCourseAssignmentRules)
    .where(rulesOf(courseId, owner.supervisorId, scope));
  const ruleLocations = locationIds.length > 0 ? locationIds : [null];
  await tx.insert(trainingCourseAssignmentRules).values(
    ruleLocations.map((locationId) => ({
      courseId,
      scope,
      locationId,
      supervisorId: owner.supervisorId,
      jobIds,
      stationIds,
      isRequired,
      daysToComplete,
      createdBy: owner.createdBy,
    })),
  );

  // The course's own targets also catch people who change station later. They
  // hold one setting, so another scope's targets are left alone.
  if (owner.supervisorId || scope === 'supervisors_only' || !course) return;
  const current = scopeOfCourseTargets(course);
  if (current === null || current === scope) {
    await tx
      .update(trainingCourses)
      .set({ stationIds, jobIds, locationIds })
      .where(eq(trainingCourses.id, courseId));
  }
}

/** Turns automatic assignment off. People who have the course keep it. */
export async function stopFutureAssignment(
  courseId: string,
  scope: AssignmentRuleScope,
  supervisorId: string | null,
  actor: AuditActor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [course] = await tx
      .select({
        titleEn: trainingCourses.titleEn,
        stationIds: trainingCourses.stationIds,
        jobIds: trainingCourses.jobIds,
        locationIds: trainingCourses.locationIds,
      })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId))
      .for('update');
    if (!course) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    await tx
      .delete(trainingCourseAssignmentRules)
      .where(rulesOf(courseId, supervisorId, scope));
    if (!supervisorId && scopeOfCourseTargets(course) === scope) {
      await tx
        .update(trainingCourses)
        .set({ stationIds: [], jobIds: [], locationIds: [] })
        .where(eq(trainingCourses.id, courseId));
    }

    await recordAudit({
      actor,
      executor: tx,
      itemType: 'assignment',
      itemId: courseId,
      itemName: course.titleEn,
      action: 'update',
      changes: { alsoAssignFutureHires: { from: scope, to: null } },
    });
  });
}
