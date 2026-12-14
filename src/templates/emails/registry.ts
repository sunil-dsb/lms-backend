import { courseCreatedTemplate } from './course/created.template.ts';
import { courseAssignedTemplate } from './course/assigned.template.ts';
import { courseUpdatedTemplate } from './course/updated.template.ts';
import { courseDueSoonTemplate } from './course/due-soon.template.ts';
import { courseOverdueTemplate } from './course/overdue.template.ts';
import { courseCompletedTemplate } from './course/completed.template.ts';
import { courseArchivedTemplate } from './course/archived.template.ts';
import { procedurePublishedTemplate } from './procedure/published.template.ts';
import { procedureUpdatedTemplate } from './procedure/updated.template.ts';
import { employeeJoinedTemplate } from './team/employee-joined.template.ts';
import { employeeUpdatedTemplate } from './team/employee-updated.template.ts';
import { employeeActivatedTemplate } from './team/employee-activated.template.ts';
import { supervisorUnlockedTemplate } from './team/supervisor-unlocked.template.ts';
import { employeeRoleChangedTemplate } from './team/employee-role-changed.template.ts';
import { invitePendingTemplate } from './team/invite-pending.template.ts';
import { promoAnnouncementTemplate } from './promo/announcement.template.ts';
import type { EmailTemplateRegistry } from './types.ts';

/**
 * One template per notification type. Adding a new `NotificationType` forces a
 * matching entry here, so no notification can fall back to an inline email.
 */
export const EMAIL_TEMPLATES: EmailTemplateRegistry = {
  course_created: courseCreatedTemplate,
  course_assigned: courseAssignedTemplate,
  course_updated: courseUpdatedTemplate,
  course_due_soon: courseDueSoonTemplate,
  course_overdue: courseOverdueTemplate,
  course_completed: courseCompletedTemplate,
  course_archived: courseArchivedTemplate,
  procedure_published: procedurePublishedTemplate,
  procedure_updated: procedureUpdatedTemplate,
  employee_joined: employeeJoinedTemplate,
  employee_updated: employeeUpdatedTemplate,
  employee_activated: employeeActivatedTemplate,
  supervisor_unlocked: supervisorUnlockedTemplate,
  employee_role_changed: employeeRoleChangedTemplate,
  invite_pending: invitePendingTemplate,
  promo_announcement: promoAnnouncementTemplate,
};
