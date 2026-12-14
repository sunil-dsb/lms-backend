import {
  pgTable,
  uuid,
  text,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { user } from './auth.schema.js';

export const NOTIFICATION_TYPES = [
  'course_created',
  'course_assigned',
  'course_updated',
  'course_due_soon',
  'course_overdue',
  'course_completed',
  'course_archived',
  'procedure_published',
  'procedure_updated',
  'employee_joined',
  'employee_updated',
  'employee_activated',
  'supervisor_unlocked',
  'employee_role_changed',
  'invite_pending',
  'promo_announcement',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const DIGEST_FREQUENCIES = ['immediate', 'daily', 'weekly'] as const;
export type DigestFrequency = (typeof DIGEST_FREQUENCIES)[number];

export const DELIVERY_CHANNELS = ['in_app', 'email'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

export const DELIVERY_STATUSES = ['pending', 'sent', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    type: text('type', { enum: NOTIFICATION_TYPES }).notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    actionUrl: text('action_url'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    isRead: boolean('is_read').notNull().default(false),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('notifications_user_id_idx').on(table.userId),
    index('notifications_user_unread_idx').on(table.userId, table.isRead),
    index('notifications_created_at_idx').on(table.createdAt),
  ],
);

export const notificationPreferences = pgTable('notification_preferences', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  channelInApp: boolean('channel_in_app').notNull().default(true),
  channelEmail: boolean('channel_email').notNull().default(true),
  digestFrequency: text('digest_frequency', { enum: DIGEST_FREQUENCIES })
    .notNull()
    .default('immediate'),
  courseNotifications: boolean('course_notifications').notNull().default(true),
  procedureNotifications: boolean('procedure_notifications')
    .notNull()
    .default(true),
  teamNotifications: boolean('team_notifications').notNull().default(true),
  promoNotifications: boolean('promo_notifications').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const notificationDeliveryLogs = pgTable(
  'notification_delivery_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    idempotencyKey: text('idempotency_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    channel: text('channel', { enum: DELIVERY_CHANNELS }).notNull(),
    status: text('status', { enum: DELIVERY_STATUSES })
      .notNull()
      .default('pending'),
    error: text('error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('notification_delivery_idempotency_idx').on(
      table.idempotencyKey,
    ),
    index('notification_delivery_user_idx').on(table.userId),
  ],
);
