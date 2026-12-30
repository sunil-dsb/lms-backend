import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import {
  NOTIFICATION_TYPES,
  notificationDeliveryLogs,
  notifications,
} from '../../src/db/schema/notifications.schema.ts';
import { EMAIL_TEMPLATES } from '../../src/templates/emails/registry.ts';
import {
  listNotifications,
  markAllAsRead,
  markAsRead,
  notify,
} from '../../src/services/notifications/notifications.service.ts';
import { createTestFixture } from './helpers.ts';

describe('Notifications: All 16 Types (in-app, email templates & idempotency)', () => {
  it('renders email templates for every notification type including assigned procedure copy', () => {
    const recipient = {
      name: 'Test Reader',
      email: 'test-reader@example.invalid',
    };

    for (const type of NOTIFICATION_TYPES) {
      const rendered = EMAIL_TEMPLATES[type]({
        title: `Title for ${type}`,
        message: `Message for ${type}`,
        actionUrl: '/en/procedures',
        metadata: {
          courseTitle: 'Food Safety',
          procedureTitle: 'Grill Opening',
          dueDate: '2026-12-31',
          employeeName: 'Alex',
        },
        recipient,
      });

      assert.ok(
        rendered.subject && rendered.subject.trim().length > 0,
        `${type}: email subject must not be empty`,
      );
      assert.ok(
        rendered.html && rendered.html.trim().length > 0,
        `${type}: email html must not be empty`,
      );
      assert.ok(
        rendered.text && rendered.text.trim().length > 0,
        `${type}: email text must not be empty`,
      );
    }

    const assignedRendered = EMAIL_TEMPLATES.procedure_published({
      title: 'Procedure assigned to you: Grill Opening',
      message: 'You have been assigned "Grill Opening". Please review it.',
      actionUrl: '/en/procedures/grill-opening',
      metadata: {
        assigned: true,
        procedureTitle: 'Grill Opening',
      },
      recipient,
    });
    assert.match(
      `${assignedRendered.subject}\n${assignedRendered.html}\n${assignedRendered.text}`,
      /assigned/i,
      'Assigned procedure email must use assignment copy',
    );
  });

  it('creates, lists, and marks read all 16 in-app notification types', async () => {
    const fx = await createTestFixture();
    try {
      const createdIds: string[] = [];
      for (const type of NOTIFICATION_TYPES) {
        const res = await notify(
          fx.empA.userId,
          type,
          {
            title: `In-app ${type}`,
            message: `Testing in-app notification for ${type}`,
            actionUrl: '/en/procedures',
          },
          { skipEmail: true },
        );
        assert.ok(res.notificationId, `${type} should create an in-app row`);
        createdIds.push(res.notificationId);
      }

      const listRes = await listNotifications(fx.empA.userId, { limit: 50 });
      assert.equal(listRes.items.length, NOTIFICATION_TYPES.length);
      assert.equal(listRes.unreadCount, NOTIFICATION_TYPES.length);

      // Mark one read
      await markAsRead(fx.empA.userId, createdIds[0]!);
      const afterOne = await listNotifications(fx.empA.userId, { limit: 50 });
      assert.equal(afterOne.unreadCount, NOTIFICATION_TYPES.length - 1);

      // Mark all read
      await markAllAsRead(fx.empA.userId);
      const afterAll = await listNotifications(fx.empA.userId, { limit: 50 });
      assert.equal(afterAll.unreadCount, 0);

      // All rows exist in DB with matching types
      const dbRows = await db
        .select({ type: notifications.type })
        .from(notifications)
        .where(eq(notifications.userId, fx.empA.userId));
      const storedTypes = new Set(dbRows.map((r) => r.type));
      for (const type of NOTIFICATION_TYPES) {
        assert.ok(storedTypes.has(type), `Missing stored type ${type}`);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('logs email delivery attempts and enforces idempotencyKey deduplication', async () => {
    const fx = await createTestFixture();
    try {
      const idempotencyKey = `test-idem-${fx.tag}-course-assigned`;

      const first = await notify(
        fx.empB.userId,
        'course_assigned',
        {
          title: 'Course assigned: Food Safety',
          message: 'Please complete Food Safety.',
          actionUrl: '/en/employee/training',
        },
        { idempotencyKey },
      );
      assert.ok(first.notificationId);

      // Delivery log should be recorded (status 'failed' for example.invalid, or 'sent')
      const logsAfterFirst = await db
        .select({
          idempotencyKey: notificationDeliveryLogs.idempotencyKey,
          channel: notificationDeliveryLogs.channel,
          status: notificationDeliveryLogs.status,
        })
        .from(notificationDeliveryLogs)
        .where(eq(notificationDeliveryLogs.idempotencyKey, idempotencyKey));
      assert.equal(logsAfterFirst.length, 1);
      assert.equal(logsAfterFirst[0]!.channel, 'email');

      // Second call with same idempotencyKey skips email
      const second = await notify(
        fx.empB.userId,
        'course_assigned',
        {
          title: 'Course assigned: Food Safety',
          message: 'Please complete Food Safety.',
          actionUrl: '/en/employee/training',
        },
        { idempotencyKey },
      );
      assert.equal(second.emailSkipped, true);
      assert.equal(second.reason, 'idempotent');
    } finally {
      await fx.cleanup();
    }
  });
});
