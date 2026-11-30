import ApiResponse from '../../shared/utils/ApiResponse.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import type { Request, Response } from 'express';

import * as proceduresService from '../../services/procedures/procedures.service.ts';
import { extractDocumentText } from '../../services/procedures/document-parser.service.ts';
import { extractProcedureFieldsWithAi } from '../../services/procedures/procedure-ai.service.ts';
import { getPaginationParams } from '../../shared/utils/pagination.ts';
import {
  procedureStatuses,
  type ProcedureStatus,
} from '../../db/procedure.schema.ts';
import {
  createProcedureInputSchema,
  updateProcedureInputSchema,
} from '../../db/procedure.schema.ts';
import catchAsync from '../../shared/utils/catchAsync.ts';
import { uuidIdParam } from '../../shared/common.validation.ts';
import { z } from 'zod';
import {
  assertEmployeeHasCompletedRequiredTraining,
  isProcedureInEmployeeRequiredCourse,
  getEmployeeCourseLockedProcedures,
} from '../../services/courses/course-assignments.service.ts';

const updateStationsSchema = z.object({
  stationIds: z.array(z.string().uuid()).nullable().optional(),
  stationId: z.string().uuid().nullable().optional(),
});

// ============================================================================
// Procedures
// ============================================================================

// POST /api/admin/library/procedures  (super_admin only — auth enforced by middleware)
export const createProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const parsed = createProcedureInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw parsed.error;
    }

    const procedure = await proceduresService.createProcedure(parsed.data, {
      employeeId: '',
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(201)
      .json(
        ApiResponse.success('Procedure created successfully', { procedure }),
      );
  },
);

// PATCH /api/v1/procedures/:id  (super_admin only — auth enforced by middleware)
export const updateProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const parsed = updateProcedureInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw parsed.error;
    }

    const procedure = await proceduresService.updateProcedure(id, parsed.data, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure updated successfully', { procedure }),
      );
  },
);

// GET /api/v1/procedures  (super_admin only — auth enforced by middleware)
export const getAllProcedures = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { page, limit, search } = getPaginationParams(req.query);
    const isPromo =
      req.query.isPromo === 'true'
        ? true
        : req.query.isPromo === 'false'
          ? false
          : req.query.scope === 'promos'
            ? true
            : undefined;

    const paginatedResult = await proceduresService.listProcedures(
      {
        search,
        isPromo,
        ...(req.employee?.role === 'supervisor'
          ? { status: 'published' as const }
          : {}),
      },
      page,
      limit,
    );
    res.status(200).json(
      ApiResponse.success('Procedures retrieved successfully', {
        procedures: paginatedResult.items,
        meta: paginatedResult.meta,
      }),
    );
  },
);

// GET /api/v1/procedures/assigned  (any logged-in employee)
export const getAssignedProcedures = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    if (!req.userId) {
      throw new ApiError('Not authenticated', 401, true, '', {
        code: 'UNAUTHENTICATED',
      });
    }

    const { page, limit, search } = getPaginationParams(req.query);
    const stationIds = req.employee?.stationIds || [];
    const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
    const isPromo =
      req.query.isPromo === 'true'
        ? true
        : req.query.isPromo === 'false'
          ? false
          : req.query.scope === 'promos'
            ? true
            : undefined;
    const categoryId =
      typeof req.query.categoryId === 'string' &&
      req.query.categoryId.trim().length > 0
        ? req.query.categoryId.trim()
        : undefined;

    const isAdmin =
      Boolean(req.isSuperAdmin) || req.employee?.role === 'manager';

    const lockedMap =
      !isAdmin && req.employee?.id
        ? await getEmployeeCourseLockedProcedures(req.employee.id)
        : new Map();

    const excludedIds = Array.from(lockedMap.keys());

    const paginatedResult = await proceduresService.listProcedures(
      {
        status: 'published',
        stationIds,
        assignedEmployeeId: !isAdmin
          ? req.employee?.id || undefined
          : undefined,
        scope,
        isPromo,
        categoryIds: categoryId ? [categoryId] : undefined,
        search,
        excludedProcedureIds: excludedIds.length > 0 ? excludedIds : undefined,
      },
      page,
      limit,
    );

    // Option B: Completely hide procedures that are locked by incomplete or retake-required courses
    const items = paginatedResult.items.filter((p) => {
      if (lockedMap.has(p.id) || lockedMap.has(p.slug)) {
        return false;
      }
      return true;
    });

    res.status(200).json(
      ApiResponse.success('Assigned procedures retrieved successfully', {
        procedures: items,
        meta: paginatedResult.meta,
      }),
    );
  },
);

// GET /api/v1/procedures/filter  (super_admin only — auth enforced by middleware)
export const filterProcedures = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    // -- status filter --
    const raw = req.query.status;
    let status: ProcedureStatus | undefined;
    if (typeof raw === 'string' && raw.length > 0) {
      if (!procedureStatuses.includes(raw as ProcedureStatus)) {
        res.status(400).json({
          error: {
            code: 'INVALID_INPUT',
            message: 'Invalid status filter',
            details: [
              {
                path: 'status',
                message: `Expected one of ${procedureStatuses.join(', ')}`,
              },
            ],
          },
        });
        return;
      }
      status = raw as ProcedureStatus;
    }

    // -- array filters --
    const parseUuidList = (param: unknown): string[] | undefined => {
      const raw = Array.isArray(param) ? param.join(',') : param;
      if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    };

    const stationIds = parseUuidList(req.query.stationIds);
    const subcategoryIds = parseUuidList(req.query.subcategoryIds);
    const categoryIds = parseUuidList(req.query.categoryIds);

    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const validateUuids = (ids: string[] | undefined, name: string) => {
      if (ids && ids.some((id) => !uuidRegex.test(id))) {
        return { error: `${name} must be valid UUIDs` };
      }
      return null;
    };

    for (const [ids, name] of [
      [stationIds, 'stationIds'],
      [subcategoryIds, 'subcategoryIds'],
      [categoryIds, 'categoryIds'],
    ] as const) {
      const err = validateUuids(ids, name);
      if (err) {
        res.status(400).json({
          error: {
            code: 'INVALID_INPUT',
            message: err.error,
          },
        });
        return;
      }
    }

    const { page, limit, search } = getPaginationParams(req.query);

    // -- categoryType filter (e.g. 'general' or station-based types) --
    const rawType = req.query.categoryType;
    const categoryType =
      typeof rawType === 'string' && rawType.trim().length > 0
        ? rawType.trim().slice(0, 100)
        : undefined;

    const isPromo =
      req.query.isPromo === 'true'
        ? true
        : req.query.isPromo === 'false'
          ? false
          : req.query.scope === 'promos'
            ? true
            : undefined;

    const paginatedResult = await proceduresService.listProcedures(
      {
        status,
        isPromo,
        stationIds,
        subcategoryIds,
        categoryIds,
        categoryType,
        search,
        showInListing: status === 'archived' ? undefined : true,
      },
      page,
      limit,
    );
    res.status(200).json(
      ApiResponse.success('Filtered procedures retrieved successfully', {
        procedures: paginatedResult.items,
        meta: paginatedResult.meta,
      }),
    );
  },
);

// GET /api/procedures/:slug  (any logged-in employee)
export const getProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    if (!req.userId) {
      throw new ApiError('Not authenticated', 401, true, '', {
        code: 'UNAUTHENTICATED',
      });
    }

    const slug = req.params.slug;
    if (typeof slug !== 'string' || slug.length === 0) {
      throw new ApiError('Missing procedure slug', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    if (
      !req.isSuperAdmin &&
      req.employee?.role !== 'manager' &&
      req.employee?.id
    ) {
      const courseId =
        typeof req.query.trainingCourseId === 'string'
          ? req.query.trainingCourseId
          : undefined;
      const isRequiredCourseProcedure = courseId
        ? await isProcedureInEmployeeRequiredCourse(
            req.employee.id,
            courseId,
            slug,
          )
        : false;
      if (!isRequiredCourseProcedure) {
        await assertEmployeeHasCompletedRequiredTraining(req.employee.id);
      }
    }

    const procedure = await proceduresService.getProcedureBySlug(slug, {
      role: req.isSuperAdmin
        ? 'super_admin'
        : (req.employee?.role ?? 'employee'),
      employeeId: req.employee?.id ?? '',
      isSuperAdmin: req.isSuperAdmin,
    });
    if (
      !procedure ||
      (req.employee?.role === 'supervisor' && procedure.status !== 'published')
    ) {
      throw new ApiError('Procedure not found', 404, true, '', {
        code: 'NOT_FOUND',
      });
    }

    if (
      !req.isSuperAdmin &&
      req.employee?.role !== 'manager' &&
      req.employee?.id
    ) {
      const courseId =
        typeof req.query.trainingCourseId === 'string'
          ? req.query.trainingCourseId
          : undefined;
      const lockedMap = await getEmployeeCourseLockedProcedures(
        req.employee.id,
      );
      const lockInfo = lockedMap.get(procedure.id) || lockedMap.get(slug);
      if (lockInfo) {
        if (!courseId || courseId !== lockInfo.courseId) {
          throw new ApiError(
            `This procedure is locked until you complete the assigned course: ${lockInfo.courseTitleEn}`,
            403,
            true,
            '',
            {
              code: 'PROCEDURE_LOCKED_BY_COURSE',
              details: {
                courseId: lockInfo.courseId,
                courseTitleEn: lockInfo.courseTitleEn,
                courseTitleEs: lockInfo.courseTitleEs,
                needsRetake: lockInfo.needsRetake,
              },
            },
          );
        }
      }
    }
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure retrieved successfully', { procedure }),
      );
  },
);

// GET /api/v1/procedures/:id/versions  (super_admin, manager, supervisor)
export const getProcedureVersions = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const versions = await proceduresService.getProcedureVersions(id);
    res.status(200).json(
      ApiResponse.success('Procedure versions retrieved successfully', {
        versions,
      }),
    );
  },
);

// POST /api/v1/procedures/:id/publish  (super_admin only — auth enforced by middleware)
export const publishProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const procedure = await proceduresService.publishProcedure(id, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure published successfully', { procedure }),
      );
  },
);

// PATCH /api/v1/procedures/:id/station  (super_admin only — auth enforced by middleware)
export const updateProcedureStations = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const parsed = updateStationsSchema.safeParse(req.body);
    if (!parsed.success) throw parsed.error;
    const ids =
      parsed.data.stationIds ??
      (parsed.data.stationId ? [parsed.data.stationId] : null);
    const procedure = await proceduresService.updateProcedureStations(id, ids, {
      userId: req.userId,
      name: req.user?.name,
    });
    res.status(200).json(
      ApiResponse.success('Procedure station updated successfully', {
        procedure,
      }),
    );
  },
);

const updatePromoSchema = z.object({
  isPromo: z.boolean(),
  promoStartsAt: z.string().nullable().optional(),
  promoExpiresAt: z.string().nullable().optional(),
  promoAudience: z.enum(['station', 'everyone']).optional(),
  assignUsers: z.array(z.string().uuid()).optional(),
  stationIds: z.array(z.string().uuid()).optional(),
});

export const updateProcedurePromo = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }
    const parsed = updatePromoSchema.safeParse(req.body);
    if (!parsed.success) throw parsed.error;

    const procedure = await proceduresService.updateProcedurePromo(
      id,
      parsed.data,
      {
        userId: req.userId,
        name: req.user?.name,
      },
    );
    res.status(200).json(
      ApiResponse.success('Procedure promo settings updated successfully', {
        procedure,
      }),
    );
  },
);

// POST /api/v1/procedures/:id/archive  (super_admin only — auth enforced by middleware)
export const archiveProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const procedure = await proceduresService.archiveProcedure(id, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure archived successfully', { procedure }),
      );
  },
);

// POST /api/v1/procedures/:id/unarchive  (super_admin only — auth enforced by middleware)
export const unarchiveProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const procedure = await proceduresService.unarchiveProcedure(id, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure unarchived successfully', { procedure }),
      );
  },
);

// DELETE /api/v1/procedures/:id  (super_admin only — auth enforced by middleware)
export const deleteProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new ApiError('Missing procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    const param = uuidIdParam.safeParse(req.params);
    if (!param.success) {
      throw new ApiError('Invalid procedure id', 400, true, '', {
        code: 'INVALID_INPUT',
      });
    }

    await proceduresService.deleteProcedure(param.data.id, {
      userId: req.userId,
      name: req.user?.name,
    });
    res
      .status(200)
      .json(
        ApiResponse.success('Procedure deleted successfully', { ok: true }),
      );
  },
);

// POST /api/v1/procedures/import  (super_admin only — auth enforced by middleware)
export const importProcedure = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    if (!req.file) {
      throw new ApiError(
        'No document file uploaded. Please attach a PDF, DOCX, CSV, or TXT file under "file".',
        400,
        true,
        '',
        { code: 'FILE_MISSING' },
      );
    }

    // 1. Extract raw text from file
    const extractedText = await extractDocumentText(req.file);

    // 2. Extract structured fields via AI (OpenAI / OpenRouter)
    const aiFields = await extractProcedureFieldsWithAi(extractedText);

    // 3. Create draft procedure with null/empty secondary fields as requested
    const procedure = await proceduresService.createProcedure(
      {
        ...aiFields,
        subcategoryId: null,
        stationIds: [],
        quizId: null,
        procedureImage: null,
        assignUsers: [],
        status: 'draft',
      },
      {
        employeeId: '',
        userId: req.userId,
        name: req.user?.name,
      },
    );

    res.status(201).json(
      ApiResponse.success('Procedure imported successfully as draft', {
        procedure,
      }),
    );
  },
);
