import ApiError from '../../shared/utils/ApiError.ts';
import crypto from 'node:crypto';
import * as notificationsService from '../notifications/notifications.service.ts';
import { SQL, and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  procedures,
  categories,
  type ProcedureStatus,
} from '../../db/index.ts';

import { logger } from '../../config/logger.ts';

import {
  procedureBodySchema,
  type Block,
  type ProcedureBody,
} from '../../db/schema/procedures.schema.ts';
import { subcategories } from '../../db/schema/subcategories.schema.ts';

import { employees } from '../../db/schema/employees.schema.ts';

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

export interface PublicCategory {
  id: string;
  nameEn: string;
  nameEs: string;
  icon: string | null;
  categoryIcon: string | null;
}

export interface PublicProcedure {
  id: string;
  slug: string;
  titleEn: string;
  titleEs: string;
  purposeEn: string;
  purposeEs: string;
  subcategory: PublicSubcategory | null;
  category?: PublicCategory | null;
  stationIds: string[] | null;
  quizId: string | null;
  procedureImage: string | null;
  /** First image in the procedure body, derived server-side so list responses
   *  (which omit the heavy body payload) can still render cards with covers. */
  coverImage: string | null;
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

/** First image in a stored body: an image block wins, then the first photo on
 *  a recipe/method step. Mirrors the card cover priority on the frontend. */
function firstImageInBlocks(raw: unknown): string | null {
  const blocks = (raw as { blocks?: unknown } | null | undefined)?.blocks;
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { kind?: unknown }).kind === 'image'
    ) {
      const src = (block as { src?: unknown }).src;
      if (typeof src === 'string' && src.length > 0) return src;
    }
  }
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { kind?: unknown; steps?: unknown };
    if ((b.kind !== 'recipe' && b.kind !== 'method') || !Array.isArray(b.steps))
      continue;
    for (const step of b.steps) {
      if (!step || typeof step !== 'object') continue;
      const s = step as { imageSrc?: unknown; images?: unknown };
      if (typeof s.imageSrc === 'string' && s.imageSrc.length > 0)
        return s.imageSrc;
      if (Array.isArray(s.images)) {
        const img = s.images[0] as { src?: unknown } | undefined;
        if (img && typeof img.src === 'string' && img.src.length > 0)
          return img.src;
      }
    }
  }
  return null;
}

// Drizzle's leftJoin selects return one row per procedure with the joined
// subcategory (or null). publicProcedure takes that row shape directly.
export function publicProcedure(
  row: Readonly<typeof procedures.$inferSelect> & {
    subcategory: typeof subcategories.$inferSelect | null;
    category?: typeof categories.$inferSelect | null | undefined;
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
    ...(p.category
      ? {
          category: {
            id: p.category.id,
            nameEn: p.category.nameEn,
            nameEs: p.category.nameEs,
            icon: p.category.categoryIcon ?? null,
            categoryIcon: p.category.categoryIcon ?? null,
          },
        }
      : {}),
    stationIds: p.stationIds,
    quizId: p.quizId,
    procedureImage: p.procedureImage,
    coverImage:
      firstImageInBlocks(p.blocksEn) ?? firstImageInBlocks(p.blocksEs),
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

export {
  buildProcedureVisibilityPredicate,
  buildPromoAudiencePredicate,
  type ProcedureVisibilityParams,
} from './procedures.visibility.ts';

// URL-safe slug from a human title. Lowercase, ASCII, hyphens.
// Diacritics get stripped (so "Limpieza" -> "limpieza"); everything else
// non-alphanumeric becomes a hyphen; repeated/edge hyphens collapse.
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// Append `-2`, `-3`, … on collision. Stops at 999 — past that we tack a
// short uuid suffix so we never loop forever.
export async function generateUniqueSlug(base: string): Promise<string> {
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
 *  employee- or supervisor-role row. Shared by the generic `assignUsers` list
 *  and the promo employee list so both go through the same existence + role
 *  checks. */
export async function assertValidAssignedEmployees(
  ids: string[],
): Promise<void> {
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

  const invalidRoles = assigned.filter(
    (a) => a.role !== 'employee' && a.role !== 'supervisor',
  );
  if (invalidRoles.length > 0) {
    throw Object.assign(
      new ApiError(
        'Only employees and supervisors can be assigned to procedures',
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
 *  - explicitly assigned users (assignUsers) → always included.
 * Deduped.
 */
export async function resolveProcedureNotificationUserIds(
  assignUsers: string[] | null | undefined,
  stationIds: string[] | null | undefined,
): Promise<string[]> {
  const stationIdsArr = stationIds ?? [];
  const assignIdsArr = assignUsers ?? [];

  const assignedUserIds =
    assignIdsArr.length > 0
      ? (
          await db
            .select({ userId: employees.userId })
            .from(employees)
            .where(
              and(
                eq(employees.status, 'active'),
                inArray(employees.id, assignIdsArr),
              ),
            )
        )
          .map((r) => r.userId)
          .filter((id): id is string => Boolean(id))
      : [];

  // General procedure (no stations and not explicitly restricted to assignUsers):
  // visible kitchen-wide to every active employee.
  if (stationIdsArr.length === 0 && assignIdsArr.length === 0) {
    const rows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.status, 'active'));
    return rows.map((r) => r.userId).filter((id): id is string => Boolean(id));
  }

  const stationUserIds =
    stationIdsArr.length > 0
      ? (
          await db
            .select({ userId: employees.userId })
            .from(employees)
            .where(
              and(
                eq(employees.status, 'active'),
                sql`${employees.stationIds} && ARRAY[${sql.join(
                  stationIdsArr.map((sid) => sql`${sid}::uuid`),
                  sql`, `,
                )}]`,
              ),
            )
        )
          .map((r) => r.userId)
          .filter((id): id is string => Boolean(id))
      : [];

  return Array.from(new Set([...assignedUserIds, ...stationUserIds]));
}

/**
 * Resolve active auth `userId`s for a list of employee IDs (optionally
 * excluding the actor).
 */
export async function resolveAssignedEmployeeUserIds(
  assignUsers: string[] | null | undefined,
  excludeUserId?: string,
): Promise<string[]> {
  const assignIdsArr = assignUsers ?? [];
  if (assignIdsArr.length === 0) return [];
  const rows = await db
    .select({ userId: employees.userId })
    .from(employees)
    .where(
      and(eq(employees.status, 'active'), inArray(employees.id, assignIdsArr)),
    );
  return Array.from(
    new Set(
      rows
        .map((r) => r.userId)
        .filter((id): id is string => Boolean(id) && id !== excludeUserId),
    ),
  );
}

/**
 * Notify recipients when a procedure is published or updated:
 * - Explicitly assigned users get `"Procedure assigned to you: ..."` on
 *   publish / first assignment (instead of `"New procedure published: ..."`).
 * - Other affected users (station/general audience & oversight) get the
 *   standard `"New procedure published"` / `"Procedure updated"` message.
 */
export async function sendProcedurePublishedNotifications(params: {
  procedureId: string;
  titleEn: string;
  slug: string;
  revision?: number | undefined;
  assignUsers: string[] | null | undefined;
  stationIds: string[] | null | undefined;
  actorUserId?: string | undefined;
  isUpdate?: boolean | undefined;
  newlyAssignedEmployeeIds?: string[] | undefined;
}): Promise<void> {
  const type: 'procedure_published' | 'procedure_updated' = params.isUpdate
    ? 'procedure_updated'
    : 'procedure_published';

  const allRecipientUserIds = await resolveProcedureNotificationRecipients({
    assignUsers: params.assignUsers,
    stationIds: params.stationIds,
    actorUserId: params.actorUserId,
    procedureId: params.procedureId,
  });

  const assignedTargetIds = params.isUpdate
    ? (params.newlyAssignedEmployeeIds ?? [])
    : (params.assignUsers ?? []);
  const assignedUserIds = await resolveAssignedEmployeeUserIds(
    assignedTargetIds,
    params.actorUserId,
  );
  const assignedSet = new Set(assignedUserIds);
  const otherUserIds = allRecipientUserIds.filter(
    (uid) => !assignedSet.has(uid),
  );

  const metadata = {
    procedureId: params.procedureId,
    procedureTitle: params.titleEn,
    slug: params.slug,
    ...(params.revision !== undefined && { revision: params.revision }),
  };

  if (assignedUserIds.length > 0) {
    await notificationsService.notifyMany(
      assignedUserIds,
      'procedure_published',
      {
        title: `Procedure assigned to you: ${params.titleEn}`,
        message: `"${params.titleEn}" has been assigned to you. Please review it.`,
        actionUrl: `/procedures/${params.slug}`,
        metadata: { ...metadata, assigned: true },
      },
    );
  }

  if (otherUserIds.length > 0) {
    await notificationsService.notifyMany(otherUserIds, type, {
      title: params.isUpdate
        ? `Procedure updated: ${params.titleEn}`
        : `New procedure published: ${params.titleEn}`,
      message: params.isUpdate
        ? `"${params.titleEn}" has been updated. Please review the changes.`
        : `"${params.titleEn}" has been published. Please review it.`,
      actionUrl: `/procedures/${params.slug}`,
      metadata,
    });
  }
}

/**
 * Everyone who should hear about a procedure publish/update:
 *  - employees who can actually see the procedure (station / assignment rules);
 *  - all super admins (audit copy);
 *  - supervisors/managers who have access to this procedure (oversight copy).
 * Deduped, and the acting user is never notified about their own action.
 */
export async function resolveProcedureNotificationRecipients(params: {
  assignUsers: string[] | null | undefined;
  stationIds: string[] | null | undefined;
  actorUserId?: string | null | undefined;
  includeAudience?: boolean;
  procedureId?: string;
}): Promise<string[]> {
  const {
    assignUsers,
    stationIds,
    actorUserId,
    includeAudience = true,
  } = params;

  const [audienceUserIds, adminUserIds, oversightUserIds] = await Promise.all([
    includeAudience
      ? resolveProcedureNotificationUserIds(assignUsers, stationIds)
      : Promise.resolve([] as string[]),
    notificationsService.getSuperAdminUserIds(actorUserId ?? undefined),
    // Oversight: only supervisors/managers who have access to this procedure
    // (same visibility rules as audience: station match, explicit assign, or completed courses)
    resolveSupervisorOversightUserIds(
      assignUsers,
      stationIds,
      actorUserId,
      params.procedureId,
    ),
  ]);

  return Array.from(
    new Set([...audienceUserIds, ...adminUserIds, ...oversightUserIds]),
  ).filter((id) => id !== actorUserId);
}

/**
 * Get supervisor/manager user IDs who have oversight access to a procedure.
 * They get notified if they have access via:
 *  - Explicit assignment (assignUsers)
 *  - Station match (stationIds)
 *  - Completed courses linking to this procedure
 *  - Being a super_admin (already handled separately via adminUserIds)
 */
async function resolveSupervisorOversightUserIds(
  assignUsers: string[] | null | undefined,
  stationIds: string[] | null | undefined,
  actorUserId?: string | null | undefined,
  procedureId?: string,
): Promise<string[]> {
  const assigneeIds = assignUsers ?? [];
  const stationIdsArr = stationIds ?? [];

  // Supervisors/managers who are explicitly assigned
  const assignedSupervisorConditions: SQL[] = [
    inArray(employees.role, ['supervisor', 'manager']),
    eq(employees.status, 'active'),
  ];
  if (assigneeIds.length > 0) {
    assignedSupervisorConditions.push(inArray(employees.id, assigneeIds));
  }

  // Supervisors/managers with station match
  const stationSupervisorConditions: SQL[] = [
    inArray(employees.role, ['supervisor', 'manager']),
    eq(employees.status, 'active'),
  ];
  if (stationIdsArr.length > 0) {
    stationSupervisorConditions.push(
      sql`${employees.stationIds} && ARRAY[${sql.join(
        stationIdsArr.map((sid) => sql`${sid}::uuid`),
        sql`, `,
      )}]`,
    );
  }

  // This is getting complex. Let's use the same logic as resolveProcedureNotificationUserIds
  // but filter for supervisor/manager roles
  const supervisorIds = new Set<string>();

  // 1. Explicitly assigned supervisors/managers: disabled while assignment is
  //    blocked, so assignUsers no longer grants oversight access.

  // 2. Station-matched supervisors/managers
  if (stationIdsArr.length > 0) {
    const stationSupRows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          inArray(employees.role, ['supervisor', 'manager']),
          eq(employees.status, 'active'),
          sql`${employees.stationIds} && ARRAY[${sql.join(
            stationIdsArr.map((sid) => sql`${sid}::uuid`),
            sql`, `,
          )}]`,
        ),
      );
    stationSupRows.forEach((r) => r.userId && supervisorIds.add(r.userId));
  }

  // 3. Completed course supervisors/managers
  // Find supervisors/managers who have completed a course that links to this procedure
  // (direct procedureId match, rootProcedureId match, or linked_procedures block)
  if (procedureId) {
    const courseMatchRows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          inArray(employees.role, ['supervisor', 'manager']),
          eq(employees.status, 'active'),
          sql`EXISTS (
            SELECT 1 FROM training_chapters tc
            JOIN training_course_assignments tca ON tca.course_id = tc.course_id
            WHERE tca.employee_id = ${employees.id}::uuid
              AND tca.course_completed_at IS NOT NULL
              AND (
                tc.procedure_id = ${procedureId}::uuid
                OR tc.procedure_id = (
                  SELECT root_procedure_id FROM procedures WHERE id = ${procedureId}::uuid
                )
                OR EXISTS (
                  SELECT 1 FROM jsonb_array_elements(tc.blocks) AS blk
                  WHERE blk->>'kind' = 'linked_procedures'
                    AND blk->'procedureIds' @> jsonb_build_array(${procedureId}::text)
                )
              )
          )`,
        ),
      );
    courseMatchRows.forEach((r) => r.userId && supervisorIds.add(r.userId));
  }

  // Remove actor
  if (actorUserId) supervisorIds.delete(actorUserId);

  return Array.from(supervisorIds);
}

/**
 * Announce an active promo dish to its target audience.
 *
 * Fires only when a procedure transitions into an active promo, so re-saving
 * the promo config does not spam employees. Promos scheduled for a future
 * start are picked up by the promo-start cron once their window opens.
 */
export function announcePromoIfActivated(params: {
  procedureId: string;
  titleEn: string;
  slug: string;
  status: ProcedureStatus | null | undefined;
  isPromo: boolean | null | undefined;
  promoStartsAt: Date | null | undefined;
  promoExpiresAt: Date | null | undefined;
  promoAudience: 'station' | 'everyone' | null | undefined;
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
      stationIds: params.stationIds,
    })
    .catch((err) => {
      logger.error(
        { err, procedureId: params.procedureId },
        'Failed to send promo announcement',
      );
    });
}

export function assertRecipeIngredientsAlign(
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

export function extractBlocks(raw: unknown): unknown[] {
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

export async function assertCanPublish(procedure: {
  titleEn?: string | null | undefined;
  titleEs?: string | null | undefined;
  purposeEn?: string | null | undefined;
  purposeEs?: string | null | undefined;
  subcategoryId?: string | null | undefined;
  stationIds?: string[] | null | undefined;
  assignUsers?: string[] | null | undefined;
  isGeneral?: boolean | undefined;
  blocksEn?: unknown;
  blocksEs?: unknown;
}): Promise<void> {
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

  // Scope is controlled per procedure: general procedures need no station;
  // non-general procedures require at least one station OR assigned user.
  const hasStations = Boolean(
    procedure.stationIds && procedure.stationIds.length > 0,
  );
  const hasAssignedUsers = Boolean(
    procedure.assignUsers && procedure.assignUsers.length > 0,
  );
  if (!procedure.isGeneral && !hasStations && !hasAssignedUsers) {
    throw Object.assign(
      new ApiError(
        'At least one station or assigned user is required to publish a procedure.',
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
