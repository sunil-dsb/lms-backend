import type { Request } from 'express';
import { z } from 'zod';
import ApiError from '../../shared/utils/ApiError.ts';
import * as courseAssignmentsService from '../../services/courses/course-assignments.service.ts';
import {
  getManagerSubordinates,
  getSupervisorSubordinates,
} from '../../services/employee/employee.service.ts';

export const uuidParamSchema = z.string().uuid('Invalid course ID');

export async function getScopedEmployeeIds(
  req: Request,
): Promise<string[] | undefined> {
  if (req.isSuperAdmin) return undefined;
  if (req.employee?.role === 'manager') {
    const mySubs = await getManagerSubordinates(req.employee.id);
    return [req.employee.id, ...mySubs.map((s) => s.id)];
  }
  if (req.employee?.role === 'supervisor') {
    const mySubs = await getSupervisorSubordinates(req.employee.id);
    return [req.employee.id, ...mySubs.map((s) => s.id)];
  }
  return req.employee ? [req.employee.id] : [];
}

export async function getSupervisorAllowedEmployeeIds(
  req: Request,
): Promise<string[] | undefined> {
  if (req.employee?.role !== 'supervisor') return undefined;
  const subordinates = await getSupervisorSubordinates(req.employee.id);
  return subordinates.map((employee) => employee.id);
}

/**
 * A supervisor can only assign / unassign / retime a course once they have
 * completed it themselves. Managers and admins are not subject to this check.
 */
export async function assertSupervisorCompletedCourse(
  req: Request,
  courseId: string,
): Promise<void> {
  if (req.employee?.role !== 'supervisor') return;
  const completed = await courseAssignmentsService.hasCompletedCourse(
    courseId,
    req.employee.id,
  );
  if (!completed) {
    throw new ApiError(
      'Complete this course before assigning it to your team.',
      403,
      true,
      '',
      { code: 'COURSE_NOT_COMPLETED' },
    );
  }
}
