import express, { type Router } from 'express';
import {
  listCourses,
  getCourse,
  getCourseVersions,
  createCourse,
  updateCourse,
  archiveCourse,
  unarchiveCourse,
  deleteCourse,
  assignCourse,
  getFutureAssignments,
  stopFutureAssignment,
  checkAssignmentReadiness,
  unassignCourse,
  getMyCourseProgress,
  completeCurrentChapter,
  listMyTraining,
  getMyTrainingCourse,
  markMyTrainingCourseReviewed,
  getCourseAssignments,
  getTrainingProgress,
  exportTrainingProgress,
  grantTrainingOverride,
  revokeTrainingOverride,
  updateCourseAssignments,
} from '../../controllers/v1/courses.controller.ts';
import { requireAuth } from '../../middleware/require-auth.ts';
import { requireRoles } from '../../middleware/requireRoles.middleware.ts';
import { requireSupervisorPortalUnlocked } from '../../middleware/requireSupervisorPortalUnlocked.middleware.ts';
import { createLimiter } from '../../middleware/rateLimit.middleware.ts';

const coursesRoute: Router = express.Router();

// Read routes (any authenticated user)
coursesRoute.get('/', requireAuth, listCourses);
coursesRoute.get(
  '/admin/progress/export',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  exportTrainingProgress,
);
coursesRoute.get(
  '/admin/progress',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  getTrainingProgress,
);
coursesRoute.post(
  '/admin/override/:employeeId',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  grantTrainingOverride,
);
coursesRoute.delete(
  '/admin/override/:employeeId',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  revokeTrainingOverride,
);
coursesRoute.get(
  '/my-training',
  requireAuth,
  requireRoles(['employee', 'supervisor', 'manager']),
  listMyTraining,
);
coursesRoute.get(
  '/my-training/:courseId',
  requireAuth,
  requireRoles(['employee', 'supervisor', 'manager']),
  getMyTrainingCourse,
);
coursesRoute.post(
  '/my-training/:courseId/review',
  requireAuth,
  requireRoles(['employee', 'supervisor', 'manager']),
  markMyTrainingCourseReviewed,
);
coursesRoute.get(
  '/:id/assignments',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  getCourseAssignments,
);
coursesRoute.get(
  '/:id/versions',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  getCourseVersions,
);
coursesRoute.get(
  '/:id',
  requireAuth,
  requireSupervisorPortalUnlocked,
  getCourse,
);
coursesRoute.get(
  '/:id/progress',
  requireAuth,
  requireRoles(['employee', 'supervisor', 'manager']),
  getMyCourseProgress,
);
coursesRoute.post(
  '/:id/chapters/:chapterId/complete',
  requireAuth,
  requireRoles(['employee', 'supervisor', 'manager']),
  completeCurrentChapter,
);

// Admin & Manager course authoring routes
coursesRoute.post(
  '/',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 30,
    message: 'Too many course creations, please try again later.',
  }),
  createCourse,
);

coursesRoute.post(
  '/:id/assignment-readiness',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  checkAssignmentReadiness,
);

coursesRoute.post(
  '/:id/assign',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  assignCourse,
);

coursesRoute.get(
  '/:id/future-assignment',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  getFutureAssignments,
);

coursesRoute.delete(
  '/:id/future-assignment/:scope',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  stopFutureAssignment,
);

coursesRoute.post(
  '/:id/unassign',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  unassignCourse,
);

coursesRoute.patch(
  '/:id/assignments',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  updateCourseAssignments,
);

coursesRoute.patch(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 60,
    message: 'Too many course updates, please try again later.',
  }),
  updateCourse,
);

coursesRoute.post(
  '/:id/archive',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  archiveCourse,
);

coursesRoute.post(
  '/:id/unarchive',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  unarchiveCourse,
);

coursesRoute.delete(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  deleteCourse,
);

export default coursesRoute;
