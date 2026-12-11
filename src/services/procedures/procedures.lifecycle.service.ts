import ApiError from '../../shared/utils/ApiError.ts';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import { procedures, quiz, type ProcedureStatus } from '../../db/index.ts';

import { logger } from '../../config/logger.ts';
import {
  recordAudit,
  isSameValue,
  type AuditActor,
} from '../audit/audit.service.ts';

import { subcategories } from '../../db/subcategories.schema.ts';

import { stations } from '../../db/stations.schema.ts';

import type { PublicProcedure } from './procedures.shared.ts';

import { publicProcedure } from './procedures.shared.ts';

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
 *  - `status`         Ã¢â‚¬â€œ 'draft' | 'published'
 *  - `stationIds`     Ã¢â‚¬â€œ one or more station UUIDs (OR semantics)
 *  - `subcategoryIds` Ã¢â‚¬â€œ one or more subcategory UUIDs (OR semantics)
 *  - `categoryIds`    Ã¢â‚¬â€œ one or more category UUIDs (OR semantics)
 *  - `categoryType`   Ã¢â‚¬â€œ category_type exact match, case-insensitive
 *    (e.g. 'general' or station-based types). AND-combined with the rest.
 *
 *  Returns the full public shape so the editor can re-open a draft without a
 *  second fetch. */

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

/** Unarchive a procedure Ã¢â‚¬â€ restores it to its `previousStatus` (draft or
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

export async function deleteProcedure(
  id: string,
  actor: AuditActor,
): Promise<void> {
  // Capture the title first Ã¢â‚¬â€ after the DELETE the label is gone.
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
