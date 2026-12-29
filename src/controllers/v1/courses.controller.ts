import type { Request, Response } from 'express';
import { z } from 'zod';
import ApiResponse from '../../shared/utils/ApiResponse.ts';
import {
  canSeeQuizAnswers,
  chaptersWithoutAnswers,
} from '../../services/quiz/quiz-marking.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import catchAsync from '../../shared/utils/catchAsync.ts';
import { getPaginationParams } from '../../shared/utils/pagination.ts';
import {
  createCourseInputSchema,
  updateCourseInputSchema,
  assignCourseInputSchema,
  unassignCourseInputSchema,
  updateDueDateInputSchema,
  assignmentRuleScopes,
  type TrainingCourseStatus,
} from '../../db/index.ts';
import * as coursesService from '../../services/courses/courses.service.ts';
import * as courseAssignmentsService from '../../services/courses/course-assignments.service.ts';
import {
  assertSupervisorCompletedCourse,
  getSupervisorAllowedEmployeeIds,
  uuidParamSchema,
} from './courses-controller.helpers.ts';

function requireEmployeeId(req: Request): string {
  if (!req.employee?.id) {
    throw new ApiError('Employee account is required', 403, true, '', {
      code: 'EMPLOYEE_REQUIRED',
    });
  }
  return req.employee.id;
}

// GET /api/v1/courses
export const listCourses = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { page, limit } = getPaginationParams(
      req.query as Record<string, unknown>,
    );
    const search =
      typeof req.query.search === 'string' ? req.query.search : undefined;
    const statusParam =
      typeof req.query.status === 'string'
        ? req.query.status.toLowerCase().trim()
        : undefined;

    let status: TrainingCourseStatus | undefined = undefined;
    if (statusParam === 'published' || statusParam === 'publish') {
      status = 'published';
    } else if (statusParam === 'archived' || statusParam === 'archive') {
      status = 'archived';
    }
    if (req.employee?.role === 'supervisor') {
      status = 'published';
    }

    const assignmentParam =
      typeof req.query.assignment === 'string'
        ? req.query.assignment.toLowerCase().trim()
        : undefined;

    let assignment: 'all' | 'assigned' | 'unassigned' | undefined = undefined;
    if (assignmentParam === 'assigned') {
      assignment = 'assigned';
    } else if (assignmentParam === 'unassigned') {
      assignment = 'unassigned';
    } else if (assignmentParam === 'all') {
      assignment = 'all';
    }

    const isManagementRole =
      req.isSuperAdmin || req.employee?.role === 'manager';

    // Supervisors only see courses they have completed. While locked they see
    // none at all — My Training remains available for their own assignments.
    let employeeCourseIds: string[] | undefined;
    if (req.employee?.role === 'supervisor') {
      employeeCourseIds = req.employee.supervisorPortalUnlocked
        ? await courseAssignmentsService.listCompletedCourseIds(req.employee.id)
        : [];
    } else if (!isManagementRole && req.employee) {
      employeeCourseIds = (
        await courseAssignmentsService.listAvailableEmployeeTraining(
          req.employee.id,
        )
      ).assignments.map((assignment) => assignment.courseId);
    }

    const result = await coursesService.listCourses({
      search,
      status,
      assignment,
      employeeCourseIds,
      page,
      limit,
    });

    res
      .status(200)
      .json(
        ApiResponse.success('Training courses retrieved successfully', result),
      );
  },
);

// GET /api/v1/courses/my-training
export const listMyTraining = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const training =
      await courseAssignmentsService.listAvailableEmployeeTraining(
        requireEmployeeId(req),
      );
    res.status(200).json(
      ApiResponse.success('Assigned training retrieved successfully', {
        assignments: training.assignments,
        requiredTraining: training.requiredTraining,
      }),
    );
  },
);

// GET /api/v1/courses/my-training/:courseId
export const getMyTrainingCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.safeParse(req.params.courseId);
    if (!courseId.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const result = await courseAssignmentsService.getEmployeeTrainingCourse(
      courseId.data,
      requireEmployeeId(req),
    );
    res
      .status(200)
      .json(
        ApiResponse.success('Assigned training retrieved successfully', result),
      );
  },
);

// POST /api/v1/courses/my-training/:courseId/review
export const markMyTrainingCourseReviewed = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.safeParse(req.params.courseId);
    const body = z
      .object({ revision: z.number().int().positive() })
      .safeParse(req.body);
    if (!courseId.success || !body.success) {
      throw new ApiError('Invalid course review request', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const result = await courseAssignmentsService.markEmployeeCourseReviewed(
      courseId.data,
      requireEmployeeId(req),
      body.data.revision,
    );
    res
      .status(200)
      .json(ApiResponse.success('Course changes marked as reviewed', result));
  },
);

// GET /api/v1/courses/:id
export const getCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const course = await coursesService.getCourseById(idValidation.data);
    if (req.employee?.role === 'supervisor') {
      if (course.status !== 'published') {
        throw new ApiError('Course not found', 404, true, '', {
          code: 'NOT_FOUND',
        });
      }
      await assertSupervisorCompletedCourse(req, idValidation.data);
    }
    const isManagementRole =
      req.isSuperAdmin ||
      req.employee?.role === 'manager' ||
      req.employee?.role === 'supervisor';

    if (!isManagementRole && req.employee?.id) {
      await courseAssignmentsService.assertEmployeeCanAccessTrainingCourse(
        idValidation.data,
        req.employee.id,
      );
    }
    res.status(200).json(
      ApiResponse.success('Training course retrieved successfully', {
        course: canSeeQuizAnswers(req)
          ? course
          : { ...course, chapters: chaptersWithoutAnswers(course.chapters) },
      }),
    );
  },
);

// GET /api/v1/courses/:id/versions
export const getCourseVersions = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const publishedOnly = !req.isSuperAdmin && req.employee?.role !== 'manager';
    const versions = await coursesService.getCourseVersions(idValidation.data, {
      publishedOnly,
    });
    res.status(200).json(
      ApiResponse.success('Course versions retrieved successfully', {
        versions: canSeeQuizAnswers(req)
          ? versions
          : versions.map((version) => ({
              ...version,
              chapters: chaptersWithoutAnswers(version.chapters),
            })),
      }),
    );
  },
);

// POST /api/v1/courses
export const createCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const parsed = createCourseInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw parsed.error;
    }

    const course = await coursesService.createCourse(parsed.data, {
      userId: req.userId,
      name: req.user?.name,
    });

    res
      .status(201)
      .json(
        ApiResponse.success('Training course created successfully', { course }),
      );
  },
);

// PATCH /api/v1/courses/:id
export const updateCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const parsed = updateCourseInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw parsed.error;
    }

    const course = await coursesService.updateCourse(
      idValidation.data,
      parsed.data,
      {
        userId: req.userId,
        name: req.user?.name,
      },
    );

    res
      .status(200)
      .json(
        ApiResponse.success('Training course updated successfully', { course }),
      );
  },
);

// POST /api/v1/courses/:id/archive
export const archiveCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const course = await coursesService.archiveCourse(idValidation.data, {
      userId: req.userId,
      name: req.user?.name,
    });
    res.status(200).json(
      ApiResponse.success('Training course archived successfully', {
        course,
      }),
    );
  },
);

// POST /api/v1/courses/:id/unarchive
export const unarchiveCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const course = await coursesService.unarchiveCourse(idValidation.data, {
      userId: req.userId,
      name: req.user?.name,
    });
    res.status(200).json(
      ApiResponse.success('Training course restored successfully', {
        course,
      }),
    );
  },
);

// DELETE /api/v1/courses/:id
export const deleteCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    await coursesService.deleteCourse(idValidation.data, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(ApiResponse.success('Training course deleted successfully', null));
  },
);

// POST /api/v1/courses/:id/assignment-readiness
export const checkAssignmentReadiness = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const employeeIds = Array.isArray(req.body?.employeeIds)
      ? req.body.employeeIds
      : [];

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const allowedEmployeeIds = await getSupervisorAllowedEmployeeIds(req);

    const result =
      await courseAssignmentsService.checkCourseAssignmentReadiness(
        idValidation.data,
        employeeIds,
        allowedEmployeeIds,
      );

    res
      .status(200)
      .json(
        ApiResponse.success(
          'Assignment readiness evaluated successfully',
          result,
        ),
      );
  },
);

// POST /api/v1/courses/:id/assign
export const assignCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    // Support both employeeIds or userIds in body for flexibility
    const body = {
      employeeIds:
        req.body?.employeeIds ||
        req.body?.userIds ||
        (Array.isArray(req.body) ? req.body : []),
      stationIds: req.body?.stationIds,
      locationIds: req.body?.locationIds,
      jobIds: req.body?.jobIds,
      dueDate: req.body?.dueDate,
      dueDays: req.body?.dueDays,
      mode: req.body?.mode || 'add',
      isRequired: req.body?.isRequired,
      alsoAssignFutureHires: req.body?.alsoAssignFutureHires,
      futureScope: req.body?.futureScope,
      supervisorId: req.body?.supervisorId,
    };

    const parsed = assignCourseInputSchema.safeParse(body);
    if (!parsed.success) {
      throw parsed.error;
    }

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const allowedEmployeeIds = await getSupervisorAllowedEmployeeIds(req);

    const result = await courseAssignmentsService.assignCourse(
      idValidation.data,
      {
        ...parsed.data,
        allowedEmployeeIds,
        // A supervisor's automatic assignment covers only their own team.
        ...(allowedEmployeeIds && { supervisorId: requireEmployeeId(req) }),
      },
      { userId: req.userId, name: req.user?.name },
    );

    res
      .status(200)
      .json(
        ApiResponse.success('Training course assigned successfully', result),
      );
  },
);

const ownSupervisorId = (req: Request): string | null =>
  req.employee?.role === 'supervisor' ? req.employee.id : null;

// GET /api/v1/courses/:id/future-assignment
export const getFutureAssignments = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.parse(req.params.id);
    const settings = await courseAssignmentsService.getFutureAssignments(
      courseId,
      ownSupervisorId(req),
    );
    res.status(200).json(
      ApiResponse.success('Automatic assignment retrieved successfully', {
        settings,
      }),
    );
  },
);

// DELETE /api/v1/courses/:id/future-assignment/:scope
export const stopFutureAssignment = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.parse(req.params.id);
    const scope = z.enum(assignmentRuleScopes).parse(req.params.scope);
    await courseAssignmentsService.stopFutureAssignment(
      courseId,
      scope,
      ownSupervisorId(req),
      { userId: req.userId, name: req.user?.name },
    );
    res
      .status(200)
      .json(ApiResponse.success('Automatic assignment turned off', null));
  },
);

// POST /api/v1/courses/:id/unassign
export const unassignCourse = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const employeeIds =
      req.body?.employeeIds ||
      req.body?.userIds ||
      (req.body?.employeeId ? [req.body.employeeId] : undefined) ||
      (req.body?.userId ? [req.body.userId] : undefined) ||
      (Array.isArray(req.body) ? req.body : []);

    const parsed = unassignCourseInputSchema.safeParse({ employeeIds });
    if (!parsed.success) {
      throw parsed.error;
    }

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const allowedEmployeeIds = await getSupervisorAllowedEmployeeIds(req);

    const result = await courseAssignmentsService.unassignCourse(
      idValidation.data,
      { ...parsed.data, allowedEmployeeIds },
      { userId: req.userId, name: req.user?.name },
    );

    res
      .status(200)
      .json(
        ApiResponse.success('Training course unassigned successfully', result),
      );
  },
);

// PATCH /api/v1/courses/:id/assignments — retime due dates on existing rows.
export const updateCourseAssignments = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const parsed = updateDueDateInputSchema.safeParse({
      employeeIds: req.body?.employeeIds,
      dueDate: req.body?.dueDate,
    });
    if (!parsed.success) {
      throw parsed.error;
    }

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const allowedEmployeeIds = await getSupervisorAllowedEmployeeIds(req);

    const result = await courseAssignmentsService.updateAssignmentDueDates(
      idValidation.data,
      { ...parsed.data, allowedEmployeeIds },
      { userId: req.userId, name: req.user?.name },
    );

    res
      .status(200)
      .json(
        ApiResponse.success('Assignment due date updated successfully', result),
      );
  },
);

export {
  completeCurrentChapter,
  exportTrainingProgress,
  getCourseAssignments,
  getMyCourseProgress,
  getTrainingProgress,
  grantTrainingOverride,
  revokeTrainingOverride,
} from './course-progress.controller.ts';
