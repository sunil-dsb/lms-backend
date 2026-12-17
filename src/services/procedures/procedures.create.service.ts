import ApiError from '../../shared/utils/ApiError.ts';
import crypto from 'node:crypto';
import * as notificationsService from '../v1/notifications.service.ts';
import { eq, inArray } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import { procedures } from '../../db/index.ts';

import { logger } from '../../config/logger.ts';
import { recordAudit, type AuditActor } from '../audit/audit.service.ts';
import {
  procedureBodySchema,
  type CreateProcedureInput,
} from '../../db/procedure.schema.ts';
import { subcategories } from '../../db/subcategories.schema.ts';
import { categories } from '../../db/categories.schema.ts';
import { stations } from '../../db/stations.schema.ts';

import { slugify } from './procedures.shared.ts';
import type { PublicProcedure } from './procedures.shared.ts';

import {
  assertCanPublish,
  assertRecipeIngredientsAlign,
  announcePromoIfActivated,
  assertValidAssignedEmployees,
  generateUniqueSlug,
  publicProcedure,
  resolveAssignedUsers,
  resolveProcedureNotificationRecipients,
} from './procedures.shared.ts';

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

  // Scope is a per-procedure decision: general procedures have no stations;
  // station-specific procedures keep their selected stations.
  const requestedStationIds = input.stationIds ?? [];
  // Stations always win over a stale/legacy `showInListing` flag: a row with
  // stations is station-specific. Only a row with no stations can be general;
  // `showInListing: false` with no stations represents a station-specific
  // draft that still needs a station before publish.
  const isGeneral =
    requestedStationIds.length === 0 && input.showInListing !== false;
  if (isGeneral) {
    input.stationIds = [];
  }

  if (input.status === 'published') {
    await assertCanPublish({
      titleEn: input.titleEn,
      titleEs: input.titleEs,
      purposeEn: input.purposeEn,
      purposeEs: input.purposeEs,
      subcategoryId: input.subcategoryId,
      stationIds: input.stationIds,
      isGeneral,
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
  // we surface a clean 400 / 404 here. Category type no longer controls
  // station scope; the procedure itself owns that decision.
  if (input.subcategoryId != null) {
    const [subcat] = await db
      .select({
        id: subcategories.id,
        categoryStatus: categories.status,
      })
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
    showInListing: isGeneral,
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
    stationIds: row.proc.stationIds,
    wasPromo: false,
  });

  return pub;
}

/** Update an existing procedure by ID. Follows the same validation as create. */
