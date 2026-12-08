import type { NotificationType } from '../../db/schema/notifications.schema.ts';

export interface EmailRecipient {
  name?: string | null | undefined;
  email?: string | null | undefined;
}

export interface EmailTemplateData {
  title: string;
  message: string;
  actionUrl?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  recipient?: EmailRecipient | undefined;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export type EmailTemplate = (data: EmailTemplateData) => RenderedEmail;

export type EmailTemplateRegistry = Record<NotificationType, EmailTemplate>;
