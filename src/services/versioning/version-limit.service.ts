import { and, asc, count, eq, inArray, ne, or } from 'drizzle-orm';

import { procedures, trainingCourses } from '../../db/index.ts';
import type { Tx } from '../../db/client.ts';

/**
 * Hard cap on how many versions one procedure / course family may keep.
 * The count includes the live row (the current version), so a family at
 * the cap holds MAX - 1 archived snapshots plus the live version.
 */
export const MAX_LINEAGE_VERSIONS = 10;

export interface PrunedVersion {
  id: string;
  version: number;
}

/**
 * FIFO prune for procedure versions.
 *
 * Deletes the oldest *archived* snapshots in a lineage until the family is
 * back under {@link MAX_LINEAGE_VERSIONS}. The live row is never a candidate,
 * and archived snapshots are the only eligible rows: a snapshot that was
 * restored (and is therefore published/draft again) is skipped, even when it
 * carries a low version number.
 *
 * Must be called inside the same transaction that creates the new version.
 * Returns the rows that were deleted, oldest first, so the caller can audit
 * them.
 */
export async function pruneProcedureVersions(
  tx: Tx,
  rootId: string,
  currentId: string,
): Promise<PrunedVersion[]> {
  const lineage = or(
    eq(procedures.id, rootId),
    eq(procedures.rootProcedureId, rootId),
  );

  const [total] = await tx
    .select({ count: count() })
    .from(procedures)
    .where(lineage);

  const excess = Number(total?.count ?? 0) - MAX_LINEAGE_VERSIONS;
  if (excess <= 0) return [];

  const victims = await tx
    .select({ id: procedures.id, version: procedures.version })
    .from(procedures)
    .where(
      and(
        lineage,
        ne(procedures.id, currentId),
        eq(procedures.status, 'archived'),
      ),
    )
    .orderBy(asc(procedures.version), asc(procedures.createdAt))
    .limit(excess);

  if (victims.length === 0) return [];

  await tx.delete(procedures).where(
    inArray(
      procedures.id,
      victims.map((v) => v.id),
    ),
  );

  return victims;
}

/**
 * FIFO prune for course versions. Same rules as
 * {@link pruneProcedureVersions}: oldest archived snapshots only, never the
 * live row. Deleting a snapshot course cascades to its cloned chapters,
 * assignments and assignment rules.
 */
export async function pruneCourseVersions(
  tx: Tx,
  rootId: string,
  currentId: string,
): Promise<PrunedVersion[]> {
  const lineage = or(
    eq(trainingCourses.id, rootId),
    eq(trainingCourses.rootCourseId, rootId),
  );

  const [total] = await tx
    .select({ count: count() })
    .from(trainingCourses)
    .where(lineage);

  const excess = Number(total?.count ?? 0) - MAX_LINEAGE_VERSIONS;
  if (excess <= 0) return [];

  const victims = await tx
    .select({ id: trainingCourses.id, version: trainingCourses.version })
    .from(trainingCourses)
    .where(
      and(
        lineage,
        ne(trainingCourses.id, currentId),
        eq(trainingCourses.status, 'archived'),
      ),
    )
    .orderBy(asc(trainingCourses.version), asc(trainingCourses.createdAt))
    .limit(excess);

  if (victims.length === 0) return [];

  await tx.delete(trainingCourses).where(
    inArray(
      trainingCourses.id,
      victims.map((v) => v.id),
    ),
  );

  return victims;
}
