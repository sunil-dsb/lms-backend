import { renderBaysicsEmail, type BaseEmailOptions } from './base.template.ts';
import { stripHtml } from './helpers.ts';
import type { RenderedEmail } from './types.ts';

export function renderEmail(
  subject: string,
  options: BaseEmailOptions,
  text?: string,
): RenderedEmail {
  return {
    subject,
    html: renderBaysicsEmail(options),
    text: text ?? `${subject}\n\n${stripHtml(options.body)}`,
  };
}
