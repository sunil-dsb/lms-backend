// Public course-assignment service API. Implementations are split by responsibility.
export {
  listEmployeeTraining,
  type EmployeeRequiredTrainingStatus,
  getEmployeeRequiredTrainingStatus,
} from './course-assignments.employee-read.service.ts';
export {
  syncEmployeeCourses,
  syncEmployeeStationCourses,
  listAvailableEmployeeTraining,
  assertEmployeeCanAccessTrainingCourse,
  listCompletedCourseIds,
  hasCompletedCourse,
  getEmployeeTrainingCourse,
  markEmployeeCourseReviewed,
} from './course-assignments.employee-progress.service.ts';
export { assignCourse } from './course-assignments.assign.service.ts';
export {
  type FutureAssignment,
  getFutureAssignments,
  stopFutureAssignment,
} from './course-assignments.future.service.ts';
export {
  unassignCourse,
  updateAssignmentDueDates,
} from './course-assignments.maintenance.service.ts';
export {
  listCourseAssignments,
  grantTrainingOverride,
  revokeTrainingOverride,
} from './course-assignments.management.service.ts';
export {
  type AssignmentWarning,
  checkCourseAssignmentReadiness,
  applyFutureHireCourseRules,
} from './course-assignments.rules.service.ts';
