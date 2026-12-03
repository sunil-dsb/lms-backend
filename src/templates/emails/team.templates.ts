import { renderBaysicsEmail } from './base.template.ts';

export function newEmployeeJoinedTemplate(params: {
  leaderName: string;
  employeeName: string;
  role: string;
  teamUrl: string;
}) {
  return {
    subject: `${params.employeeName} joined your team`,
    html: renderBaysicsEmail({
      badge: 'Team Update',
      headline: `New team member, ${params.leaderName}.`,
      body: `<strong>${params.employeeName}</strong> has joined your team as <strong>${params.role}</strong> and is now active on Baysics LMS.`,
      ctaLabel: 'View team',
      ctaUrl: params.teamUrl,
    }),
  };
}

export function employeeUpdatedTemplate(params: {
  firstName: string;
  changeSummary: string;
  appUrl: string;
}) {
  return {
    subject: 'Your team profile was updated',
    html: renderBaysicsEmail({
      badge: 'Profile Update',
      headline: `Profile updated, ${params.firstName}.`,
      body: params.changeSummary,
      ctaLabel: 'Open baysics',
      ctaUrl: params.appUrl,
    }),
  };
}
