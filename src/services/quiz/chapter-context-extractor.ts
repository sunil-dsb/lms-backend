import type { ChapterContextInput } from './quiz-ai.types.ts';
import { logger } from '../../config/logger.ts';
import { db } from '../../db/client.ts';
import { procedures } from '../../db/schema/procedures.schema.ts';
import { inArray } from 'drizzle-orm';
import {
  extractBilingualStr,
  extractPdfText,
  extractProcedureContext,
  extractTextFromTipTapNode,
} from './context-extractor.ts';

/**
 * Extracts comprehensive context from a course chapter, including rich text,
 * media captions, attachments (with PDF text parsing), and structured blocks.
 */
export async function extractChapterContext(
  chapter: ChapterContextInput,
): Promise<{
  contextText: string;
  methodStepsCount: number;
  hasAttachmentText: boolean;
}> {
  const lines: string[] = [];
  let methodStepsCount = 0;

  if (chapter.courseName) {
    lines.push(`COURSE: ${chapter.courseName.trim()}`);
  }

  const chNum = chapter.chapterNumber
    ? `Chapter ${chapter.chapterNumber}: `
    : '';
  const titleEn = chapter.titleEn?.trim();
  const titleEs = chapter.titleEs?.trim();
  if (titleEn || titleEs) {
    lines.push(
      `CHAPTER TITLE: ${chNum}${titleEn || titleEs} (${titleEs || titleEn})`,
    );
  }

  const purposeEn = chapter.purposeEn?.trim();
  const purposeEs = chapter.purposeEs?.trim();
  if (purposeEn || purposeEs) {
    lines.push(`CHAPTER PURPOSE / OVERVIEW: ${purposeEn || purposeEs}`);
  }

  const blocks = chapter.blocks || [];
  const methodStepsList: string[] = [];
  const warningsList: string[] = [];
  const checklistList: string[] = [];
  const textNotes: string[] = [];
  const attachmentTexts: string[] = [];
  let attachedProcHasAttachments = false;

  // 1. Collect all linked procedure IDs from chapter fields and blocks
  const procedureIdsToFetch: string[] = [];
  if (typeof chapter.procedureId === 'string' && chapter.procedureId.trim()) {
    procedureIdsToFetch.push(chapter.procedureId.trim());
  }
  if (Array.isArray(chapter.procedureIds)) {
    for (const pid of chapter.procedureIds) {
      if (typeof pid === 'string' && pid.trim()) {
        procedureIdsToFetch.push(pid.trim());
      }
    }
  }
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (Array.isArray(block.procedureIds)) {
      for (const pid of block.procedureIds) {
        if (typeof pid === 'string' && pid.trim()) {
          procedureIdsToFetch.push(pid.trim());
        }
      }
    }
    if (typeof block.procedureId === 'string' && block.procedureId.trim()) {
      procedureIdsToFetch.push(block.procedureId.trim());
    }
  }

  // 2. Fetch and resolve all attached procedures from DB
  const uniqueProcedureIds = Array.from(new Set(procedureIdsToFetch));
  logger.info(
    {
      chapterBlocksCount: blocks.length,
      procedureIdsToFetch: uniqueProcedureIds,
    },
    'extractChapterContext: Resolving linked procedures for chapter quiz',
  );

  if (uniqueProcedureIds.length > 0) {
    try {
      const procRows = await db
        .select()
        .from(procedures)
        .where(inArray(procedures.id, uniqueProcedureIds));

      logger.info(
        {
          requested: uniqueProcedureIds,
          found: procRows.length,
          titles: procRows.map((p) => p.titleEn),
        },
        'extractChapterContext: Fetched procedure rows from database',
      );

      for (const procRow of procRows) {
        let procBlocks: Array<Record<string, unknown>> = [];
        const rawBlocks = procRow.blocksEn;
        if (Array.isArray(rawBlocks)) {
          procBlocks = rawBlocks as Array<Record<string, unknown>>;
        } else if (
          rawBlocks &&
          typeof rawBlocks === 'object' &&
          'blocks' in rawBlocks &&
          Array.isArray((rawBlocks as { blocks: unknown[] }).blocks)
        ) {
          procBlocks = (
            rawBlocks as {
              blocks: Array<Record<string, unknown>>;
            }
          ).blocks;
        }

        const procCtx = await extractProcedureContext(
          {
            titleEn: procRow.titleEn,
            titleEs: procRow.titleEs,
            purposeEn: procRow.purposeEn,
            purposeEs: procRow.purposeEs,
            blocks: procBlocks,
          },
          new Set([procRow.id]),
        );

        if (procCtx.contextText) {
          lines.push(
            `\n=== ATTACHED PROCEDURE / RECIPE: ${procRow.titleEn} (${procRow.titleEs}) ===`,
          );
          lines.push(procCtx.contextText);
          methodStepsCount += procCtx.methodStepsCount;
          if (procCtx.hasAttachmentText) {
            attachedProcHasAttachments = true;
          }
        }
      }
    } catch (err) {
      logger.warn(
        { err, uniqueProcedureIds },
        'Failed to fetch attached procedures for chapter context',
      );
    }
  }

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const kind = block.kind;

    if (kind === 'rich_text' && block.body && typeof block.body === 'object') {
      const body = block.body as Record<string, unknown>;
      const { text: textEn, orderedSteps: stepsEn } = extractTextFromTipTapNode(
        body.en,
      );
      const { text: textEs, orderedSteps: stepsEs } = extractTextFromTipTapNode(
        body.es,
      );
      const combined = textEn.trim() || textEs.trim();
      if (combined) {
        textNotes.push(combined);
      }
      const steps = stepsEn.length > 0 ? stepsEn : stepsEs;
      for (const st of steps) {
        methodStepsCount++;
        methodStepsList.push(`Step ${methodStepsCount}: ${st}`);
      }
    } else if (kind === 'method' && Array.isArray(block.steps)) {
      if (block.title) {
        const mTitle = extractBilingualStr(block.title);
        if (mTitle) methodStepsList.push(`\n[Section: ${mTitle}]`);
      }
      for (const step of block.steps) {
        if (!step || typeof step !== 'object') continue;
        let stepText = '';
        if (step.body && typeof step.body === 'object') {
          const body = step.body as { en?: string; es?: string };
          stepText = body.en?.trim() || body.es?.trim() || '';
        } else if (typeof step.body === 'string') {
          stepText = step.body.trim();
        }
        if (stepText) {
          methodStepsCount++;
          methodStepsList.push(`Step ${methodStepsCount}: ${stepText}`);
        }
      }
    } else if (kind === 'heading' && block.text) {
      const hText = extractBilingualStr(block.text);
      if (hText) textNotes.push(`\n## ${hText}`);
    } else if (kind === 'text' && block.body) {
      const tText = extractBilingualStr(block.body);
      if (tText) textNotes.push(tText);
    } else if (
      (kind === 'warning' || kind === 'callout' || kind === 'note') &&
      block.body
    ) {
      const sev =
        typeof block.severity === 'string'
          ? `[${block.severity.toUpperCase()}] `
          : '';
      const wText = extractBilingualStr(block.body);
      if (wText) warningsList.push(`${sev}${wText}`);
    } else if (kind === 'checklist' && Array.isArray(block.items)) {
      const cTitle = extractBilingualStr(block.title);
      if (cTitle) checklistList.push(`Checklist - ${cTitle}:`);
      for (const item of block.items) {
        if (!item || typeof item !== 'object') continue;
        const itemObj = item as { text?: unknown };
        const cText = extractBilingualStr(itemObj.text);
        if (cText) checklistList.push(`- [ ] ${cText}`);
      }
    } else if (kind === 'table') {
      const headers = Array.isArray(block.headers)
        ? block.headers.map((h: unknown) => extractBilingualStr(h))
        : [];
      const rows = Array.isArray(block.rows)
        ? block.rows.map((row: unknown) =>
            Array.isArray(row)
              ? row.map((cell: unknown) => extractBilingualStr(cell))
              : [],
          )
        : [];
      if (headers.length > 0 || rows.length > 0) {
        const tableLines: string[] = ['\nTABLE DATA:'];
        if (headers.length > 0) {
          tableLines.push(`| ${headers.join(' | ')} |`);
          tableLines.push(`| ${headers.map(() => '---').join(' | ')} |`);
        }
        for (const row of rows) {
          tableLines.push(`| ${row.join(' | ')} |`);
        }
        textNotes.push(tableLines.join('\n'));
      }
    } else if (kind === 'image') {
      const alt = extractBilingualStr(block.alt);
      const caption = extractBilingualStr(block.caption);
      const imgDesc = [alt, caption].filter(Boolean).join(' - ');
      if (imgDesc) {
        textNotes.push(`IMAGE / DIAGRAM: ${imgDesc}`);
      }
    } else if (kind === 'video') {
      const caption = extractBilingualStr(block.caption);
      if (caption) {
        textNotes.push(`VIDEO REFERENCE: ${caption}`);
      }
    } else if (kind === 'attachment') {
      const title = extractBilingualStr(block.title);
      const meta = typeof block.meta === 'string' ? block.meta.trim() : '';
      const href = typeof block.href === 'string' ? block.href.trim() : '';
      const attInfo = [title, meta, href].filter(Boolean).join(' | ');
      if (attInfo) {
        textNotes.push(`ATTACHMENT: ${attInfo}`);
      }
      // If href is a URL to a PDF, attempt to extract text
      if (
        href &&
        (href.toLowerCase().endsWith('.pdf') ||
          (meta && meta.toLowerCase().includes('pdf')))
      ) {
        try {
          const pdfText = await extractPdfText(href);
          if (pdfText && pdfText.trim()) {
            const trimmedPdf = pdfText.trim().slice(0, 8000);
            attachmentTexts.push(
              `\n[ATTACHED DOCUMENT (${title || 'PDF'}) CONTENT]:\n${trimmedPdf}`,
            );
          }
        } catch {
          // Non-blocking: continue if PDF parsing fails
        }
      }
    } else if (
      kind === 'linked_procedures' &&
      Array.isArray(block.procedureIds)
    ) {
      if (block.procedureIds.length > 0) {
        textNotes.push(
          `LINKED PROCEDURES (IDs): ${block.procedureIds.join(', ')}`,
        );
      }
    }
  }

  if (methodStepsList.length > 0) {
    lines.push('\nCHRONOLOGICAL LESSON / PROCEDURE STEPS:');
    lines.push(...methodStepsList);
  }

  if (warningsList.length > 0) {
    lines.push('\nKEY GUIDELINES, CAUTIONS & CRITICAL POINTS:');
    lines.push(...warningsList.map((w) => `- ${w}`));
  }

  if (checklistList.length > 0) {
    lines.push('\nCHECKLISTS & PRACTICAL TASKS:');
    lines.push(...checklistList.map((c) => `- ${c}`));
  }

  if (textNotes.length > 0) {
    lines.push('\nCHAPTER LESSON CONTENT:');
    lines.push(...textNotes.map((t) => `- ${t}`));
  }

  if (attachmentTexts.length > 0) {
    lines.push('\nATTACHED DOCUMENTS CONTENT:');
    lines.push(...attachmentTexts);
  }

  return {
    contextText: lines.join('\n').trim(),
    methodStepsCount,
    hasAttachmentText: attachmentTexts.length > 0 || attachedProcHasAttachments,
  };
}
