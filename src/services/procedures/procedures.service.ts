import ApiError from '../../shared/utils/ApiError.ts';
import crypto from 'node:crypto';
import * as notificationsService from '../v1/notifications.service.ts';
import {
  SQL,
  and,
  desc,
  eq,
  gt,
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
  procedureRevisionHistory,
  quiz,
  type ProcedureStatus,
} from '../../db/index.ts';

import { logger } from '../../config/logger.ts';
import {
  recordAudit,
  diffChanges,
  isSameValue,
  type AuditActor,
} from '../audit/audit.service.ts';
import {
  procedureBodySchema,
  type Block,
  type CreateProcedureInput,
  type UpdateProcedureInput,
  type ProcedureBody,
} from '../../db/procedure.schema.ts';
import { subcategories } from '../../db/subcategories.schema.ts';
import { categories } from '../../db/categories.schema.ts';
import { stations } from '../../db/stations.schema.ts';
import { employees } from '../../db/employee.schema.ts';
import { trainingChapters } from '../../db/schema/training-chapters.schema.ts';
import { updateCourse } from '../courses/courses.service.ts';
import {
  publicSubcategory,
  type PublicSubcategory,
} from '../categories/subcategories.service.ts';

// Wire shape returned by the API. Same fields as the row, with Date
// serialised to ISO and the JSON bodies parsed back to objects so the
// frontend can render without a second JSON.parse. category is the joined
// Category row — null when the procedure has no category (the row's
// category_id is null) or when the category was archived after this
// procedure was created (FK SET NULL).
export interface AssignedUserSummary {
  id: string;
  name: string;
}

export interface PublicProcedure {
  id: string;
  slug: string;
  titleEn: string;
  titleEs: string;
  purposeEn: string;
  purposeEs: string;
  subcategory: PublicSubcategory | null;
  stationIds: string[] | null;
  quizId: string | null;
  procedureImage: string | null;
  assignUsers?: AssignedUserSummary[] | string[] | null;
  isDirectlyAssigned?: boolean;
  isPromo: boolean;
  promoExpiresAt: string | null;
  promoStartsAt: string | null;
  promoAudience: 'station' | 'everyone';
  status: ProcedureStatus;
  previousStatus: ProcedureStatus | null;
  version?: number;
  contentRevision: number;
  hasUnreviewedChanges?: boolean;
  rootProcedureId?: string | null;
  showInListing?: boolean;
  changeSummaryEn?: string | null;
  changeSummaryEs?: string | null;
  previousBodyEn?: ProcedureBody | null;
  previousBodyEs?: ProcedureBody | null;
  bodyEn?: ProcedureBody;
  bodyEs?: ProcedureBody;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Parse stored JSON bodies back to the API shape. Fall back to an empty
 *  block list when the stored data doesn't validate — a single malformed row
 *  shouldn't 400 the whole list endpoint. Bad shape is logged with the row id
 *  and the first Zod issue so the offending record can be repaired. */
export function parseStoredBody(raw: unknown, where: string): ProcedureBody {
  const parsed = procedureBodySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  const shape =
    raw === null
      ? 'null'
      : Array.isArray(raw)
        ? `array(len=${raw.length})`
        : typeof raw === 'object'
          ? `object(keys=${Object.keys(raw as Record<string, unknown>).join(',')})`
          : typeof raw;
  logger.warn(
    `procedure body invalid (${where}): ${first?.path?.join('.') ?? '?'} - ${first?.message ?? 'invalid'} -> ${shape}`,
  );
  return { blocks: [] };
}

// Drizzle's leftJoin selects return one row per procedure with the joined
// subcategory (or null). publicProcedure takes that row shape directly.
export function publicProcedure(
  row: Readonly<typeof procedures.$inferSelect> & {
    subcategory: typeof subcategories.$inferSelect | null;
    stations?: { id: string; name: string }[] | undefined;
  },
  options: { includeBody?: boolean } = { includeBody: true },
): PublicProcedure {
  const p = row;
  const result: PublicProcedure = {
    id: p.id,
    slug: p.slug,
    titleEn: p.titleEn,
    titleEs: p.titleEs,
    purposeEn: p.purposeEn,
    purposeEs: p.purposeEs,
    subcategory: p.subcategory ? publicSubcategory(p.subcategory) : null,
    stationIds: p.stationIds,
    quizId: p.quizId,
    procedureImage: p.procedureImage,
    assignUsers: p.assignUsers,
    isPromo: p.isPromo ?? false,
    promoExpiresAt: p.promoExpiresAt ? p.promoExpiresAt.toISOString() : null,
    promoStartsAt: p.promoStartsAt ? p.promoStartsAt.toISOString() : null,
    promoAudience: (p.promoAudience as 'station' | 'everyone') ?? 'station',
    status: p.status,
    previousStatus: (p.previousStatus as ProcedureStatus) ?? null,
    version: p.version ?? 1,
    contentRevision: p.contentRevision ?? 1,
    rootProcedureId: p.rootProcedureId ?? null,
    showInListing: p.showInListing ?? true,
    changeSummaryEn: p.changeSummaryEn ?? null,
    changeSummaryEs: p.changeSummaryEs ?? null,
    createdBy: p.createdBy,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };

  if (options.includeBody) {
    result.bodyEn = parseStoredBody(p.blocksEn, `${p.id}/blocksEn`);
    result.bodyEs = parseStoredBody(p.blocksEs, `${p.id}/blocksEs`);
    result.previousBodyEn = p.previousBlocksEn
      ? parseStoredBody(p.previousBlocksEn, `${p.id}/previousBlocksEn`)
      : null;
    result.previousBodyEs = p.previousBlocksEs
      ? parseStoredBody(p.previousBlocksEs, `${p.id}/previousBlocksEs`)
      : null;
  }

  return result;
}

export async function resolveAssignedUsers(
  userIds: string[] | null | undefined,
): Promise<AssignedUserSummary[]> {
  if (!userIds || userIds.length === 0) return [];
  const rows = await db
    .select({ id: employees.id, name: employees.name })
    .from(employees)
    .where(inArray(employees.id, userIds));
  return rows;
}

// URL-safe slug from a human title. Lowercase, ASCII, hyphens.
// Diacritics get stripped (so "Limpieza" -> "limpieza"); everything else
// non-alphanumeric becomes a hyphen; repeated/edge hyphens collapse.
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// Append `-2`, `-3`, … on collision. Stops at 999 — past that we tack a
// short uuid suffix so we never loop forever.
async function generateUniqueSlug(base: string): Promise<string> {
  const seed = base.length > 0 ? base : 'untitled';
  const [hit] = await db
    .select({ slug: procedures.slug })
    .from(procedures)
    .where(eq(procedures.slug, seed))
    .limit(1);
  if (!hit) return seed;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${seed}-${i}`;
    const [exists] = await db
      .select({ slug: procedures.slug })
      .from(procedures)
      .where(eq(procedures.slug, candidate))
      .limit(1);
    if (!exists) return candidate;
  }
  return `${seed}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Validate a list of employee ids: every id must exist and point at an
 *  employee-role row. Shared by the generic `assignUsers` list and the promo
 *  employee list so both go through the same existence + role checks. */
async function assertValidAssignedEmployees(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const assigned = await db
    .select({ id: employees.id, role: employees.role })
    .from(employees)
    .where(
      sql`${employees.id} = ANY(ARRAY[${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])`,
    );

  if (assigned.length !== ids.length) {
    throw Object.assign(
      new ApiError('One or more assigned users do not exist', 400),
      {
        errorCode: 'ASSIGNED_USER_NOT_FOUND',
      },
    );
  }

  const invalidRoles = assigned.filter((a) => a.role !== 'employee');
  if (invalidRoles.length > 0) {
    throw Object.assign(
      new ApiError(
        'Only users with the employee role can be assigned to procedures',
        400,
      ),
      { errorCode: 'INVALID_ASSIGNED_USER_ROLE' },
    );
  }
}

/**
 * Employees who can actually see a procedure, so a notification never lands
 * on someone who cannot open it:
 *  - a General/kitchen-wide procedure (no stations) → every active employee;
 *  - a station-scoped procedure → active employees at those stations;
 *  - plus anyone explicitly assigned to it.
 * Deduped. Supervisors/managers receive it only when they meet one of the
 * above (they see procedures through the same station/assignment rules).
 */
async function resolveProcedureNotificationUserIds(
  assignUsers: string[] | null | undefined,
  stationIds: string[] | null | undefined,
): Promise<string[]> {
  const assigneeIds = assignUsers ?? [];
  const stationIdsArr = stationIds ?? [];

  // General procedure: visible kitchen-wide to every active employee.
  if (stationIdsArr.length === 0) {
    const rows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.status, 'active'));
    return rows.map((r) => r.userId).filter((id): id is string => Boolean(id));
  }

  const matches: SQL[] = [
    sql`${employees.stationIds} && ARRAY[${sql.join(
      stationIdsArr.map((sid) => sql`${sid}::uuid`),
      sql`, `,
    )}]`,
  ];
  if (assigneeIds.length > 0) {
    matches.push(inArray(employees.id, assigneeIds));
  }

  const rows = await db
    .select({ userId: employees.userId })
    .from(employees)
    .where(and(eq(employees.status, 'active'), or(...matches)!));

  return Array.from(
    new Set(
      rows.map((r) => r.userId).filter((id): id is string => Boolean(id)),
    ),
  );
}

/**
 * Everyone who should hear about a procedure publish/update:
 *  - employees who can actually see the procedure (station / assignment rules);
 *  - all super admins (audit copy);
 *  - all active supervisors and managers (oversight copy).
 * Deduped, and the acting user is never notified about their own action.
 */
async function resolveProcedureNotificationRecipients(params: {
  assignUsers: string[] | null | undefined;
  stationIds: string[] | null | undefined;
  actorUserId?: string | null | undefined;
  includeAudience?: boolean;
}): Promise<string[]> {
  const {
    assignUsers,
    stationIds,
    actorUserId,
    includeAudience = true,
  } = params;

  const [audienceUserIds, adminUserIds, oversightRows] = await Promise.all([
    includeAudience
      ? resolveProcedureNotificationUserIds(assignUsers, stationIds)
      : Promise.resolve([] as string[]),
    notificationsService.getSuperAdminUserIds(actorUserId ?? undefined),
    db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          inArray(employees.role, ['supervisor', 'manager']),
          eq(employees.status, 'active'),
        ),
      ),
  ]);

  const oversightUserIds = oversightRows
    .map((row) => row.userId)
    .filter((id): id is string => Boolean(id) && id !== actorUserId);

  return Array.from(
    new Set([...audienceUserIds, ...adminUserIds, ...oversightUserIds]),
  ).filter((id) => id !== actorUserId);
}

/**
 * Announce an active promo dish to its target audience.
 *
 * Fires only when a procedure transitions into an active promo, so re-saving
 * the promo config does not spam employees. Promos scheduled for a future
 * start are picked up by the promo-start cron once their window opens.
 */
function announcePromoIfActivated(params: {
  procedureId: string;
  titleEn: string;
  slug: string;
  status: ProcedureStatus | null | undefined;
  isPromo: boolean | null | undefined;
  promoStartsAt: Date | null | undefined;
  promoExpiresAt: Date | null | undefined;
  promoAudience: 'station' | 'everyone' | null | undefined;
  assignUsers: string[] | null | undefined;
  stationIds: string[] | null | undefined;
  wasPromo: boolean;
}): void {
  if (params.status !== 'published') return;
  const now = Date.now();
  const start = params.promoStartsAt
    ? new Date(params.promoStartsAt).getTime()
    : null;
  const end = params.promoExpiresAt
    ? new Date(params.promoExpiresAt).getTime()
    : null;
  const isActive =
    (start === null || start <= now) && (end === null || end > now);
  if (!params.isPromo || params.wasPromo || !isActive) return;

  notificationsService
    .notifyPromoAudience({
      procedureId: params.procedureId,
      titleEn: params.titleEn,
      slug: params.slug,
      promoAudience: params.promoAudience,
      assignUsers: params.assignUsers,
      stationIds: params.stationIds,
    })
    .catch((err) => {
      logger.error(
        { err, procedureId: params.procedureId },
        'Failed to send promo announcement',
      );
    });
}

export async function createProcedure(
  input: CreateProcedureInput,
  actor: AuditActor & { employeeId: string },
): Promise<PublicProcedure> {
  const bodyEn = procedureBodySchema.parse(input.bodyEn);
  const bodyEs = procedureBodySchema.parse(input.bodyEs);

  // Recipe cross-field rule: ingredients and factors travel together. If
  // either is set, both must be set, and every ingredient's amounts row
  // length must equal the factors length. Throws ServiceError so the
  // controller surfaces a clean 400. Walk every recipe block in both
  // language bodies.
  assertRecipeIngredientsAlign(bodyEn.blocks, 'en');
  assertRecipeIngredientsAlign(bodyEs.blocks, 'es');

  if (input.status === 'published') {
    assertCanPublish({
      titleEn: input.titleEn,
      titleEs: input.titleEs,
      purposeEn: input.purposeEn,
      purposeEs: input.purposeEs,
      subcategoryId: input.subcategoryId,
      stationIds: input.stationIds,
      blocksEn: bodyEn,
      blocksEs: bodyEs,
    });
  }

  // Method-block cross-field rule: every step marked critical must declare
  // a criticalLimit. Applies to method blocks AND the steps inside recipe
  // blocks (recipes have methods too).

  if (input.stationIds && input.stationIds.length > 0) {
    const st = await db
      .select({ id: stations.id })
      .from(stations)
      .where(inArray(stations.id, input.stationIds));
    if (st.length !== input.stationIds.length) {
      throw Object.assign(new ApiError('Station not found', 404), {
        errorCode: 'STATION_NOT_FOUND',
      });
    }
  }

  // Verify the picked subcategory exists. The FK has
  // SET NULL semantics — an invalid id would corrupt the row silently — so
  // we surface a clean 400 / 404 here.
  if (input.subcategoryId != null) {
    const [subcat] = await db
      .select({ id: subcategories.id, categoryStatus: categories.status })
      .from(subcategories)
      .innerJoin(categories, eq(categories.id, subcategories.categoryId))
      .where(eq(subcategories.id, input.subcategoryId))
      .limit(1);
    if (!subcat) {
      throw Object.assign(new ApiError('Subcategory not found', 404), {
        errorCode: 'SUBCATEGORY_NOT_FOUND',
      });
    }
    if (subcat.categoryStatus === 'archived') {
      throw Object.assign(
        new ApiError(
          'Cannot assign procedure to a subcategory of an archived category',
          400,
        ),
        { errorCode: 'CATEGORY_ARCHIVED' },
      );
    }
  }

  if (input.quizId != null) {
    // For now we don't strictly validate quiz existence, just let the DB throw a FK error
    // or we can add it later when Quizzes are fully implemented
  }

  // Validate assignUsers to ensure they are valid employees (and not super_admins)
  await assertValidAssignedEmployees(input.assignUsers ?? []);

  const id = crypto.randomUUID();
  const slug = await generateUniqueSlug(slugify(input.titleEn));
  const now = new Date();

  await db.insert(procedures).values({
    id,
    slug,
    titleEn: input.titleEn,
    titleEs: input.titleEs,
    purposeEn: input.purposeEn,
    purposeEs: input.purposeEs,
    subcategoryId: input.subcategoryId,
    stationIds: input.stationIds ?? null,
    quizId: input.quizId ?? null,
    procedureImage: input.procedureImage ?? null,
    assignUsers: input.assignUsers ?? null,
    isPromo: input.isPromo ?? false,
    promoExpiresAt: input.promoExpiresAt
      ? new Date(input.promoExpiresAt)
      : null,
    promoAudience: input.promoAudience ?? 'station',
    promoStartsAt: input.promoStartsAt ? new Date(input.promoStartsAt) : null,
    status: input.status,
    version: 1,
    showInListing:
      input.showInListing !== undefined ? input.showInListing : true,
    changeSummaryEn: input.changeSummaryEn ?? null,
    changeSummaryEs: input.changeSummaryEs ?? null,
    blocksEn: bodyEn,
    blocksEs: bodyEs,
    createdBy: actor.userId || null,
    createdAt: now,
    updatedAt: now,
  });

  const [row] = await db
    .select({
      proc: procedures,
      subcategory: subcategories,
    })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);
  if (!row) {
    throw Object.assign(new ApiError('Inserted procedure not found', 500), {
      errorCode: 'INTERNAL_ERROR',
    });
  }
  const pub = publicProcedure({
    ...row.proc,
    subcategory: row.subcategory,
  });
  if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  }

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: pub.titleEn,
    action: 'create',
    changes: {
      title: { from: null, to: input.titleEn },
      status: { from: null, to: input.status },
    },
  });

  // A procedure created directly as published (the editor's "Publish Now"
  // path) never goes through publishProcedure, so announce it here.
  if (row.proc.status === 'published' && !row.proc.isPromo) {
    resolveProcedureNotificationRecipients({
      assignUsers: row.proc.assignUsers,
      stationIds: row.proc.stationIds,
      actorUserId: actor?.userId,
    })
      .then((userIds) => {
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(userIds, 'procedure_published', {
          title: `New procedure published: ${row.proc.titleEn}`,
          message: `"${row.proc.titleEn}" has been published. Please review it.`,
          actionUrl: `/procedures/${row.proc.slug}`,
          metadata: {
            procedureId: id,
            procedureTitle: row.proc.titleEn,
            slug: row.proc.slug,
            revision: row.proc.contentRevision ?? 1,
          },
        });
      })
      .catch((err) => {
        logger.error(
          { err, procedureId: id },
          'Failed to send procedure published notifications',
        );
      });
  }

  announcePromoIfActivated({
    procedureId: id,
    titleEn: row.proc.titleEn,
    slug: row.proc.slug,
    status: row.proc.status,
    isPromo: row.proc.isPromo,
    promoStartsAt: row.proc.promoStartsAt,
    promoExpiresAt: row.proc.promoExpiresAt,
    promoAudience: row.proc.promoAudience,
    assignUsers: row.proc.assignUsers,
    stationIds: row.proc.stationIds,
    wasPromo: false,
  });

  return pub;
}

/** Update an existing procedure by ID. Follows the same validation as create. */
export async function updateProcedure(
  id: string,
  input: UpdateProcedureInput,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select()
    .from(procedures)
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  let bodyEn, bodyEs;

  if (input.bodyEn !== undefined) {
    bodyEn = procedureBodySchema.parse(input.bodyEn);
    assertRecipeIngredientsAlign(bodyEn.blocks, 'en');
  }

  if (input.bodyEs !== undefined) {
    bodyEs = procedureBodySchema.parse(input.bodyEs);
    assertRecipeIngredientsAlign(bodyEs.blocks, 'es');
  }

  const targetStatus = input.status ?? existing.status;
  if (targetStatus === 'published') {
    assertCanPublish({
      titleEn: input.titleEn ?? existing.titleEn,
      titleEs: input.titleEs ?? existing.titleEs,
      purposeEn: input.purposeEn ?? existing.purposeEn,
      purposeEs: input.purposeEs ?? existing.purposeEs,
      subcategoryId:
        input.subcategoryId !== undefined
          ? input.subcategoryId
          : existing.subcategoryId,
      stationIds:
        input.stationIds !== undefined ? input.stationIds : existing.stationIds,
      blocksEn: bodyEn ?? existing.blocksEn,
      blocksEs: bodyEs ?? existing.blocksEs,
    });
  }

  if (input.subcategoryId !== undefined && input.subcategoryId !== null) {
    const [subcat] = await db
      .select({ id: subcategories.id, categoryStatus: categories.status })
      .from(subcategories)
      .innerJoin(categories, eq(categories.id, subcategories.categoryId))
      .where(eq(subcategories.id, input.subcategoryId))
      .limit(1);
    if (!subcat) {
      throw Object.assign(new ApiError('Subcategory not found', 404), {
        errorCode: 'SUBCATEGORY_NOT_FOUND',
      });
    }
    if (subcat.categoryStatus === 'archived') {
      throw Object.assign(
        new ApiError(
          'Cannot assign procedure to a subcategory of an archived category',
          400,
        ),
        { errorCode: 'CATEGORY_ARCHIVED' },
      );
    }
  }

  if (input.stationIds && input.stationIds.length > 0) {
    const st = await db
      .select({ id: stations.id })
      .from(stations)
      .where(inArray(stations.id, input.stationIds));
    if (st.length !== input.stationIds.length) {
      throw Object.assign(new ApiError('Station not found', 404), {
        errorCode: 'STATION_NOT_FOUND',
      });
    }
  }

  if (input.assignUsers && input.assignUsers.length > 0) {
    const assigned = await db
      .select({ id: employees.id, role: employees.role })
      .from(employees)
      .where(
        sql`${employees.id} = ANY(ARRAY[${sql.join(
          input.assignUsers.map((uid) => sql`${uid}::uuid`),
          sql`, `,
        )}])`,
      );

    if (assigned.length !== input.assignUsers.length) {
      throw Object.assign(
        new ApiError('One or more assigned users do not exist', 400),
        { errorCode: 'ASSIGNED_USER_NOT_FOUND' },
      );
    }
    const invalidRoles = assigned.filter((a) => a.role !== 'employee');
    if (invalidRoles.length > 0) {
      throw Object.assign(
        new ApiError(
          'Only users with the employee role can be assigned to procedures',
          400,
        ),
        { errorCode: 'INVALID_ASSIGNED_USER_ROLE' },
      );
    }
  }

  const contentOrQuizChanged =
    (input.titleEn !== undefined && input.titleEn !== existing.titleEn) ||
    (input.titleEs !== undefined && input.titleEs !== existing.titleEs) ||
    (input.purposeEn !== undefined && input.purposeEn !== existing.purposeEn) ||
    (input.purposeEs !== undefined && input.purposeEs !== existing.purposeEs) ||
    (input.procedureImage !== undefined &&
      input.procedureImage !== existing.procedureImage) ||
    (input.quizId !== undefined && input.quizId !== existing.quizId) ||
    (bodyEn !== undefined &&
      JSON.stringify(bodyEn) !== JSON.stringify(existing.blocksEn)) ||
    (bodyEs !== undefined &&
      JSON.stringify(bodyEs) !== JSON.stringify(existing.blocksEs));

  const procedureBodyChanged =
    (bodyEn !== undefined &&
      JSON.stringify(bodyEn) !== JSON.stringify(existing.blocksEn)) ||
    (bodyEs !== undefined &&
      JSON.stringify(bodyEs) !== JSON.stringify(existing.blocksEs));

  if (
    existing.status === 'published' &&
    input.createNewVersion === true &&
    !input.changeSummaryEn?.trim() &&
    !input.changeSummaryEs?.trim()
  ) {
    throw Object.assign(
      new ApiError(
        'Add a short change summary before publishing procedure updates',
        400,
      ),
      { errorCode: 'PROCEDURE_CHANGE_SUMMARY_REQUIRED' },
    );
  }

  // Validate first so a rejected version update cannot leave an archive row
  // behind without publishing the updated procedure.
  const rootId = existing.rootProcedureId ?? existing.id;
  if (input.createNewVersion === true) {
    const archiveSlug = `${existing.slug}-v${existing.version ?? 1}-${crypto.randomUUID().slice(0, 6)}`;
    await db.insert(procedures).values({
      id: crypto.randomUUID(),
      slug: archiveSlug,
      titleEn: existing.titleEn,
      titleEs: existing.titleEs,
      purposeEn: existing.purposeEn,
      purposeEs: existing.purposeEs,
      subcategoryId: existing.subcategoryId,
      stationIds: existing.stationIds,
      quizId: existing.quizId,
      procedureImage: existing.procedureImage,
      assignUsers: existing.assignUsers,
      status: 'archived',
      version: existing.version ?? 1,
      rootProcedureId: rootId,
      showInListing: false,
      changeSummaryEn: existing.changeSummaryEn,
      changeSummaryEs: existing.changeSummaryEs,
      blocksEn: existing.blocksEn,
      blocksEs: existing.blocksEs,
      isPromo: false,
      promoExpiresAt: null,
      promoStartsAt: null,
      promoAudience: existing.promoAudience ?? 'station',
      createdBy: existing.createdBy,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    });
  }

  const now = new Date();
  const isFirstPublish =
    existing.status === 'draft' &&
    targetStatus === 'published' &&
    (existing.version ?? 1) === 1 &&
    !existing.previousStatus;

  const shouldBumpUpdatedAt =
    isFirstPublish || input.createNewVersion === true || contentOrQuizChanged;

  const procedureUpdate = {
    ...(input.titleEn !== undefined && { titleEn: input.titleEn }),
    ...(input.titleEs !== undefined && { titleEs: input.titleEs }),
    ...(input.purposeEn !== undefined && { purposeEn: input.purposeEn }),
    ...(input.purposeEs !== undefined && { purposeEs: input.purposeEs }),
    ...(input.subcategoryId !== undefined && {
      subcategoryId: input.subcategoryId,
    }),
    ...(input.stationIds !== undefined && { stationIds: input.stationIds }),
    ...(input.quizId !== undefined && { quizId: input.quizId }),
    ...(input.procedureImage !== undefined && {
      procedureImage: input.procedureImage,
    }),
    ...(input.assignUsers !== undefined && {
      assignUsers: input.assignUsers,
    }),
    ...(input.isPromo !== undefined && { isPromo: input.isPromo }),
    ...(input.promoExpiresAt !== undefined && {
      promoExpiresAt: input.promoExpiresAt
        ? new Date(input.promoExpiresAt)
        : null,
    }),
    ...(input.promoAudience !== undefined && {
      promoAudience: input.promoAudience,
    }),
    ...(input.promoStartsAt !== undefined && {
      promoStartsAt: input.promoStartsAt ? new Date(input.promoStartsAt) : null,
    }),
    ...(input.status !== undefined && {
      status: input.status,
      previousStatus: null,
    }),
    ...(input.createNewVersion === true && {
      version: (existing.version ?? 1) + 1,
      rootProcedureId: rootId,
    }),
    ...(input.showInListing !== undefined && {
      showInListing: input.showInListing,
    }),
    ...(input.changeSummaryEn !== undefined && {
      changeSummaryEn: input.changeSummaryEn,
    }),
    ...(input.changeSummaryEs !== undefined && {
      changeSummaryEs: input.changeSummaryEs,
    }),
    ...(bodyEn !== undefined && { blocksEn: bodyEn }),
    ...(bodyEs !== undefined && { blocksEs: bodyEs }),
    // Keep the prior body so employees can read the old and new
    // wording together, including for minor edits that do not bump version.
    ...(procedureBodyChanged && {
      previousBlocksEn: existing.blocksEn,
      previousBlocksEs: existing.blocksEs,
    }),
    ...(contentOrQuizChanged && {
      contentRevision: (existing.contentRevision ?? 1) + 1,
    }),
    ...(isFirstPublish && { createdAt: now }),
    ...(shouldBumpUpdatedAt && { updatedAt: now }),
  };

  if (procedureBodyChanged && contentOrQuizChanged) {
    const revision = (existing.contentRevision ?? 1) + 1;
    await db.transaction(async (tx) => {
      await tx
        .update(procedures)
        .set(procedureUpdate)
        .where(eq(procedures.id, id));
      await tx.insert(procedureRevisionHistory).values({
        procedureId: id,
        revision,
        previousBlocksEn: existing.blocksEn,
        previousBlocksEs: existing.blocksEs,
      });
    });
  } else {
    await db
      .update(procedures)
      .set(procedureUpdate)
      .where(eq(procedures.id, id));
  }

  const [row] = await db
    .select({
      proc: procedures,
      subcategory: subcategories,
    })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!row) {
    throw Object.assign(new ApiError('Updated procedure not found', 500), {
      errorCode: 'INTERNAL_ERROR',
    });
  }
  const pub = publicProcedure({
    ...row.proc,
    subcategory: row.subcategory,
  });
  if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  }

  const changes = diffChanges(
    existing as unknown as Record<string, unknown>,
    row.proc as unknown as Record<string, unknown>,
    [
      'titleEn',
      'titleEs',
      'purposeEn',
      'purposeEs',
      'status',
      'subcategoryId',
      'stationIds',
      'assignUsers',
      'isPromo',
      'blocksEn',
      'blocksEs',
    ],
  );
  if (changes) {
    await recordAudit({
      actor,
      itemType: 'procedure',
      itemId: id,
      itemName: row.proc.titleEn,
      action: 'update',
      changes,
    });
  }

  // Notify everyone affected when a live procedure's content changes:
  // employees who can see it, all super admins, and all active supervisors /
  // managers. Edits to an *already published* procedure used to save silently:
  // employees saw the "Review changes" badge yet never received a bell.
  const contentChanged =
    contentOrQuizChanged || input.createNewVersion === true;
  const promoJustActivated = Boolean(row.proc.isPromo && !existing.isPromo);
  if (targetStatus === 'published' && contentChanged && !promoJustActivated) {
    const wasPublished = existing.status === 'published';
    const type: 'procedure_published' | 'procedure_updated' = wasPublished
      ? 'procedure_updated'
      : 'procedure_published';

    resolveProcedureNotificationRecipients({
      assignUsers: row.proc.assignUsers,
      stationIds: row.proc.stationIds,
      actorUserId: actor?.userId,
    })
      .then((userIds) => {
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(userIds, type, {
          title: wasPublished
            ? `Procedure updated: ${row.proc.titleEn}`
            : `New procedure published: ${row.proc.titleEn}`,
          message: wasPublished
            ? `"${row.proc.titleEn}" has been updated. Please review the changes.`
            : `"${row.proc.titleEn}" has been published. Please review it.`,
          actionUrl: `/procedures/${row.proc.slug}`,
          metadata: {
            procedureId: id,
            procedureTitle: row.proc.titleEn,
            slug: row.proc.slug,
            revision: row.proc.contentRevision ?? 1,
          },
        });
      })
      .catch((err) => {
        logger.error(
          { err, procedureId: id },
          'Failed to send procedure update notifications',
        );
      });
  }

  // A promo dish gets its own announcement instead of the generic procedure
  // notification when it first goes live.
  announcePromoIfActivated({
    procedureId: id,
    titleEn: row.proc.titleEn,
    slug: row.proc.slug,
    status: row.proc.status,
    isPromo: row.proc.isPromo,
    promoStartsAt: row.proc.promoStartsAt,
    promoExpiresAt: row.proc.promoExpiresAt,
    promoAudience: row.proc.promoAudience,
    assignUsers: row.proc.assignUsers,
    stationIds: row.proc.stationIds,
    wasPromo: existing.isPromo === true,
  });

  // If requested, also create a new version for any course linking this procedure
  if (input.createNewVersion === true && input.bumpLinkedCourses === true) {
    try {
      const linkedChapters = await db
        .select({ courseId: trainingChapters.courseId })
        .from(trainingChapters)
        .where(eq(trainingChapters.procedureId, id));

      const linkedCourseIds = Array.from(
        new Set(linkedChapters.map((c) => c.courseId).filter(Boolean)),
      );

      for (const courseId of linkedCourseIds) {
        await updateCourse(
          courseId,
          {
            createNewVersion: true,
            changeSummaryEn: `Updated linked procedure: ${input.titleEn || existing.titleEn}`,
            changeSummaryEs: `Procedimiento vinculado actualizado: ${input.titleEs || existing.titleEs}`,
          },
          actor,
        );
      }
    } catch (err) {
      logger.warn(
        `Failed to auto-bump linked courses for procedure ${id}: ${err}`,
      );
    }
  }

  return pub;
}

/**
 * Automatically archives promo dishes whose expiration date has passed.
 * Once archived, they are no longer visible on the kitchen floor or to employees.
 */
export async function autoArchiveExpiredPromos(): Promise<void> {
  try {
    await db
      .update(procedures)
      .set({
        previousStatus: sql`coalesce(${procedures.status}, 'published')`,
        status: 'archived',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(procedures.isPromo, true),
          sql`${procedures.promoExpiresAt} IS NOT NULL`,
          sql`${procedures.promoExpiresAt} <= NOW()`,
          sql`${procedures.status} != 'archived'`,
        ),
      );
  } catch (err) {
    logger.error({ err }, 'Failed to auto-archive expired promo dishes');
  }
}

/** Admin-only list of procedures. Newest first. Optionally filtered by:
 *  - `status`         – 'draft' | 'published'
 *  - `stationIds`     – one or more station UUIDs (OR semantics)
 *  - `subcategoryIds` – one or more subcategory UUIDs (OR semantics)
 *  - `categoryIds`    – one or more category UUIDs (OR semantics)
 *  - `categoryType`   – category_type exact match, case-insensitive
 *    (e.g. 'general' or station-based types). AND-combined with the rest.
 *
 *  Returns the full public shape so the editor can re-open a draft without a
 *  second fetch. */
export async function listProcedures(
  filter: {
    status?: ProcedureStatus | undefined;
    isPromo?: boolean | undefined;
    stationIds?: string[] | undefined;
    assignedEmployeeId?: string | undefined;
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
                  blk->'procedureIds' ? ${procedures.id}::text
                  OR (${procedures.rootProcedureId} IS NOT NULL AND blk->'procedureIds' ? ${procedures.rootProcedureId}::text)
                )
            )
          )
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
  if (Boolean(filter.assignedEmployeeId) || filter.showInListing === true) {
    if (completedCourseMatchForListing) {
      conditions.push(
        or(eq(procedures.showInListing, true), completedCourseMatchForListing)!,
      );
    } else {
      conditions.push(eq(procedures.showInListing, true));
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

/** Fetch a single procedure by slug (used by the public doc view). Returns
 *  `null` when the slug doesn't match anything — the caller decides whether
 *  that's a 404 or just an empty result. Works for both drafts and published;
 *  status-based gating happens at the route layer. */
export async function getProcedureBySlug(
  slug: string,
  actor?:
    | {
        role?: string | undefined;
        employeeId?: string | undefined;
        isSuperAdmin?: boolean | undefined;
      }
    | undefined,
): Promise<PublicProcedure | null> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      slug,
    );
  const condition = isUuid
    ? or(eq(procedures.id, slug), eq(procedures.slug, slug))
    : eq(procedures.slug, slug);

  const [row] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(condition)
    .limit(1);
  if (!row) return null;

  // Auto-archive promo dish if expired
  if (
    row.proc.isPromo &&
    row.proc.promoExpiresAt &&
    new Date(row.proc.promoExpiresAt).getTime() <= Date.now() &&
    row.proc.status !== 'archived'
  ) {
    const now = new Date();
    await db
      .update(procedures)
      .set({
        previousStatus: row.proc.status,
        status: 'archived',
        updatedAt: now,
      })
      .where(eq(procedures.id, row.proc.id));
    row.proc.status = 'archived';
  }

  const isAdmin =
    Boolean(actor?.isSuperAdmin) ||
    actor?.role === 'super_admin' ||
    actor?.role === 'manager';

  // Archived procedures are not visible to regular employees
  if (!isAdmin && row.proc.status === 'archived') {
    return null;
  }

  const pub = publicProcedure({ ...row.proc, subcategory: row.subcategory });

  if (!isAdmin && actor?.employeeId) {
    const [review] = await db
      .select({ reviewedRevision: procedureReviews.reviewedRevision })
      .from(procedureReviews)
      .where(
        and(
          eq(procedureReviews.employeeId, actor.employeeId),
          eq(procedureReviews.procedureId, row.proc.id),
        ),
      )
      .limit(1);
    const reviewedRevision = review?.reviewedRevision;
    const effectiveReviewedRevision = reviewedRevision ?? 1;
    pub.hasUnreviewedChanges =
      reviewedRevision !== undefined
        ? (row.proc.contentRevision ?? 1) > reviewedRevision
        : (row.proc.contentRevision ?? 1) > 1;
    if (pub.hasUnreviewedChanges) {
      const [firstPendingBodyChange] = await db
        .select({
          previousBlocksEn: procedureRevisionHistory.previousBlocksEn,
          previousBlocksEs: procedureRevisionHistory.previousBlocksEs,
        })
        .from(procedureRevisionHistory)
        .where(
          and(
            eq(procedureRevisionHistory.procedureId, row.proc.id),
            gt(procedureRevisionHistory.revision, effectiveReviewedRevision),
          ),
        )
        .orderBy(procedureRevisionHistory.revision)
        .limit(1);
      if (firstPendingBodyChange) {
        pub.previousBodyEn = firstPendingBodyChange.previousBlocksEn
          ? parseStoredBody(
              firstPendingBodyChange.previousBlocksEn,
              `${row.proc.id}/pendingPreviousBlocksEn`,
            )
          : null;
        pub.previousBodyEs = firstPendingBodyChange.previousBlocksEs
          ? parseStoredBody(
              firstPendingBodyChange.previousBlocksEs,
              `${row.proc.id}/pendingPreviousBlocksEs`,
            )
          : null;
      }
    } else {
      pub.previousBodyEn = null;
      pub.previousBodyEs = null;
    }
  }

  if (isAdmin) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  } else {
    const employeeId = actor?.employeeId;
    pub.isDirectlyAssigned = Boolean(
      employeeId &&
      row.proc.assignUsers &&
      row.proc.assignUsers.includes(employeeId),
    );
    delete pub.assignUsers;
  }

  return pub;
}

/** Save the latest employee-reviewed procedure content revision. */
export async function markProcedureReviewed(
  idOrSlug: string,
  employeeId: string,
  requestedRevision: number,
): Promise<{ reviewedRevision: number }> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrSlug,
    );
  const [procedure] = await db
    .select({ id: procedures.id, contentRevision: procedures.contentRevision })
    .from(procedures)
    .where(isUuid ? eq(procedures.id, idOrSlug) : eq(procedures.slug, idOrSlug))
    .limit(1);
  if (!procedure) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  const currentRevision = procedure.contentRevision ?? 1;
  if (
    !Number.isInteger(requestedRevision) ||
    requestedRevision < 1 ||
    requestedRevision > currentRevision
  ) {
    throw Object.assign(new ApiError('Invalid procedure revision', 400), {
      errorCode: 'INVALID_INPUT',
    });
  }
  await db
    .insert(procedureReviews)
    .values({
      employeeId,
      procedureId: procedure.id,
      reviewedRevision: requestedRevision,
    })
    .onConflictDoUpdate({
      target: [procedureReviews.employeeId, procedureReviews.procedureId],
      set: {
        reviewedRevision: sql`greatest(${procedureReviews.reviewedRevision}, ${requestedRevision})`,
        reviewedAt: new Date(),
      },
    });
  return { reviewedRevision: requestedRevision };
}

/**
 * Returns all versions sharing the same root procedure lineage.
 * Ordered newest version first.
 */
export async function getProcedureVersions(
  idOrSlug: string,
): Promise<PublicProcedure[]> {
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrSlug,
    );

  let current = isUuid
    ? (
        await db
          .select({
            id: procedures.id,
            rootProcedureId: procedures.rootProcedureId,
          })
          .from(procedures)
          .where(eq(procedures.id, idOrSlug))
          .limit(1)
      )[0]
    : undefined;

  if (!current) {
    const [bySlug] = await db
      .select({
        id: procedures.id,
        rootProcedureId: procedures.rootProcedureId,
      })
      .from(procedures)
      .where(eq(procedures.slug, idOrSlug))
      .limit(1);
    current = bySlug;
  }

  if (!current) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  const rootId = current.rootProcedureId ?? current.id;

  const rows = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(
      or(eq(procedures.id, rootId), eq(procedures.rootProcedureId, rootId)),
    )
    .orderBy(desc(procedures.version), desc(procedures.updatedAt));

  return rows.map((r) =>
    publicProcedure({ ...r.proc, subcategory: r.subcategory }),
  );
}

/** Archive a procedure (draft → archived or published → archived).
 *  Saves the current status in `previousStatus` so it can be restored.
 *  Throws 404 when the id doesn't exist or the procedure is already archived. */
export async function archiveProcedure(
  id: string,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const now = new Date();
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (existing.proc.status === 'archived') {
    throw Object.assign(new ApiError('Procedure is already archived', 409), {
      errorCode: 'ALREADY_ARCHIVED',
    });
  }

  await db
    .update(procedures)
    .set({
      previousStatus: existing.proc.status,
      status: 'archived',
      updatedAt: now,
    })
    .where(eq(procedures.id, id));

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: existing.proc.titleEn,
    action: 'archive',
    changes: {
      status: { from: existing.proc.status, to: 'archived' },
    },
  });

  return publicProcedure({
    ...existing.proc,
    status: 'archived',
    previousStatus: existing.proc.status,
    updatedAt: now,
    subcategory: existing.subcategory,
  });
}

/** Unarchive a procedure — restores it to its `previousStatus` (draft or
 *  published). Falls back to 'draft' if no previousStatus was recorded.
 *  Throws 404 when the id doesn't exist or the procedure is not archived. */
export async function unarchiveProcedure(
  id: string,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const now = new Date();
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (existing.proc.status !== 'archived') {
    throw Object.assign(new ApiError('Procedure is not archived', 409), {
      errorCode: 'NOT_ARCHIVED',
    });
  }

  const restoreStatus: ProcedureStatus =
    (existing.proc.previousStatus as ProcedureStatus) ?? 'draft';

  await db
    .update(procedures)
    .set({
      status: restoreStatus,
      previousStatus: null,
      updatedAt: now,
    })
    .where(eq(procedures.id, id));

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: existing.proc.titleEn,
    action: 'unarchive',
    changes: {
      status: { from: 'archived', to: restoreStatus },
    },
  });

  return publicProcedure({
    ...existing.proc,
    status: restoreStatus,
    previousStatus: null,
    updatedAt: now,
    subcategory: existing.subcategory,
  });
}

/** Update the station links of a procedure (array, null clears). */
export async function updateProcedureStations(
  id: string,
  stationIds: string[] | null,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const now = new Date();
  const ids = stationIds ?? [];
  if (ids.length > 0) {
    const st = await db
      .select({ id: stations.id })
      .from(stations)
      .where(inArray(stations.id, ids));
    if (st.length !== ids.length) {
      throw Object.assign(new ApiError('Station not found', 404), {
        errorCode: 'STATION_NOT_FOUND',
      });
    }
  }

  const [before] = await db
    .select({ titleEn: procedures.titleEn, stationIds: procedures.stationIds })
    .from(procedures)
    .where(eq(procedures.id, id))
    .limit(1);

  await db
    .update(procedures)
    .set({ stationIds: ids.length > 0 ? ids : null, updatedAt: now })
    .where(eq(procedures.id, id));
  const [row] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);
  if (!row) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (!isSameValue(before?.stationIds ?? null, row.proc.stationIds)) {
    await recordAudit({
      actor,
      itemType: 'procedure',
      itemId: id,
      itemName: row.proc.titleEn,
      action: 'update',
      changes: {
        stationIds: {
          from: before?.stationIds ?? null,
          to: row.proc.stationIds,
        },
      },
    });
  }

  return publicProcedure({ ...row.proc, subcategory: row.subcategory });
}

export interface UpdateProcedurePromoInput {
  isPromo: boolean;
  promoStartsAt?: string | null | undefined;
  promoExpiresAt?: string | null | undefined;
  promoAudience?: 'station' | 'everyone' | undefined;
  assignUsers?: string[] | undefined;
  stationIds?: string[] | undefined;
}

export async function updateProcedurePromo(
  id: string,
  input: UpdateProcedurePromoInput,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (input.stationIds && input.stationIds.length > 0) {
    const st = await db
      .select({ id: stations.id })
      .from(stations)
      .where(inArray(stations.id, input.stationIds));
    if (st.length !== input.stationIds.length) {
      throw Object.assign(new ApiError('Station not found', 404), {
        errorCode: 'STATION_NOT_FOUND',
      });
    }
  }

  if (input.assignUsers && input.assignUsers.length > 0) {
    await assertValidAssignedEmployees(input.assignUsers);
  }

  await db
    .update(procedures)
    .set({
      isPromo: input.isPromo,
      promoStartsAt:
        input.isPromo && input.promoStartsAt
          ? new Date(input.promoStartsAt)
          : null,
      promoExpiresAt:
        input.isPromo && input.promoExpiresAt
          ? new Date(input.promoExpiresAt)
          : null,
      promoAudience: input.isPromo
        ? (input.promoAudience ?? 'station')
        : 'station',
      assignUsers:
        input.isPromo && input.assignUsers ? input.assignUsers : null,
      ...(input.stationIds !== undefined && {
        stationIds: input.stationIds.length > 0 ? input.stationIds : null,
      }),
    })
    .where(eq(procedures.id, id));

  const [row] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!row) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: row.proc.titleEn,
    action: 'update',
    changes: {
      isPromo: {
        from: existing.proc.isPromo,
        to: row.proc.isPromo,
      },
    },
  });

  announcePromoIfActivated({
    procedureId: id,
    titleEn: row.proc.titleEn,
    slug: row.proc.slug,
    status: row.proc.status,
    isPromo: row.proc.isPromo,
    promoStartsAt: row.proc.promoStartsAt,
    promoExpiresAt: row.proc.promoExpiresAt,
    promoAudience: row.proc.promoAudience,
    assignUsers: row.proc.assignUsers,
    stationIds: row.proc.stationIds,
    wasPromo: existing.proc.isPromo === true,
  });

  const pub = publicProcedure({ ...row.proc, subcategory: row.subcategory });
  if (row.proc.assignUsers && row.proc.assignUsers.length > 0) {
    pub.assignUsers = await resolveAssignedUsers(row.proc.assignUsers);
  }
  return pub;
}

/** Publish a procedure (draft → published).
 *  Throws 404 when the id doesn't exist, 409 when already published or archived. */
export async function publishProcedure(
  id: string,
  actor: AuditActor,
): Promise<PublicProcedure> {
  const [existing] = await db
    .select({ proc: procedures, subcategory: subcategories })
    .from(procedures)
    .leftJoin(subcategories, eq(subcategories.id, procedures.subcategoryId))
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  if (existing.proc.status === 'published') {
    throw Object.assign(new ApiError('Procedure is already published', 409), {
      errorCode: 'ALREADY_PUBLISHED',
    });
  }

  if (existing.proc.status === 'archived') {
    throw Object.assign(
      new ApiError(
        'Archived procedure cannot be published. Unarchive it first.',
        409,
      ),
      { errorCode: 'ARCHIVED' },
    );
  }

  if (
    (existing.proc.version ?? 1) > 1 &&
    !existing.proc.changeSummaryEn?.trim() &&
    !existing.proc.changeSummaryEs?.trim()
  ) {
    throw Object.assign(
      new ApiError(
        'Add a short change summary before publishing procedure updates',
        400,
      ),
      { errorCode: 'PROCEDURE_CHANGE_SUMMARY_REQUIRED' },
    );
  }

  assertCanPublish({
    titleEn: existing.proc.titleEn,
    titleEs: existing.proc.titleEs,
    purposeEn: existing.proc.purposeEn,
    purposeEs: existing.proc.purposeEs,
    subcategoryId: existing.proc.subcategoryId,
    stationIds: existing.proc.stationIds,
    blocksEn: existing.proc.blocksEn,
    blocksEs: existing.proc.blocksEs,
  });

  const now = new Date();
  const isFirstPublish =
    (existing.proc.version ?? 1) === 1 && !existing.proc.previousStatus;
  await db
    .update(procedures)
    .set({
      status: 'published',
      ...(isFirstPublish && { createdAt: now }),
      updatedAt: now,
    })
    .where(eq(procedures.id, id));

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: existing.proc.titleEn,
    action: 'publish',
    changes: {
      status: { from: existing.proc.status, to: 'published' },
    },
  });

  // Notify everyone affected:
  // - Audience: employees who can see the procedure (station / assignment rules).
  // - Oversight: all super admins + all active supervisors/managers.
  // Deduped, and the actor is never notified about their own action.
  resolveProcedureNotificationRecipients({
    assignUsers: existing.proc.assignUsers,
    stationIds: existing.proc.stationIds,
    actorUserId: actor?.userId,
  })
    .then((userIds) => {
      if (userIds.length === 0) return;
      const type = existing.proc.isPromo
        ? 'promo_announcement'
        : isFirstPublish
          ? 'procedure_published'
          : 'procedure_updated';
      return notificationsService.notifyMany(userIds, type, {
        title: existing.proc.isPromo
          ? `New promo dish: ${existing.proc.titleEn}`
          : isFirstPublish
            ? `New procedure published: ${existing.proc.titleEn}`
            : `Procedure updated: ${existing.proc.titleEn}`,
        message: existing.proc.isPromo
          ? `"${existing.proc.titleEn}" is now live. Please review it.`
          : isFirstPublish
            ? `"${existing.proc.titleEn}" has been published. Please review it.`
            : `"${existing.proc.titleEn}" has been updated. Please review the changes.`,
        actionUrl: `/procedures/${existing.proc.slug}`,
        metadata: {
          procedureId: id,
          procedureTitle: existing.proc.titleEn,
          slug: existing.proc.slug,
        },
      });
    })
    .catch((err) => {
      logger.error(
        { err, procedureId: id },
        'Failed to send procedure notifications',
      );
    });

  // Publishing a promo (draft → live) is the moment it becomes available.
  announcePromoIfActivated({
    procedureId: id,
    titleEn: existing.proc.titleEn,
    slug: existing.proc.slug,
    status: 'published',
    isPromo: existing.proc.isPromo,
    promoStartsAt: existing.proc.promoStartsAt,
    promoExpiresAt: existing.proc.promoExpiresAt,
    promoAudience: existing.proc.promoAudience,
    assignUsers: existing.proc.assignUsers,
    stationIds: existing.proc.stationIds,
    wasPromo: false,
  });

  return publicProcedure({
    ...existing.proc,
    status: 'published',
    updatedAt: now,
    subcategory: existing.subcategory,
  });
}

/** Delete a procedure by ID.
 *  Also cascade deletes any quiz linked to this procedure.
 *  Throws 404 when the id doesn't exist. */
export async function deleteProcedure(
  id: string,
  actor: AuditActor,
): Promise<void> {
  // Capture the title first — after the DELETE the label is gone.
  const [existing] = await db
    .select({
      id: procedures.id,
      quizId: procedures.quizId,
      titleEn: procedures.titleEn,
    })
    .from(procedures)
    .where(eq(procedures.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Procedure not found', 404), {
      errorCode: 'NOT_FOUND',
    });
  }

  await db.delete(procedures).where(eq(procedures.id, id));

  await recordAudit({
    actor,
    itemType: 'procedure',
    itemId: id,
    itemName: existing.titleEn,
    action: 'delete',
    changes: { title: { from: existing.titleEn, to: null } },
  });

  // If this procedure had a linked quiz, delete it as well (if no other procedure shares it)
  if (existing.quizId) {
    const [otherProc] = await db
      .select({ id: procedures.id })
      .from(procedures)
      .where(eq(procedures.quizId, existing.quizId))
      .limit(1);

    if (!otherProc) {
      await db.delete(quiz).where(eq(quiz.id, existing.quizId));
    }
  }
}

function assertRecipeIngredientsAlign(
  blocks: Block[],
  lang: 'en' | 'es',
): void {
  for (const block of blocks) {
    if (block.kind !== 'ingredients') continue;
    const recipe = block;
    const hasIngredients = (recipe.ingredients?.length ?? 0) > 0;
    const hasFactors = (recipe.factors?.length ?? 0) > 0;
    if (hasIngredients !== hasFactors) {
      throw Object.assign(
        new ApiError(
          `Block ingredients and factors must be set together (${lang}).`,
          400,
        ),
        { errorCode: 'INVALID_INPUT' },
      );
    }
    if (!hasIngredients || !recipe.factors || !recipe.ingredients) continue;
    const expected = recipe.factors.length;
    for (const ingredient of recipe.ingredients) {
      if (ingredient.amounts.length !== expected) {
        throw Object.assign(
          new ApiError(
            `Ingredient "${ingredient.name}" has ${ingredient.amounts.length} amounts but ${expected} factors are defined (${lang}).`,
            400,
          ),
          { errorCode: 'INVALID_INPUT' },
        );
      }
    }
  }
}

function extractBlocks(raw: unknown): unknown[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (
    typeof raw === 'object' &&
    'blocks' in raw &&
    Array.isArray((raw as { blocks: unknown[] }).blocks)
  ) {
    return (raw as { blocks: unknown[] }).blocks;
  }
  return [];
}

export function assertCanPublish(procedure: {
  titleEn?: string | null | undefined;
  titleEs?: string | null | undefined;
  purposeEn?: string | null | undefined;
  purposeEs?: string | null | undefined;
  subcategoryId?: string | null | undefined;
  stationIds?: string[] | null | undefined;
  blocksEn?: unknown;
  blocksEs?: unknown;
}): void {
  if (!procedure.titleEn || procedure.titleEn.trim().length === 0) {
    throw Object.assign(
      new ApiError('English title is required to publish a procedure.', 400),
      { errorCode: 'TITLE_EN_REQUIRED' },
    );
  }

  if (!procedure.titleEs || procedure.titleEs.trim().length === 0) {
    throw Object.assign(
      new ApiError('Spanish title is required to publish a procedure.', 400),
      { errorCode: 'TITLE_ES_REQUIRED' },
    );
  }

  if (!procedure.purposeEn || procedure.purposeEn.trim().length === 0) {
    throw Object.assign(
      new ApiError('English purpose is required to publish a procedure.', 400),
      { errorCode: 'PURPOSE_EN_REQUIRED' },
    );
  }

  if (!procedure.purposeEs || procedure.purposeEs.trim().length === 0) {
    throw Object.assign(
      new ApiError('Spanish purpose is required to publish a procedure.', 400),
      { errorCode: 'PURPOSE_ES_REQUIRED' },
    );
  }

  if (!procedure.subcategoryId || procedure.subcategoryId.trim().length === 0) {
    throw Object.assign(
      new ApiError(
        'Category/subcategory is required to publish a procedure.',
        400,
      ),
      { errorCode: 'SUBCATEGORY_REQUIRED' },
    );
  }

  if (!procedure.stationIds || procedure.stationIds.length === 0) {
    throw Object.assign(
      new ApiError(
        'At least one station is required to publish a procedure.',
        400,
      ),
      { errorCode: 'STATIONS_REQUIRED' },
    );
  }

  const enBlocks = extractBlocks(procedure.blocksEn);
  if (enBlocks.length === 0) {
    throw Object.assign(
      new ApiError(
        'English procedure body must contain at least one component/block to publish.',
        400,
      ),
      { errorCode: 'BODY_EN_BLOCKS_REQUIRED' },
    );
  }

  const esBlocks = extractBlocks(procedure.blocksEs);
  if (esBlocks.length === 0) {
    throw Object.assign(
      new ApiError(
        'Spanish procedure body must contain at least one component/block to publish.',
        400,
      ),
      { errorCode: 'BODY_ES_BLOCKS_REQUIRED' },
    );
  }
}
