import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import {
  notificationDeliveryLogs,
  notifications,
} from '../../src/db/schema/notifications.schema.ts';
import {
  getPreferences,
  notify,
  updatePreferences,
} from '../../src/services/notifications/notifications.service.ts';
import { createTestFixture } from './helpers.ts';

describe('Notification Preferences & Channel Settings (DB integration)', () => {
  it('initializes defaults and enforces channelInApp / channelEmail toggles', async () => {
    const fx = await createTestFixture();
    try {
      const defaults = await getPreferences(fx.empA.userId);
      assert.equal(defaults.channelInApp, true);
      assert.equal(defaults.channelEmail, true);
      assert.equal(defaults.courseNotifications, true);
      assert.equal(defaults.procedureNotifications, true);
      assert.equal(defaults.teamNotifications, true);
      assert.equal(defaults.promoNotifications, true);

      // Turn off in-app & email channels
      const updated = await updatePreferences(fx.empA.userId, {
        channelInApp: false,
        channelEmail: false,
        digestFrequency: 'daily',
      });
      assert.equal(updated?.channelInApp, false);
      assert.equal(updated?.channelEmail, false);
      assert.equal(updated?.digestFrequency, 'daily');

      const res = await notify(
        fx.empA.userId,
        'course_assigned',
        {
          title: 'Should be muted on both channels',
          message: 'Muted test',
        },
        { idempotencyKey: `muted-${fx.tag}` },
      );
      assert.equal(res.notificationId, undefined);

      const inAppRows = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.userId, fx.empA.userId));
      assert.equal(inAppRows.length, 0, 'No in-app notification when disabled');

      const logRows = await db
        .select({ id: notificationDeliveryLogs.id })
        .from(notificationDeliveryLogs)
        .where(eq(notificationDeliveryLogs.userId, fx.empA.userId));
      assert.equal(logRows.length, 0, 'No email log when channelEmail=false');
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces all 4 category toggles (course, procedure, team, promo)', async () => {
    const fx = await createTestFixture();
    try {
      await updatePreferences(fx.empB.userId, {
        courseNotifications: false,
        procedureNotifications: false,
        teamNotifications: false,
        promoNotifications: false,
      });

      const cases = [
        {
          type: 'course_assigned' as const,
          key: 'courseNotifications' as const,
        },
        {
          type: 'procedure_published' as const,
          key: 'procedureNotifications' as const,
        },
        { type: 'employee_joined' as const, key: 'teamNotifications' as const },
        {
          type: 'promo_announcement' as const,
          key: 'promoNotifications' as const,
        },
      ];

      for (const c of cases) {
        const skipped = await notify(
          fx.empB.userId,
          c.type,
          { title: `Blocked ${c.type}`, message: 'Category disabled' },
          { skipEmail: true },
        );
        assert.equal(skipped.skipped, true, `${c.type} should be skipped`);
        assert.equal(skipped.reason, 'category_disabled');

        // Re-enable just this category and confirm notification goes through
        await updatePreferences(fx.empB.userId, { [c.key]: true });
        const allowed = await notify(
          fx.empB.userId,
          c.type,
          { title: `Allowed ${c.type}`, message: 'Category enabled' },
          { skipEmail: true },
        );
        assert.ok(
          allowed.notificationId,
          `${c.type} should be created after enabling ${c.key}`,
        );
      }
    } finally {
      await fx.cleanup();
    }
  });
});
