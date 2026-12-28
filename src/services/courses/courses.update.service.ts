import ApiError from '../../shared/utils/ApiError.ts';
import {
  and,
  asc,
  eq,
  count,
  isNull,
  isNotNull,
  inArray,
  or,
  sql,
} from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
  trainingCourseRevisionHistory,
  trainingChapters,
  quiz,
  employeeSuperiors,
  type AuditChanges,
  type UpdateCourseInput,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import {
  recordAudit,
  diffChanges,
  type AuditActor,
} from '../audit/audit.service.ts';
import type { BeforeChapter, CourseWithChapters } from './courses.shared.ts';
import {
  assertChaptersHaveQuizQuestions,
  diffChapterSet,
  hasChapterContentChanged,
  loadChapterQuizQuestions,
} from './courses.shared.ts';
import { moveLearnersOffRemovedChapters } from './chapter-progress.ts';
import { syncCourseStationAssignments } from './courses.create.service.ts';
import { pruneCourseVersions } from '../versioning/version-limit.service.ts';

export async function updateCourse(
  id: string,
  input: UpdateCourseInput,
  actor: AuditActor,
): Promise<CourseWithChapters> {
  if (input.chapters && input.chapters.length > 0) {
    await assertChaptersHaveQuizQuestions(input.chapters);
  }
  const transactionResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(trainingCourses)
      .where(eq(trainingCourses.id, id))
      .limit(1)
      .for('update');

    if (!existing) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    const updateTimestamp = new Date();
    const updateValues: Partial<typeof trainingCourses.$inferInsert> = {
      updatedAt: updateTimestamp,
    };

    if (input.titleEn !== undefined) updateValues.titleEn = input.titleEn;
    if (input.titleEs !== undefined) updateValues.titleEs = input.titleEs;
    if (input.purposeEn !== undefined) updateValues.purposeEn = input.purposeEn;
    if (input.purposeEs !== undefined) updateValues.purposeEs = input.purposeEs;
    if (input.coverImage !== undefined)
      updateValues.coverImage = input.coverImage;
    if (input.stationIds !== undefined)
      updateValues.stationIds = input.stationIds;
    const rootCourseId = existing.rootCourseId ?? existing.id;
    if (input.createNewVersion === true) {
      updateValues.version = (existing.version ?? 1) + 1;
      updateValues.rootCourseId = rootCourseId;

      // Archive previous version state in a new trainingCourses entry
      const archiveCourseId = crypto.randomUUID();
      await tx.insert(trainingCourses).values({
        id: archiveCourseId,
        titleEn: existing.titleEn,
        titleEs: existing.titleEs,
        purposeEn: existing.purposeEn,
        purposeEs: existing.purposeEs,
        coverImage: existing.coverImage,
        status: 'archived',
        version: existing.version ?? 1,
        rootCourseId: rootCourseId,
        changeSummaryEn: existing.changeSummaryEn,
        changeSummaryEs: existing.changeSummaryEs,
        stationIds: existing.stationIds,
        locationIds: existing.locationIds,
        jobIds: existing.jobIds,
        createdBy: existing.createdBy,
        createdAt: existing.createdAt,
        updatedAt: new Date(),
      });

      // Clone existing chapters to the archived course
      const existingChapters = await tx
        .select()
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, id));

      if (existingChapters.length > 0) {
        await tx.insert(trainingChapters).values(
          existingChapters.map((ch) => ({
            id: crypto.randomUUID(),
            courseId: archiveCourseId,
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
    if (input.changeSummaryEn !== undefined) {
      updateValues.changeSummaryEn = input.changeSummaryEn;
    }
    if (input.changeSummaryEs !== undefined) {
      updateValues.changeSummaryEs = input.changeSummaryEs;
    }

    const [updatedCourse] = await tx
      .update(trainingCourses)
      .set(updateValues)
      .where(eq(trainingCourses.id, id))
      .returning();

    if (!updatedCourse) {
      throw new ApiError('Failed to update training course', 500);
    }

    // If chapters are supplied, sync them in place. Existing rows are updated,
    // never recreated: learners' current_chapter_id points at them.
    // Snapshot the old set first: it is the only "before" state the audit diff
    // can compare against (block edits live here).
    let chapterChanges: AuditChanges = {};
    let beforeChapters: BeforeChapter[] = [];
    if (input.chapters !== undefined) {
      beforeChapters = await tx
        .select({
          id: trainingChapters.id,
          number: trainingChapters.number,
          titleEn: trainingChapters.titleEn,
          titleEs: trainingChapters.titleEs,
          subtitleEn: trainingChapters.subtitleEn,
          subtitleEs: trainingChapters.subtitleEs,
          blocks: trainingChapters.blocks,
          previousBlocks: trainingChapters.previousBlocks,
          contentRevision: trainingChapters.contentRevision,
          procedureId: trainingChapters.procedureId,
          quizId: trainingChapters.quizId,
          minCorrectAnswers: trainingChapters.minCorrectAnswers,
          updatedAt: trainingChapters.updatedAt,
        })
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, id));

      const sentIds = new Set(input.chapters.map((ch) => ch.id));
      const chapterValues = input.chapters.map((ch, idx) => {
        const chapterNumber = ch.number || idx + 1;
        const sameNumber = beforeChapters.find(
          (item) => item.number === chapterNumber,
        );
        const previous =
          (ch.id
            ? beforeChapters.find((item) => item.id === ch.id)
            : undefined) ?? sameNumber;
        // A chapter sent without an id is the existing one with its number,
        // unless that one was sent separately.
        const chapterId =
          ch.id ??
          (sameNumber && !sentIds.has(sameNumber.id)
            ? sameNumber.id
            : crypto.randomUUID());
        const nextContent = {
          number: chapterNumber,
          titleEn: ch.titleEn,
          titleEs: ch.titleEs,
          subtitleEn: ch.subtitleEn || '',
          subtitleEs: ch.subtitleEs || '',
          blocks: ch.blocks || [],
          procedureId: ch.procedureId || null,
          quizId: ch.quizId || null,
          minCorrectAnswers: ch.minCorrectAnswers ?? null,
        };
        const unchanged =
          previous &&
          Object.keys(nextContent).every(
            (key) =>
              JSON.stringify(nextContent[key as keyof typeof nextContent]) ===
              JSON.stringify(previous[key as keyof typeof previous]),
          );
        return {
          id: chapterId,
          courseId: id,
          ...nextContent,
          contentRevision: unchanged
            ? (previous?.contentRevision ?? 1)
            : (existing.contentRevision ?? 1) + 1,
          previousBlocks:
            previous &&
            JSON.stringify(nextContent.blocks) !==
              JSON.stringify(previous.blocks)
              ? previous.blocks
              : (previous?.previousBlocks ?? null),
          updatedAt: unchanged ? previous.updatedAt : updateTimestamp,
        };
      });

      // Move current numbers out of the way: (course, number) is unique.
      await tx
        .update(trainingChapters)
        .set({ number: sql`-${trainingChapters.number}` })
        .where(eq(trainingChapters.courseId, id));

      const existingIds = new Set(beforeChapters.map((ch) => ch.id));
      const notYetSaved = new Set(existingIds);
      for (const values of chapterValues) {
        // An id sent twice falls through to the insert and is rejected there.
        if (notYetSaved.delete(values.id)) {
          await tx
            .update(trainingChapters)
            .set(values)
            .where(eq(trainingChapters.id, values.id));
        } else {
          await tx.insert(trainingChapters).values(values);
        }
      }

      await moveLearnersOffRemovedChapters(tx, beforeChapters, chapterValues);
      const keptIds = new Set(chapterValues.map((ch) => ch.id));
      const removedIds = [...existingIds].filter((key) => !keptIds.has(key));
      if (removedIds.length > 0) {
        await tx
          .delete(trainingChapters)
          .where(inArray(trainingChapters.id, removedIds));
      }

      if (chapterValues.length > 0) {
        const [firstCh] = await tx
          .select({ id: trainingChapters.id })
          .from(trainingChapters)
          .where(eq(trainingChapters.courseId, id))
          .orderBy(asc(trainingChapters.number))
          .limit(1);

        if (firstCh) {
          await tx
            .update(trainingCourseAssignments)
            .set({ currentChapterId: firstCh.id })
            .where(
              and(
                eq(trainingCourseAssignments.courseId, id),
                isNull(trainingCourseAssignments.courseCompletedAt),
                isNull(trainingCourseAssignments.currentChapterId),
              ),
            );
        }
      }

      chapterChanges = diffChapterSet(
        beforeChapters,
        input.chapters,
        await loadChapterQuizQuestions(tx, beforeChapters, input.chapters),
      );
    }

    const currentChapterRows = await tx
      .select({
        chapter: trainingChapters,
        chapterQuiz: quiz,
      })
      .from(trainingChapters)
      .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
      .where(eq(trainingChapters.courseId, id))
      .orderBy(asc(trainingChapters.number));

    const currentChapters = currentChapterRows.map((r) => ({
      ...r.chapter,
      quiz: r.chapterQuiz
        ? {
            id: r.chapterQuiz.id,
            attached: true,
            questions: r.chapterQuiz.questions,
            minCorrectAnswers: r.chapter.minCorrectAnswers ?? null,
          }
        : null,
    }));

    const effectiveStationIds =
      input.stationIds !== undefined ? input.stationIds : existing.stationIds;
    if (effectiveStationIds && effectiveStationIds.length > 0) {
      await syncCourseStationAssignments(tx, id, effectiveStationIds);
    }

    logger.info(
      `Course "${updatedCourse.titleEn}" (${id}) updated by ${actor.userId || 'system'}`,
    );

    const courseChanges =
      diffChanges(
        existing as unknown as Record<string, unknown>,
        updatedCourse as unknown as Record<string, unknown>,
        [
          'titleEn',
          'titleEs',
          'purposeEn',
          'purposeEs',
          'coverImage',
          'changeSummaryEn',
          'changeSummaryEs',
          'status',
          'stationIds',
        ],
      ) ?? {};
    const changes: AuditChanges = { ...courseChanges, ...chapterChanges };
    const chapterContentChanged =
      input.chapters !== undefined &&
      hasChapterContentChanged(beforeChapters, input.chapters);
    const courseContentChanged =
      chapterContentChanged ||
      ['titleEn', 'titleEs', 'purposeEn', 'purposeEs'].some((field) =>
        Object.hasOwn(courseChanges, field),
      );
    const contentRevision =
      (existing.contentRevision ?? 1) + (courseContentChanged ? 1 : 0);
    const [assignmentCount] = await tx
      .select({ count: count() })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, id));
    const hasAssignedEmployees = (assignmentCount?.count ?? 0) > 0;
    if (courseContentChanged) {
      await tx
        .update(trainingCourses)
        .set({ contentRevision })
        .where(eq(trainingCourses.id, id));
    }
    if (chapterContentChanged && hasAssignedEmployees) {
      await tx.insert(trainingCourseRevisionHistory).values({
        courseId: id,
        revision: contentRevision,
        previousChapters: beforeChapters.map((chapter) => ({
          id: chapter.id,
          number: chapter.number,
          titleEn: chapter.titleEn,
          titleEs: chapter.titleEs,
          subtitleEn: chapter.subtitleEn,
          subtitleEs: chapter.subtitleEs,
          blocks: chapter.blocks,
          procedureId: chapter.procedureId,
          quizId: chapter.quizId,
          minCorrectAnswers: chapter.minCorrectAnswers,
        })),
      });
    }

    const hasChangeSummary = Boolean(
      input.changeSummaryEn?.trim() || input.changeSummaryEs?.trim(),
    );
    if (
      (input.createNewVersion === true ||
        (courseContentChanged && hasAssignedEmployees)) &&
      !hasChangeSummary
    ) {
      throw new ApiError(
        'Add a short change summary before publishing course updates',
        400,
        true,
        '',
        { code: 'COURSE_CHANGE_SUMMARY_REQUIRED' },
      );
    }

    // Keep completed courses complete and record when their content changed.
    // The employee sees the change note without losing chapter progress.
    if (input.createNewVersion === true || courseContentChanged) {
      await tx
        .update(trainingCourseAssignments)
        .set({
          needsRetake: false,
          reassignedAt: updateTimestamp,
        })
        .where(
          and(
            eq(trainingCourseAssignments.courseId, id),
            isNotNull(trainingCourseAssignments.courseCompletedAt),
          ),
        );
    }

    // No-op saves (nothing moved in the diff) leave no trace: an "update"
    // row with no field-level changes is noise in the log.
    if (Object.keys(changes).length > 0) {
      await recordAudit({
        actor,
        executor: tx,
        itemType: 'course',
        itemId: id,
        itemName: updatedCourse.titleEn,
        action: 'update',
        changes,
      });
    }

    if (input.createNewVersion === true) {
      // Hard cap: keep the newest MAX_LINEAGE_VERSIONS. Deleting a snapshot
      // course cascades to its cloned chapters, assignments and rules — the
      // live course (same id forever) is never a candidate.
      const pruned = await pruneCourseVersions(tx, rootCourseId, id);
      for (const victim of pruned) {
        await recordAudit({
          actor,
          executor: tx,
          itemType: 'course',
          itemId: victim.id,
          itemName: `${updatedCourse.titleEn} (v${victim.version})`,
          action: 'delete',
          changes: { version: { from: victim.version, to: null } },
        });
      }
    }

    return {
      course: {
        ...updatedCourse,
        contentRevision,
        chapters: currentChapters,
      },
      notifyContentUpdate: courseContentChanged,
    };
  });

  const savedCourse = transactionResult.course;

  // Notify current assignees when course content or chapters actually changed.
  // Due-date changes are handled separately in updateAssignmentDueDates().
  // Courses have no draft state (always 'published' or 'archived'), so any
  // content edit to a live course is visible to learners immediately.
  if (transactionResult.notifyContentUpdate) {
    // Get assignees
    const assigneeRows = await db
      .select({ userId: employees.userId })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .where(eq(trainingCourseAssignments.courseId, id));

    // Get supervisors/managers who have this course assigned to them or their team
    const supervisorRows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          inArray(employees.role, ['supervisor', 'manager']),
          eq(employees.status, 'active'),
          or(
            // Supervisor/manager directly assigned to this course
            inArray(
              employees.id,
              db
                .select({ employeeId: trainingCourseAssignments.employeeId })
                .from(trainingCourseAssignments)
                .where(eq(trainingCourseAssignments.courseId, id)),
            ),
            // Supervisor has direct reports assigned to this course
            inArray(
              employees.id,
              db
                .select({ supervisorId: employeeSuperiors.superiorId })
                .from(employeeSuperiors)
                .innerJoin(
                  trainingCourseAssignments,
                  eq(
                    employeeSuperiors.employeeId,
                    trainingCourseAssignments.employeeId,
                  ),
                )
                .where(eq(trainingCourseAssignments.courseId, id)),
            ),
          ),
        ),
      );

    const adminUserIds = await notificationsService.getSuperAdminUserIds();

    const userIds = Array.from(
      new Set([
        ...assigneeRows
          .map((r) => r.userId)
          .filter((uid): uid is string => Boolean(uid)),
        ...supervisorRows
          .map((r) => r.userId)
          .filter((uid): uid is string => Boolean(uid)),
        ...adminUserIds,
      ]),
    );
    if (userIds.length > 0) {
      await notificationsService.notifyMany(
        userIds,
        'course_updated',
        {
          title: `Course updated: ${savedCourse.titleEn}`,
          message: `"${savedCourse.titleEn}" has been updated. Please review the changes.`,
          actionUrl: `/courses/${id}`,
          metadata: {
            courseId: id,
            courseTitle: savedCourse.titleEn,
            changeType: 'content',
            contentRevision: savedCourse.contentRevision,
          },
        },
        {
          idempotencyKey: `course_content_update:${id}:${savedCourse.contentRevision}`,
        },
      );
    }
  }

  return savedCourse;
}

/** Every saved course chapter must resolve to a quiz containing at least one question. */

/**
 * Sets course status to 'archived'.
 */
