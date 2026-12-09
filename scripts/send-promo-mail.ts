import fs from 'node:fs';
import path from 'node:path';
import {
  verifySmtpConnection,
  sendEmail,
} from '../src/shared/utils/EmailClient.ts';
import { baysicsReadyTemplate } from '../src/templates/emails/promo.templates.ts';
import config from '../src/config/env.ts';

async function main() {
  const recipients = process.argv
    .slice(2)
    .flatMap((arg) => arg.split(/[\s,]+/))
    .map((e) => e.trim())
    .filter(Boolean);
  if (recipients.length === 0) {
    console.error('Usage: pnpm mail:promo <email1> [email2 ...]');
    process.exit(1);
  }

  console.log(
    `Connecting to SMTP (${config.smtp.host}:${config.smtp.port})...`,
  );
  const ok = await verifySmtpConnection();
  if (!ok) {
    console.error('❌ SMTP connection failed');
    process.exit(1);
  }

  const assetsDir = path.resolve('../lms-frontend/public/images/email');
  const heroPath = path.join(assetsDir, 'hero.webp');
  const ganeshPath = path.join(assetsDir, 'ganesh.png');
  const pdfFile = fs.existsSync(assetsDir)
    ? fs.readdirSync(assetsDir).find((f) => f.toLowerCase().endsWith('.pdf'))
    : undefined;

  const attachments: Array<{ filename: string; path: string; cid?: string }> =
    [];
  if (fs.existsSync(heroPath)) {
    attachments.push({
      filename: 'hero.webp',
      path: heroPath,
      cid: 'hero-kitchen',
    });
  }
  if (fs.existsSync(ganeshPath)) {
    attachments.push({
      filename: 'ganesh.png',
      path: ganeshPath,
      cid: 'ganesh',
    });
  }
  if (pdfFile) {
    attachments.push({
      filename: pdfFile,
      path: path.join(assetsDir, pdfFile),
    });
    console.log(`📎 Attaching PDF: ${pdfFile}`);
  } else {
    console.log(
      'ℹ️ No PDF found in src/templates/ — sending without PDF attachment',
    );
  }

  const tpl = baysicsReadyTemplate({
    ...(fs.existsSync(heroPath) ? { heroImageUrl: 'cid:hero-kitchen' } : {}),
    ...(fs.existsSync(ganeshPath) ? { ganeshImageUrl: 'cid:ganesh' } : {}),
  });

  for (const to of recipients) {
    const res = await sendEmail({
      to,
      subject: tpl.subject,
      html: tpl.html,
      text: 'Jai Shri Ganesh. baysics is ready.',
      attachments,
    });

    if (res.ok) {
      console.log(`✅ Sent to ${to} (messageId: ${res.messageId})`);
    } else {
      console.error(`❌ Failed for ${to}: ${res.error}`);
    }
  }

  process.exit(0);
}

main();
