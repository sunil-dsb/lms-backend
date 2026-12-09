import nodemailer, { type Transporter } from 'nodemailer';
import config from '../../config/env.js';

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!config.smtp.user || !config.smtp.pass) {
    console.warn(
      '[EMAIL CLIENT] SMTP disabled — missing SMTP_USER or SMTP_PASS env variable',
    );
    return null;
  }

  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: {
        user: config.smtp.user,
        pass: config.smtp.pass,
      },
      pool: true,
      maxConnections: 3,
      rateDelta: 1000,
      rateLimit: 5,
    });
  }

  return transporter;
}

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
  attachments?: Array<{
    filename: string;
    path: string;
    cid?: string;
  }>;
}

export async function sendEmail(options: SendEmailOptions): Promise<{
  ok: boolean;
  messageId?: string;
  error?: string;
}> {
  const client = getTransporter();
  if (!client) {
    return {
      ok: false,
      error: 'SMTP credentials (SMTP_USER / SMTP_PASS) are not configured',
    };
  }

  try {
    const info = await client.sendMail({
      from: `Baysics LMS <${config.smtp.from}>`,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text,
      attachments: options.attachments,
    });
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export async function verifySmtpConnection(): Promise<boolean> {
  const client = getTransporter();
  if (!client) {
    console.error('SMTP verify failed: SMTP_USER or SMTP_PASS is missing');
    return false;
  }
  try {
    await client.verify();
    return true;
  } catch (err) {
    console.error('SMTP verify error:', err);
    return false;
  }
}
