# Email templates

## Runtime templates — `emails/`

All emails sent by the API render from a file in this folder.

```
emails/
  base.template.ts        Shared Baysics layout used by every template
  helpers.ts              HTML escaping, metadata readers, CTA URL builder
  render.ts               Small wrapper around the shared layout
  types.ts                EmailTemplate / EmailTemplateData types
  registry.ts             NotificationType -> template mapping
  auth/                   Invite, password reset, sign-in code, added-to-team
  course/                 Course created/assigned/updated/due-soon/overdue/completed/archived
  procedure/              Procedure published/updated
  team/                   Team member joined/updated, role changed, invite pending
  promo/                  Promo announcement, baysics-ready
```

`registry.ts` is typed as `Record<NotificationType, EmailTemplate>`. If a new
value is added to `NOTIFICATION_TYPES`, the typecheck fails until a template is
registered, so no notification can fall back to inline email HTML.

## Adding a notification email

1. Add the type to `src/db/schema/notifications.schema.ts`.
2. Create a template in the matching category folder.
3. Export it from that folder's `index.ts`.
4. Register it in `emails/registry.ts`.
5. Pass useful structured values in the notification `metadata` (for example
   `courseTitle`, `procedureTitle`, `memberNames`, `daysOverdue`).

Templates receive `EmailTemplateData`:

```ts
{
  title: string;
  message: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
  recipient?: { name?: string | null; email?: string | null };
}
```

Use `buildEmailActionUrl()` for every CTA so links get the email locale prefix
and real routes (`/courses` and `/procedures` are mapped to their app paths).

## Static designs — `html/`

The `.html` files in `html/` are visual references only. They are not imported
by the API. The production versions live in `emails/` and use the shared
`base.template.ts` layout.
