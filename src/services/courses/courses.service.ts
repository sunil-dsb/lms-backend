// Public course service API. Implementations are split by responsibility.
export {
  type ChapterQuizSummary,
  type CourseWithChapters,
  type CourseListItem,
} from './courses.shared.ts';
export {
  syncCourseStationAssignments,
  createCourse,
} from './courses.create.service.ts';
export {
  getCourseById,
  getCourseVersions,
  listCourses,
} from './courses.read.service.ts';
export { updateCourse } from './courses.update.service.ts';
export {
  archiveCourse,
  unarchiveCourse,
  deleteCourse,
} from './courses.lifecycle.service.ts';
