import nodemailer, { type Transporter } from 'nodemailer';
import config from '../../config/env.js';
import { logger } from '../../config/logger.js';

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!config.smtp.user || !config.smtp.pass) {
    logger.warn(
      '[EMAIL] SMTP disabled — missing SMTP_USER or SMTP_PASS env variable',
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

  const meta = {
    to: options.to,
    from: config.smtp.from,
    subject: options.subject,
    host: config.smtp.host,
    port: config.smtp.port,
    user: config.smtp.user,
  };
  logger.info(meta, '[EMAIL] sending via SMTP');
  try {
    const info = await client.sendMail({
      from: `Baysics LMS <${config.smtp.from}>`,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text,
      attachments: options.attachments,
    });
    logger.info(
      {
        ...meta,
        messageId: info.messageId,
        response: info.response,
        accepted: info.accepted,
        rejected: info.rejected,
      },
      '[EMAIL] sent via SMTP',
    );
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    const e = err as {
      message?: string;
      code?: string;
      response?: string;
      responseCode?: number;
      command?: string;
    };
    const message = e?.message ?? String(err);
    const error = e?.response ? `${message} (${e.response})` : message;
    logger.error(
      {
        ...meta,
        error,
        code: e?.code,
        responseCode: e?.responseCode,
        command: e?.command,
        response: e?.response,
        err,
      },
      '[EMAIL] SMTP send failed',
    );
    return { ok: false, error };
  }
}

export async function verifySmtpConnection(): Promise<boolean> {
  const client = getTransporter();
  if (!client) {
    logger.error(
      {
        host: config.smtp.host,
        port: config.smtp.port,
        user: config.smtp.user,
      },
      '[EMAIL] SMTP verify failed: SMTP_USER or SMTP_PASS is missing',
    );
    return false;
  }
  logger.info(
    { host: config.smtp.host, port: config.smtp.port, user: config.smtp.user },
    '[EMAIL] verifying SMTP connection',
  );
  try {
    await client.verify();
    logger.info(
      {
        host: config.smtp.host,
        port: config.smtp.port,
        user: config.smtp.user,
      },
      '[EMAIL] SMTP connection verified',
    );
    return true;
  } catch (err) {
    const e = err as {
      message?: string;
      code?: string;
      response?: string;
      responseCode?: number;
      command?: string;
    };
    logger.error(
      {
        host: config.smtp.host,
        port: config.smtp.port,
        user: config.smtp.user,
        code: e?.code,
        responseCode: e?.responseCode,
        command: e?.command,
        response: e?.response,
        err,
      },
      '[EMAIL] SMTP verify failed',
    );
    return false;
  }
}
