import { escapeHtml } from '../helpers.ts';
import { renderEmail } from '../render.ts';

/**
 * OTP digits in the same beige boxes as the sign-in code email.
 *
 * `user-select: all` makes a single click select the whole code, which is the
 * closest thing to a "copy" button that actually works in mail clients. They
 * strip JavaScript, so an inline clipboard handler can never run there.
 */
function codeBoxesHtml(code: string): string {
  const digits = code.trim().split('').slice(0, 8);
  // Single text run (no whitespace between the spans) so copying the selection
  // yields "611842", not tab-separated table cells like "6\t\t1\t\t1…".
  const boxes = digits
    .map(
      (digit, index) =>
        `<span style="display:inline-block;width:44px;height:52px;line-height:52px;text-align:center;background:#f0e7d7;border-radius:10px;font-family:Inter,Helvetica,Arial,sans-serif;font-size:22px;font-weight:600;color:#370808;${index < digits.length - 1 ? 'margin-right:8px;' : ''}">${escapeHtml(digit)}</span>`,
    )
    .join('');

  return `<span style="display:block;margin:20px 0 8px;cursor:text;user-select:all;-webkit-user-select:all;-moz-user-select:all;-ms-user-select:all;">${boxes}</span>`;
}

export function passwordResetTemplate(params: { otp: string }) {
  return renderEmail(
    'Your Password Reset Code',
    {
      badge: 'Password reset',
      headline: 'Your password reset code',
      body: `
        ${codeBoxesHtml(params.otp)}
  
        <span style="font-size:14px;color:#5b3a35;">
          This code expires in 10 minutes. If you didn't ask for it, you can ignore this email.
        </span>
      `,
    },
    `Your password reset code is ${params.otp} .It expires in 10 minutes. If you didn't ask for it, you can ignore this email.`,
  );
}
