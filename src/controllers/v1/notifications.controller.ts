import type { Request, Response } from 'express';
import { z } from 'zod';
import catchAsync from '../../shared/utils/catchAsync.ts';
import * as notificationsService from '../../services/v1/notifications.service.ts';
import { ROLES } from '../../db/schema/employees.schema.ts';
import { DIGEST_FREQUENCIES } from '../../db/schema/notifications.schema.ts';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

const preferencesSchema = z.object({
  channelInApp: z.boolean().optional(),
  channelEmail: z.boolean().optional(),
  digestFrequency: z.enum(DIGEST_FREQUENCIES).optional(),
  courseNotifications: z.boolean().optional(),
  procedureNotifications: z.boolean().optional(),
  teamNotifications: z.boolean().optional(),
  promoNotifications: z.boolean().optional(),
});

const broadcastSchema = z.object({
  title: z.string().min(1).max(200),
  message: z.string().min(1).max(2000),
  actionUrl: z.string().optional(),
  targetRoles: z.array(z.enum(ROLES)).optional(),
  sendEmail: z.boolean().default(false),
});

export const listNotifications = catchAsync(
  async (req: Request, res: Response) => {
    const userId =
      (req as unknown as { user?: { id: string } }).user?.id ??
      req.auth!.user.id;
    const query = listQuerySchema.parse(req.query);
    const result = await notificationsService.listNotifications(userId, query);
    res.json({ success: true, data: result });
  },
);

export const markAsRead = catchAsync(async (req: Request, res: Response) => {
  const userId =
    (req as unknown as { user?: { id: string } }).user?.id ?? req.auth!.user.id;
  const id = String(req.params.id);
  const updated = await notificationsService.markAsRead(userId, id);
  if (!updated) {
    res.status(404).json({ success: false, message: 'Notification not found' });
    return;
  }
  res.json({ success: true, data: updated });
});

export const markAllAsRead = catchAsync(async (req: Request, res: Response) => {
  const userId =
    (req as unknown as { user?: { id: string } }).user?.id ?? req.auth!.user.id;
  const result = await notificationsService.markAllAsRead(userId);
  res.json({ success: true, data: result });
});

export const getPreferences = catchAsync(
  async (req: Request, res: Response) => {
    const userId =
      (req as unknown as { user?: { id: string } }).user?.id ??
      req.auth!.user.id;
    const prefs = await notificationsService.getPreferences(userId);
    res.json({ success: true, data: prefs });
  },
);

export const updatePreferences = catchAsync(
  async (req: Request, res: Response) => {
    const userId =
      (req as unknown as { user?: { id: string } }).user?.id ??
      req.auth!.user.id;
    const body = preferencesSchema.parse(req.body);
    const updated = await notificationsService.updatePreferences(userId, {
      ...(body.channelInApp !== undefined
        ? { channelInApp: body.channelInApp }
        : {}),
      ...(body.channelEmail !== undefined
        ? { channelEmail: body.channelEmail }
        : {}),
      ...(body.digestFrequency !== undefined
        ? { digestFrequency: body.digestFrequency }
        : {}),
      ...(body.courseNotifications !== undefined
        ? { courseNotifications: body.courseNotifications }
        : {}),
      ...(body.procedureNotifications !== undefined
        ? { procedureNotifications: body.procedureNotifications }
        : {}),
      ...(body.teamNotifications !== undefined
        ? { teamNotifications: body.teamNotifications }
        : {}),
      ...(body.promoNotifications !== undefined
        ? { promoNotifications: body.promoNotifications }
        : {}),
    });
    res.json({ success: true, data: updated });
  },
);

export const broadcastPromo = catchAsync(
  async (req: Request, res: Response) => {
    const body = broadcastSchema.parse(req.body);
    const result = await notificationsService.broadcastPromo({
      title: body.title,
      message: body.message,
      sendEmail: body.sendEmail,
      ...(body.actionUrl !== undefined ? { actionUrl: body.actionUrl } : {}),
      ...(body.targetRoles !== undefined
        ? { targetRoles: body.targetRoles }
        : {}),
    });
    res.status(201).json({ success: true, data: result });
  },
);
