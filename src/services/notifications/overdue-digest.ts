import {
  DEFAULT_HERO_IMAGE_URL,
  buildEmailActionUrl,
  escapeHtml,
  getFirstName,
} from '../../templates/emails/helpers.ts';
import { renderEmail } from '../../templates/emails/render.ts';
import type {
  EmailRecipient,
  RenderedEmail,
} from '../../templates/emails/types.ts';

export type EscalationRole = 'supervisor' | 'manager' | 'admin';

export interface OverdueDigestItem {
  assignmentId: string;
  employeeId: string;
  employeeName: string;
  courseId: string;
  courseTitle: string;
  dueDate: string;
  daysOverdue: number;
  escalationRole: EscalationRole;
}

export interface OverdueDigestEmployeeGroup {
  employeeId: string;
  employeeName: string;
  maxDaysOverdue: number;
  courses: Array<{
    assignmentId: string;
    courseId: string;
    courseTitle: string;
    dueDate: string;
    daysOverdue: number;
    escalationRole: EscalationRole;
  }>;
}

/**
 * Accumulates overdue escalation items per recipient user ID and deduplicates
 * by `(recipientUserId, assignmentId)` so no recipient ever gets the same
 * overdue assignment twice in a single digest email.
 */
export class OverdueDigestCollector {
  private readonly byRecipient = new Map<
    string,
    Map<string, OverdueDigestItem>
  >();

  add(recipientUserId: string, item: OverdueDigestItem): void {
    const uid = recipientUserId?.trim();
    if (!uid || !item.assignmentId) return;

    let itemsMap = this.byRecipient.get(uid);
    if (!itemsMap) {
      itemsMap = new Map<string, OverdueDigestItem>();
      this.byRecipient.set(uid, itemsMap);
    }

    const existing = itemsMap.get(item.assignmentId);
    if (!existing || item.daysOverdue > existing.daysOverdue) {
      itemsMap.set(item.assignmentId, item);
    }
  }

  addMany(recipientUserIds: string[], item: OverdueDigestItem): void {
    for (const uid of recipientUserIds) {
      this.add(uid, item);
    }
  }

  getForRecipient(recipientUserId: string): OverdueDigestItem[] {
    const itemsMap = this.byRecipient.get(recipientUserId);
    if (!itemsMap) return [];
    return Array.from(itemsMap.values());
  }

  entries(): Array<[string, OverdueDigestItem[]]> {
    return Array.from(this.byRecipient.entries()).map(([uid, map]) => [
      uid,
      Array.from(map.values()),
    ]);
  }

  get size(): number {
    return this.byRecipient.size;
  }
}

/**
 * Groups overdue items by employee and sorts:
 * - courses within an employee: highest daysOverdue desc, dueDate asc, courseTitle asc
 * - employees: highest maxDaysOverdue desc, employeeName asc
 */
export function groupOverdueItemsByEmployee(
  items: OverdueDigestItem[],
): OverdueDigestEmployeeGroup[] {
  const byEmployee = new Map<string, OverdueDigestEmployeeGroup>();

  for (const item of items) {
    let group = byEmployee.get(item.employeeId);
    if (!group) {
      group = {
        employeeId: item.employeeId,
        employeeName: item.employeeName || 'An employee',
        maxDaysOverdue: item.daysOverdue,
        courses: [],
      };
      byEmployee.set(item.employeeId, group);
    } else if (item.daysOverdue > group.maxDaysOverdue) {
      group.maxDaysOverdue = item.daysOverdue;
    }

    group.courses.push({
      assignmentId: item.assignmentId,
      courseId: item.courseId,
      courseTitle: item.courseTitle,
      dueDate: item.dueDate,
      daysOverdue: item.daysOverdue,
      escalationRole: item.escalationRole,
    });
  }

  const groups = Array.from(byEmployee.values());
  for (const group of groups) {
    group.courses.sort((a, b) => {
      if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
      if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      return a.courseTitle.localeCompare(b.courseTitle, undefined, {
        sensitivity: 'base',
      });
    });
  }

  groups.sort((a, b) => {
    if (b.maxDaysOverdue !== a.maxDaysOverdue) {
      return b.maxDaysOverdue - a.maxDaysOverdue;
    }
    return a.employeeName.localeCompare(b.employeeName, undefined, {
      sensitivity: 'base',
    });
  });

  return groups;
}

export const MAX_DIGEST_EMPLOYEES = 20;

/**
 * Formats a single batch overdue-training digest email reusing the existing
 * Baysics email layout (`renderEmail`). Returns `null` when `items` is empty.
 */
export function buildOverdueDigestEmail(
  items: OverdueDigestItem[],
  recipient?: EmailRecipient,
  options: { actionUrl?: string; maxEmployees?: number } = {},
): RenderedEmail | null {
  if (items.length === 0) return null;

  const groups = groupOverdueItemsByEmployee(items);
  const maxEmployees = options.maxEmployees ?? MAX_DIGEST_EMPLOYEES;
  const visibleGroups = groups.slice(0, maxEmployees);
  const hiddenEmployeeCount = Math.max(0, groups.length - visibleGroups.length);
  const totalAssignments = items.length;
  const totalEmployees = groups.length;
  const firstName = getFirstName(recipient);
  const greeting = firstName ? `, ${escapeHtml(firstName)}` : '';
  const assignmentWord =
    totalAssignments === 1 ? 'overdue training' : 'overdue trainings';
  const employeeWord = totalEmployees === 1 ? 'employee' : 'employees';
  const ctaUrl = buildEmailActionUrl(
    options.actionUrl ?? '/admin/training/progress',
  );

  const subject =
    totalAssignments === 1 && totalEmployees === 1
      ? `Overdue training summary: ${groups[0]!.employeeName} (1 course)`
      : `Overdue training summary: ${totalAssignments} ${assignmentWord} across ${totalEmployees} ${employeeWord}`;

  const details = visibleGroups.map((group) => {
    const courseCount = group.courses.length;
    const courseLabel =
      courseCount === 1 ? '1 course' : `${courseCount} courses`;
    const courseListHtml = group.courses
      .map((c) => {
        const dLabel = `${c.daysOverdue}d overdue`;
        return `&bull; ${escapeHtml(c.courseTitle)} (due ${escapeHtml(c.dueDate)}, ${dLabel})`;
      })
      .join('<br/>');

    return {
      label: courseLabel,
      title: escapeHtml(group.employeeName),
      subtitle: courseListHtml,
    };
  });

  if (hiddenEmployeeCount > 0) {
    const moreWord = hiddenEmployeeCount === 1 ? 'employee' : 'employees';
    details.push({
      label: 'More overdue',
      title: `…and ${hiddenEmployeeCount} more ${moreWord}`,
      subtitle: 'View all overdue trainings in Training Progress.',
    });
  }

  const textLines = [
    subject,
    '',
    `Here is the summary of ${totalAssignments} ${assignmentWord} across ${totalEmployees} ${employeeWord}:`,
    '',
    ...visibleGroups.flatMap((group) => [
      `${group.employeeName}:`,
      ...group.courses.map(
        (c) =>
          `  - ${c.courseTitle} (due ${c.dueDate}, ${c.daysOverdue} day${c.daysOverdue === 1 ? '' : 's'} overdue)`,
      ),
      '',
    ]),
    ...(hiddenEmployeeCount > 0
      ? [
          `…and ${hiddenEmployeeCount} more ${hiddenEmployeeCount === 1 ? 'employee' : 'employees'} — view all in Training Progress.`,
          '',
        ]
      : []),
    `View progress: ${ctaUrl}`,
  ];

  return renderEmail(
    subject,
    {
      badge: `Overdue Summary · ${totalAssignments}`,
      heroImageUrl: DEFAULT_HERO_IMAGE_URL,
      heroImageAlt: 'Baysics LMS Training',
      headline: `Overdue training summary${greeting}.`,
      body: `There ${totalAssignments === 1 ? 'is' : 'are'} <strong>${totalAssignments} ${assignmentWord}</strong> across <strong>${totalEmployees} ${employeeWord}</strong> requiring attention.`,
      details,
      ctaLabel: 'View training progress',
      ctaUrl,
    },
    textLines.join('\n').trim(),
  );
}
