import type { Request, Response } from 'express';
import ApiResponse from '../../shared/utils/ApiResponse.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import catchAsync from '../../shared/utils/catchAsync.ts';
import * as courseAssignmentsService from '../../services/courses/course-assignments.service.ts';
import { completeChapterInputSchema } from '../../db/schema/quiz.schema.ts';
import * as courseProgressService from '../../services/courses/course-progress.service.ts';
import {
  assertSupervisorCompletedCourse,
  getScopedEmployeeIds,
  getSupervisorAllowedEmployeeIds,
  uuidParamSchema,
} from './courses-controller.helpers.ts';

// GET /api/v1/courses/:id/progress — current employee's course position.
export const getMyCourseProgress = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.safeParse(req.params.id);
    if (!courseId.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    if (!req.employee?.id) {
      throw new ApiError('Employee account is required', 403, true, '', {
        code: 'EMPLOYEE_REQUIRED',
      });
    }

    const progress = await courseProgressService.getCourseProgress(
      courseId.data,
      req.employee.id,
    );
    res
      .status(200)
      .json(
        ApiResponse.success('Course progress retrieved successfully', progress),
      );
  },
);

// POST /api/v1/courses/:id/chapters/:chapterId/complete
export const completeCurrentChapter = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const courseId = uuidParamSchema.safeParse(req.params.id);
    const chapterId = uuidParamSchema.safeParse(req.params.chapterId);
    if (!courseId.success || !chapterId.success) {
      throw new ApiError('Invalid course or chapter id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    if (!req.employee?.id) {
      throw new ApiError('Employee account is required', 403, true, '', {
        code: 'EMPLOYEE_REQUIRED',
      });
    }

    const parsed = completeChapterInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw parsed.error;

    const progress = await courseProgressService.completeCurrentChapter(
      courseId.data,
      chapterId.data,
      req.employee.id,
      parsed.data.answers,
    );
    res
      .status(200)
      .json(
        ApiResponse.success(
          progress.completedChapterId
            ? 'Chapter completed successfully'
            : 'Quiz not passed',
          progress,
        ),
      );
  },
);

// GET /api/v1/courses/:id/assignments — Admin: list all assigned employees for a course
export const getCourseAssignments = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const idValidation = uuidParamSchema.safeParse(req.params.id);
    if (!idValidation.success) {
      throw new ApiError('Invalid course id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    await assertSupervisorCompletedCourse(req, idValidation.data);
    const allowedEmployeeIds = await getSupervisorAllowedEmployeeIds(req);

    const assignments = await courseAssignmentsService.listCourseAssignments(
      idValidation.data,
      allowedEmployeeIds,
    );
    res
      .status(200)
      .json(
        ApiResponse.success(
          'Course assignments retrieved successfully',
          assignments,
        ),
      );
  },
);

// GET /api/v1/courses/admin/progress/export — Admin: export training & compliance progress as CSV
export const exportTrainingProgress = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const rawStatus = req.query.status;
    const validStatuses = [
      'complete',
      'in_progress',
      'overdue',
      'not_started',
      'due_soon',
    ] as const;
    if (
      rawStatus !== undefined &&
      (typeof rawStatus !== 'string' ||
        !validStatuses.includes(rawStatus as (typeof validStatuses)[number]))
    ) {
      throw new ApiError('Invalid progress status filter', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const rawGroupBy = req.query.groupBy;
    if (
      rawGroupBy !== undefined &&
      rawGroupBy !== 'employee' &&
      rawGroupBy !== 'course'
    ) {
      throw new ApiError('Invalid progress grouping', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const search =
      typeof req.query.search === 'string' ? req.query.search : undefined;

    const scopedEmployeeIds = await getScopedEmployeeIds(req);

    const workbook = await courseProgressService.exportTrainingProgressXlsx({
      ...(typeof rawStatus === 'string'
        ? { status: rawStatus as (typeof validStatuses)[number] }
        : {}),
      ...(rawGroupBy === 'employee' || rawGroupBy === 'course'
        ? { groupBy: rawGroupBy }
        : { groupBy: 'employee' }),
      ...(search !== undefined ? { search } : {}),
      ...(scopedEmployeeIds !== undefined
        ? { employeeIds: scopedEmployeeIds }
        : {}),
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `training-report-${rawGroupBy === 'course' ? 'by-course' : 'by-employee'}-${dateStr}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(workbook);
  },
);

// GET /api/v1/courses/admin/progress — Admin: aggregated training progress
export const getTrainingProgress = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const rawStatus = req.query.status;
    const validStatuses = [
      'complete',
      'in_progress',
      'overdue',
      'not_started',
      'due_soon',
    ] as const;
    if (
      rawStatus !== undefined &&
      (typeof rawStatus !== 'string' ||
        !validStatuses.includes(rawStatus as (typeof validStatuses)[number]))
    ) {
      throw new ApiError('Invalid progress status filter', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const rawGroupBy = req.query.groupBy;
    if (
      rawGroupBy !== undefined &&
      rawGroupBy !== 'employee' &&
      rawGroupBy !== 'course'
    ) {
      throw new ApiError('Invalid progress grouping', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const parsePositiveInteger = (
      value: unknown,
      fallback: number,
      maximum: number,
    ): number => {
      if (value === undefined) return fallback;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
        throw new ApiError('Invalid progress pagination', 400, true, '', {
          code: 'INVALID_INPUT',
        });
      }
      return parsed;
    };
    const page = parsePositiveInteger(req.query.page, 1, 1_000_000);
    const limit = parsePositiveInteger(req.query.limit, 10, 100);
    const search =
      typeof req.query.search === 'string' ? req.query.search : undefined;
    const rawIncludeAssignments = req.query.includeAssignments;
    if (
      rawIncludeAssignments !== undefined &&
      rawIncludeAssignments !== 'true' &&
      rawIncludeAssignments !== 'false'
    ) {
      throw new ApiError('Invalid assignment details option', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const scopedEmployeeIds = await getScopedEmployeeIds(req);

    const data = await courseProgressService.getTrainingProgress({
      ...(typeof rawStatus === 'string'
        ? { status: rawStatus as (typeof validStatuses)[number] }
        : {}),
      ...(rawGroupBy === 'employee' || rawGroupBy === 'course'
        ? { groupBy: rawGroupBy }
        : {}),
      page,
      limit,
      ...(search !== undefined ? { search } : {}),
      includeAssignments: rawIncludeAssignments === 'true',
      ...(scopedEmployeeIds !== undefined
        ? { employeeIds: scopedEmployeeIds }
        : {}),
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Training progress retrieved successfully', data),
      );
  },
);

// POST /api/v1/courses/admin/override/:employeeId
export const grantTrainingOverride = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const employeeIdVal = uuidParamSchema.safeParse(req.params.employeeId);
    if (!employeeIdVal.success) {
      throw new ApiError('Invalid employee id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const { overrideUntil, reason, courseId } = req.body || {};
    if (!overrideUntil || typeof overrideUntil !== 'string') {
      throw new ApiError(
        'overrideUntil is required (ISO date string)',
        400,
        true,
        '',
        {
          code: 'INVALID_INPUT',
        },
      );
    }

    if (courseId) {
      const courseIdVal = uuidParamSchema.safeParse(courseId);
      if (!courseIdVal.success) {
        throw new ApiError('Invalid course id format', 400, true, '', {
          code: 'INVALID_INPUT',
        });
      }
    }

    const managerId = req.employee?.id || req.userId;
    if (!managerId) {
      throw new ApiError('Unauthorized', 401);
    }

    const result = await courseAssignmentsService.grantTrainingOverride({
      employeeId: employeeIdVal.data,
      courseId: courseId ? String(courseId) : undefined,
      managerId,
      overrideUntil,
      reason: typeof reason === 'string' ? reason : undefined,
      actor: { userId: req.userId, name: req.user?.name },
    });

    res
      .status(200)
      .json(
        ApiResponse.success('Training override granted successfully', result),
      );
  },
);

// DELETE /api/v1/courses/admin/override/:employeeId
export const revokeTrainingOverride = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const employeeIdVal = uuidParamSchema.safeParse(req.params.employeeId);
    if (!employeeIdVal.success) {
      throw new ApiError('Invalid employee id format', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const courseId = req.query?.courseId || req.body?.courseId;
    if (courseId) {
      const courseIdVal = uuidParamSchema.safeParse(courseId);
      if (!courseIdVal.success) {
        throw new ApiError('Invalid course id format', 400, true, '', {
          code: 'INVALID_INPUT',
        });
      }
    }

    const result = await courseAssignmentsService.revokeTrainingOverride({
      employeeId: employeeIdVal.data,
      courseId: courseId ? String(courseId) : undefined,
      actor: { userId: req.userId, name: req.user?.name },
    });

    res
      .status(200)
      .json(
        ApiResponse.success('Training override revoked successfully', result),
      );
  },
);
