import ApiError from '../../shared/utils/ApiError.ts';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  employeeSuperiors,
  trainingChapters,
  trainingCourseAssignmentRules,
  procedures,
} from '../../db/index.ts';

import { assignCourse } from './course-assignments.assign.service.ts';

export interface AssignmentWarning {
  employeeId: string;
  employeeName: string;
  procedureId: string;
  procedureTitle: string;
  requiredStationIds: string[];
}

/**
 * Checks readiness of course assignment by verifying if candidate employees
 * have matching stations for procedures linked in the course chapters.
 */
export async function checkCourseAssignmentReadiness(
  courseId: string,
  candidateEmployeeIds: string[],
  allowedEmployeeIds?: string[] | undefined,
): Promise<{
  hasMismatches: boolean;
  warnings: AssignmentWarning[];
}> {
  if (!candidateEmployeeIds || candidateEmployeeIds.length === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  if (allowedEmployeeIds) {
    const allowed = new Set(allowedEmployeeIds);
    const outOfScope = candidateEmployeeIds.filter((id) => !allowed.has(id));
    if (outOfScope.length > 0) {
      throw new ApiError(
        'You can only check employees on your team.',
        403,
        true,
        '',
        { code: 'OUT_OF_SCOPE_EMPLOYEES' },
      );
    }
  }

  // 1. Fetch all chapters for this course and collect procedure IDs from both
  //    trainingChapters.procedureId and linked_procedures blocks
  const chapters = await db
    .select({
      procedureId: trainingChapters.procedureId,
      blocks: trainingChapters.blocks,
    })
    .from(trainingChapters)
    .where(eq(trainingChapters.courseId, courseId));

  const procIds = new Set<string>();
  for (const ch of chapters) {
    if (ch.procedureId) procIds.add(ch.procedureId);
    const blocks = Array.isArray(ch.blocks) ? ch.blocks : [];
    for (const b of blocks) {
      if (
        b &&
        typeof b === 'object' &&
        'kind' in b &&
        b.kind === 'linked_procedures' &&
        'procedureIds' in b &&
        Array.isArray(b.procedureIds)
      ) {
        for (const pid of b.procedureIds) {
          if (typeof pid === 'string' && pid.length > 0) procIds.add(pid);
        }
      }
    }
  }

  if (procIds.size === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  const linkedProcedures = await db
    .select({
      procedureId: procedures.id,
      titleEn: procedures.titleEn,
      stationIds: procedures.stationIds,
      showInListing: procedures.showInListing,
    })
    .from(procedures)
    .where(inArray(procedures.id, Array.from(procIds)));

  if (linkedProcedures.length === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  // 2. Fetch candidate employees with their stationIds and role
  const candidateEmployees = await db
    .select({
      id: employees.id,
      name: employees.name,
      role: employees.role,
      stationIds: employees.stationIds,
    })
    .from(employees)
    .where(inArray(employees.id, candidateEmployeeIds));

  const warnings: AssignmentWarning[] = [];

  for (const emp of candidateEmployees) {
    // Managers, supervisors, and admins do not have stations — skip station mismatch checks
    if (emp.role !== 'employee') continue;
    const empStations = new Set(emp.stationIds || []);
    for (const proc of linkedProcedures) {
      const procStations = proc.stationIds || [];
      // If procedure has no stations or is kitchen-wide, everyone has access
      if (procStations.length === 0) continue;

      // Check if employee has at least one of the procedure's required stations
      const hasMatch = procStations.some((stId) => empStations.has(stId));
      if (!hasMatch) {
        warnings.push({
          employeeId: emp.id,
          employeeName: emp.name,
          procedureId: proc.procedureId,
          procedureTitle: proc.titleEn,
          requiredStationIds: procStations,
        });
      }
    }
  }

  return {
    hasMismatches: warnings.length > 0,
    warnings,
  };
}

/**
 * Evaluates all `training_course_assignment_rules` for an employee and
 * auto-assigns any matching published courses they don't already have.
 */
export async function applyFutureHireCourseRules(
  employeeId: string,
): Promise<void> {
  const [emp] = await db
    .select({
      id: employees.id,
      role: employees.role,
      locationId: employees.locationId,
      jobIds: employees.jobIds,
      stationIds: employees.stationIds,
      status: employees.status,
    })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .limit(1);

  if (!emp || emp.status === 'deactivated') return;

  const rules = await db.select().from(trainingCourseAssignmentRules);
  if (rules.length === 0) return;

  const supRows = await db
    .select({ supervisorId: employeeSuperiors.superiorId })
    .from(employeeSuperiors)
    .where(eq(employeeSuperiors.employeeId, employeeId));
  const empSupervisorIds = new Set(supRows.map((s) => s.supervisorId));
  const empJobIds = new Set(emp.jobIds ?? []);
  const empStationIds = new Set(emp.stationIds ?? []);

  for (const rule of rules) {
    if (rule.locationId && rule.locationId !== emp.locationId) continue;
    if (rule.supervisorId && !empSupervisorIds.has(rule.supervisorId)) continue;

    if (rule.scope === 'supervisors_only' && emp.role !== 'supervisor') {
      continue;
    }
    if (rule.scope === 'role_station') {
      // Either one is enough, like the people assigned by hand ("A or B").
      const matches =
        rule.jobIds.some((j) => empJobIds.has(j)) ||
        rule.stationIds.some((s) => empStationIds.has(s));
      if (!matches) continue;
    }

    const dueDate = new Date(
      Date.now() + (rule.daysToComplete || 7) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);

    await assignCourse(
      rule.courseId,
      {
        employeeIds: [employeeId],
        dueDate,
        isRequired: rule.isRequired,
        mode: 'add',
      },
      { userId: rule.createdBy ?? undefined },
    );
  }
}
