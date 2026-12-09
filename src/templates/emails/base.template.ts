export interface BaseEmailOptions {
  badge?: string;
  headerRightImageUrl?: string;
  headerRightImageAlt?: string;
  heroImageUrl?: string;
  heroImageAlt?: string;
  headline: string;
  body: string;
  details?: Array<{ label: string; title: string; subtitle?: string }>;
  ctaLabel?: string;
  ctaUrl?: string;
  secondaryCtaLabel?: string;
  secondaryCtaUrl?: string;
  tipTitle?: string;
  tipBody?: string;
  tipImageUrl?: string;
  signatureName?: string;
  signatureTitle?: string;
  signatureAvatarUrl?: string;
  footerNote?: string;
}

/**
 * Shared Baysics-branded email layout (email-client safe inline styles).
 * Matches the Baysics design language: warm paper (#fbf7ef), beige (#f0e7d7),
 * maroon (#370808 / #5b3a35), and tomato-red pill CTA (#d4472a).
 */
export function renderBaysicsEmail(opts: BaseEmailOptions): string {
  const detailsHtml =
    opts.details && opts.details.length > 0
      ? `
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin-top:24px;background:#ffffff;border:1px solid rgba(55,8,8,0.14);border-radius:16px;border-collapse:separate;overflow:hidden;">
        ${opts.details
          .map(
            (item, idx) => `
          <tr>
            <td style="padding:16px 20px;${idx > 0 ? 'border-top:1px solid rgba(55,8,8,0.14);' : ''}">
              <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
                <tr>
                  <td width="76" valign="top" style="font-family:Georgia,serif;font-size:18px;color:#d4472a;line-height:1.2;padding-right:12px;">
                    ${item.label}
                  </td>
                  <td valign="top">
                    <div style="font-family:Inter,Helvetica,Arial,sans-serif;font-size:15px;font-weight:600;color:#370808;line-height:1.3;">
                      ${item.title}
                    </div>
                    ${
                      item.subtitle
                        ? `<div style="font-family:Inter,Helvetica,Arial,sans-serif;font-size:13px;color:#5b3a35;line-height:1.45;margin-top:3px;">${item.subtitle}</div>`
                        : ''
                    }
                  </td>
                </tr>
              </table>
            </td>
          </tr>`,
          )
          .join('')}
      </table>`
      : '';

  const ctaHtml =
    opts.ctaLabel && opts.ctaUrl
      ? `
      <div style="margin-top:26px;">
        <a href="${opts.ctaUrl}" style="display:inline-block;padding:13px 24px;background-color:#d4472a;color:#ffffff;font-family:Inter,Helvetica,Arial,sans-serif;font-size:15px;font-weight:500;text-decoration:none;border-radius:999px;">
          ${opts.ctaLabel} &rarr;
        </a>
        ${
          opts.secondaryCtaLabel && opts.secondaryCtaUrl
            ? `<a href="${opts.secondaryCtaUrl}" style="display:inline-block;margin-left:10px;padding:12px 22px;border:1px solid #370808;color:#370808;font-family:Inter,Helvetica,Arial,sans-serif;font-size:15px;font-weight:400;text-decoration:none;border-radius:999px;">${opts.secondaryCtaLabel}</a>`
            : ''
        }
      </div>`
      : '';

  const tipHtml =
    opts.tipTitle || opts.tipBody
      ? `
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin-top:26px;background-color:#f0e7d7;border-radius:16px;">
        <tr>
          <td style="padding:18px 22px;" valign="middle">
            ${
              opts.tipTitle
                ? `<div style="font-family:Georgia,serif;font-size:18px;color:#370808;margin-bottom:4px;">${opts.tipTitle}</div>`
                : ''
            }
            ${
              opts.tipBody
                ? `<div style="font-family:Inter,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#5b3a35;">${opts.tipBody}</div>`
                : ''
            }
          </td>
          ${
            opts.tipImageUrl
              ? `<td width="88" align="right" valign="middle" style="padding:12px 18px 12px 0;"><img src="${opts.tipImageUrl}" alt="" width="72" style="display:block;border:0;" /></td>`
              : ''
          }
        </tr>
      </table>`
      : '';

  const signatureHtml = opts.signatureName
    ? `
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin-top:26px;">
        <tr>
          ${
            opts.signatureAvatarUrl
              ? `<td width="56" valign="middle"><img src="${opts.signatureAvatarUrl}" alt="" width="44" height="44" style="display:block;border-radius:50%;object-fit:cover;" /></td>`
              : ''
          }
          <td valign="middle" style="font-family:Inter,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.4;color:#370808;">
            Talk soon,<br/>${opts.signatureName}
            ${
              opts.signatureTitle
                ? `<div style="font-size:13px;color:#5b3a35;">${opts.signatureTitle}</div>`
                : ''
            }
          </td>
        </tr>
      </table>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    @media only screen and (max-width: 480px) {
      .em-outer { padding: 12px 6px !important; }
      .em-pad { padding-left: 20px !important; padding-right: 20px !important; }
      .em-title { font-size: 26px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f0e7d7;font-family:Inter,Helvetica,Arial,sans-serif;color:#370808;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background-color:#f0e7d7;padding:32px 16px;">
    <tr>
      <td class="em-outer" align="center">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;background-color:#fbf7ef;border-radius:20px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td class="em-pad" style="padding:28px 36px 0;">
              <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
                <tr>
                  <td style="font-family:Georgia,serif;font-size:26px;font-weight:400;color:#370808;line-height:1;">
                    <span style="display:inline-block;width:32px;height:32px;border-radius:8px;background:#370808;color:#fbf7ef;font-size:20px;line-height:32px;text-align:center;vertical-align:middle;margin-right:8px;">b.</span><span style="vertical-align:middle;">baysics.</span>
                  </td>
                  <td align="right" style="font-family:Inter,Helvetica,Arial,sans-serif;font-size:12px;color:#5b3a35;">
                    ${
                      opts.headerRightImageUrl
                        ? `<img src="${opts.headerRightImageUrl}" alt="${opts.headerRightImageAlt ?? ''}" width="40" style="display:block;width:40px;height:auto;border:0;" />`
                        : (opts.badge ?? 'Baysics LMS')
                    }
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Hero Image (optional) -->
          ${
            opts.heroImageUrl
              ? `<tr>
            <td style="padding:20px 20px 0;">
              <img src="${opts.heroImageUrl}" alt="${opts.heroImageAlt ?? ''}" width="560" style="display:block;width:100%;max-height:240px;object-fit:cover;border-radius:16px;border:0;" />
            </td>
          </tr>`
              : ''
          }

          <!-- Body -->
          <tr>
            <td class="em-pad" style="padding:28px 36px 32px;">
              <h1 class="em-title" style="margin:0;font-family:Georgia,serif;font-weight:400;font-size:32px;line-height:1.12;letter-spacing:-0.01em;color:#370808;">
                ${opts.headline}
              </h1>
              <p style="margin:16px 0 0;font-family:Inter,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#5b3a35;">
                ${opts.body}
              </p>
              ${detailsHtml}
              ${ctaHtml}
              ${tipHtml}
              ${signatureHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td class="em-pad" style="border-top:1px solid rgba(55,8,8,0.14);padding:22px 36px 26px;font-family:Inter,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.6;color:#5b3a35;">
              <div style="font-family:Georgia,serif;font-size:20px;color:#370808;margin-bottom:4px;">baysics.</div>
              <div>${opts.footerNote ?? 'Recipes, procedures, training and shifts for restaurant crews.'}</div>
              <div style="margin-top:6px;color:#8a7a74;">Sent by Baysics LMS · support@baysics.app</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
