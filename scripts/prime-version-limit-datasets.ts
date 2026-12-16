/**
 * Primes ONE procedure and ONE course to the 10-version cap by inserting
 * archived snapshots directly (no notifications/emails are sent).
 *
 *   - "Grill Station Setup"        -> 9 archived snapshots + live v10
 *   - "Food Safety Essentials"     -> 9 archived snapshots (chapters cloned) + live v10
 *
 * The next "Create New Version" publish from the UI is the 11th and should
 * show the warning naming v1, then delete v1.
 *
 * Idempotent: families that are not at v1 are left alone.
 *
 * Run: pnpm db:prime-versions
 */
import { randomUUID } from 'node:crypto';
import { asc, count, eq, or } from 'drizzle-orm';

import { closeDb, db } from '../src/db/client.ts';
import {
  procedures,
  trainingChapters,
  trainingCourses,
} from '../src/db/index.ts';
import { MAX_LINEAGE_VERSIONS } from '../src/services/versioning/version-limit.service.ts';

const TARGET_PROCEDURE = 'Grill Station Setup';
const TARGET_COURSE = 'Food Safety Essentials';

async function primeProcedure() {
  const [live] = await db
    .select()
    .from(procedures)
    .where(eq(procedures.titleEn, TARGET_PROCEDURE))
    .limit(1);
  if (!live) {
    console.log(`SKIP procedure "${TARGET_PROCEDURE}" — not found`);
    return;
  }

  const lineage = or(
    eq(procedures.id, live.id),
    eq(procedures.rootProcedureId, live.id),
  );
  const [total] = await db
    .select({ n: count() })
    .from(procedures)
    .where(lineage);
  if (Number(total?.n ?? 0) !== 1) {
    console.log(
      `SKIP procedure "${TARGET_PROCEDURE}" — family already has ${total?.n} rows`,
    );
    return;
  }

  await db.transaction(async (tx) => {
    for (let version = 1; version < MAX_LINEAGE_VERSIONS; version += 1) {
      await tx.insert(procedures).values({
        id: randomUUID(),
        slug: `${live.slug}-v${version}-${randomUUID().slice(0, 6)}`,
        titleEn: live.titleEn,
        titleEs: live.titleEs,
        purposeEn: live.purposeEn,
        purposeEs: live.purposeEs,
        subcategoryId: live.subcategoryId,
        stationIds: live.stationIds,
        quizId: live.quizId,
        procedureImage: live.procedureImage,
        assignUsers: live.assignUsers,
        status: 'archived',
        version,
        rootProcedureId: live.id,
        showInListing: false,
        changeSummaryEn: live.changeSummaryEn,
        changeSummaryEs: live.changeSummaryEs,
        blocksEn: live.blocksEn,
        blocksEs: live.blocksEs,
        isPromo: false,
        promoExpiresAt: null,
        promoStartsAt: null,
        promoAudience: live.promoAudience ?? 'station',
        createdBy: live.createdBy,
        createdAt: live.createdAt,
        updatedAt: new Date(),
      });
    }
    await tx
      .update(procedures)
      .set({ version: MAX_LINEAGE_VERSIONS, rootProcedureId: live.id })
      .where(eq(procedures.id, live.id));
  });

  console.log(
    `PRIMED procedure "${TARGET_PROCEDURE}" — 10 rows (v1..v9 archived + live v10)`,
  );
}

async function primeCourse() {
  const [live] = await db
    .select()
    .from(trainingCourses)
    .where(eq(trainingCourses.titleEn, TARGET_COURSE))
    .limit(1);
  if (!live) {
    console.log(`SKIP course "${TARGET_COURSE}" — not found`);
    return;
  }

  const lineage = or(
    eq(trainingCourses.id, live.id),
    eq(trainingCourses.rootCourseId, live.id),
  );
  const [total] = await db
    .select({ n: count() })
    .from(trainingCourses)
    .where(lineage);
  if (Number(total?.n ?? 0) !== 1) {
    console.log(
      `SKIP course "${TARGET_COURSE}" — family already has ${total?.n} rows`,
    );
    return;
  }

  const chapters = await db
    .select()
    .from(trainingChapters)
    .where(eq(trainingChapters.courseId, live.id))
    .orderBy(asc(trainingChapters.number));

  await db.transaction(async (tx) => {
    for (let version = 1; version < MAX_LINEAGE_VERSIONS; version += 1) {
      const snapshotId = randomUUID();
      await tx.insert(trainingCourses).values({
        id: snapshotId,
        titleEn: live.titleEn,
        titleEs: live.titleEs,
        purposeEn: live.purposeEn,
        purposeEs: live.purposeEs,
        status: 'archived',
        version,
        rootCourseId: live.id,
        changeSummaryEn: live.changeSummaryEn,
        changeSummaryEs: live.changeSummaryEs,
        assignUsers: live.assignUsers,
        stationIds: live.stationIds,
        locationIds: live.locationIds,
        jobIds: live.jobIds,
        createdBy: live.createdBy,
        createdAt: live.createdAt,
        updatedAt: new Date(),
      });

      if (chapters.length > 0) {
        await tx.insert(trainingChapters).values(
          chapters.map((ch) => ({
            id: randomUUID(),
            courseId: snapshotId,
            number: ch.number,
            titleEn: ch.titleEn,
            titleEs: ch.titleEs,
            subtitleEn: ch.subtitleEn,
            subtitleEs: ch.subtitleEs,
            blocks: ch.blocks,
            previousBlocks: ch.previousBlocks,
            procedureId: ch.procedureId,
            quizId: ch.quizId,
            minCorrectAnswers: ch.minCorrectAnswers,
          })),
        );
      }
    }
    await tx
      .update(trainingCourses)
      .set({ version: MAX_LINEAGE_VERSIONS, rootCourseId: live.id })
      .where(eq(trainingCourses.id, live.id));
  });

  console.log(
    `PRIMED course "${TARGET_COURSE}" — 10 rows (v1..v9 archived with cloned chapters + live v10)`,
  );
}

async function main() {
  await primeProcedure();
  await primeCourse();
  console.log('');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
