import { verifySmtpConnection, sendEmail } from '../src/shared/utils/EmailClient.ts';
import { courseAssignedTemplate } from '../src/templates/emails/course.templates.ts';
import config from '../src/config/env.ts';

async function main() {
  const to = process.argv[2] || config.smtp.user;
  if (!to) {
    console.error('Usage: pnpm mail:test <recipient-email>');
    process.exit(1);
  }

  console.log(`Testing SMTP (${config.smtp.host}:${config.smtp.port}) as ${config.smtp.user}...`);
  const ok = await verifySmtpConnection();
  if (!ok) {
    console.error('❌ SMTP connection failed');
    process.exit(1);
  }
  console.log('✅ SMTP connected');

  const tpl = courseAssignedTemplate({
    firstName: 'Payal',
    courseTitle: 'Kitchen Food Safety & Hygiene',
    dueDate: 'Dec 10, 2026',
    courseUrl: `${config.frontendBaseUrl}/courses`,
  });

  const res = await sendEmail({
    to,
    subject: tpl.subject,
    html: tpl.html,
    text: 'New course assigned: Kitchen Food Safety & Hygiene',
  });

  if (res.ok) {
    console.log(`✅ Email sent to ${to} (messageId: ${res.messageId})`);
  } else {
    console.error(`❌ Failed to send email: ${res.error}`);
    process.exit(1);
  }

  process.exit(0);
}

main();
