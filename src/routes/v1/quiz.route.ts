import express, { type Router } from 'express';
import {
  createQuiz,
  getQuiz,
  listQuizzes,
  listQuizRefs,
  updateQuiz,
  deleteQuiz,
  checkAnswer,
  generateQuizFromProcedure,
  generateQuizFromChapter,
} from '../../controllers/v1/quiz.controller.ts';
import { requireAuth } from '../../middleware/require-auth.ts';
import { requireRoles } from '../../middleware/requireRoles.middleware.ts';
import { createLimiter } from '../../middleware/rateLimit.middleware.ts';

const quizRoute: Router = express.Router();

// AI generation routes (super_admin & manager)
quizRoute.post(
  '/generate-from-procedure',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 15,
    message: 'Too many quiz generation requests, please try again later.',
  }),
  generateQuizFromProcedure,
);

quizRoute.post(
  '/generate-from-chapter',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 15,
    message: 'Too many quiz generation requests, please try again later.',
  }),
  generateQuizFromChapter,
);

// The lists include the correct answers, so only quiz authors may read them.
quizRoute.get(
  '/',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  listQuizzes,
);
quizRoute.get(
  '/refs',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  listQuizRefs,
);

// One quiz, for any signed-in person. Answers are removed for non-authors.
quizRoute.get('/:id', requireAuth, getQuiz);
quizRoute.post('/:id/check-answer', requireAuth, checkAnswer);

// Admin & Manager mutation routes
quizRoute.post(
  '/',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createQuiz,
);
quizRoute.patch(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  updateQuiz,
);
quizRoute.delete(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  deleteQuiz,
);

export default quizRoute;
