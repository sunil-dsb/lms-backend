export function baysicsReadyTemplate(params?: {
  heroImageUrl?: string;
  logoImageUrl?: string;
  ganeshImageUrl?: string;
}) {
  const heroSrc = params?.heroImageUrl ?? 'cid:hero-kitchen';
  const ganeshSrc = params?.ganeshImageUrl ?? 'cid:ganesh';

  return {
    subject: 'Jai Shri Ganesh. baysics is ready.',
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jai Shri Ganesh. baysics is ready.</title>
<style>
  @media only screen and (max-width: 480px) {
    .em-outer { padding: 12px 6px !important; }
    .em-pad { padding-left: 20px !important; padding-right: 20px !important; }
    .em-title { font-size: 26px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f0e7d7;">
<div style="display:none;max-height:0;overflow:hidden;">Domain, website and product are done. One thing left: marketing.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f0e7d7;">
<tr><td class="em-outer" align="center" style="padding:32px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#fbf7ef;border-radius:16px;">

<tr><td style="padding:0;">
  <img src="${heroSrc}" width="600" alt="The kitchen team smiling, holding baysics on a phone and tablet" style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:16px 16px 0 0;">
</td></tr>

<tr><td class="em-pad" style="padding:26px 40px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td width="52" valign="middle" style="padding-right:14px;">
        <div style="width:48px;height:48px;border-radius:11px;background:#370808;color:#fbf7ef;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:48px;text-align:center;">b.</div>
      </td>
      <td class="em-title" valign="middle" style="font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:1.1;color:#370808;">baysics is ready.</td>
      <td width="68" valign="middle" align="right"><img src="${ganeshSrc}" width="64" alt="Shri Ganeshaya Namah" style="display:block;width:64px;height:auto;border:0;"></td>
    </tr>
  </table>
</td></tr>

<tr><td class="em-pad" style="padding:18px 40px 0;font-family:Helvetica,Arial,sans-serif;">
  <p style="margin:0;font-size:16px;line-height:1.6;color:#5b3a35;">Hi team,</p>
  <p style="margin:8px 0 0;font-size:16px;line-height:1.6;color:#5b3a35;">With God's blessings and your efforts, we've reached the day we've been working toward:</p>
</td></tr>

<tr><td class="em-pad" style="padding:14px 40px 0;font-family:Helvetica,Arial,sans-serif;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="font-size:15px;line-height:1.4;color:#370808;">
    <tr><td valign="top" style="padding:4px 10px 4px 0;color:#1d4a34;font-weight:700;">&#10003;</td><td style="padding:4px 0;"><b style="font-weight:600;">Domain set up</b> <span style="color:#5b3a35;">&middot; baysics.app is live</span></td></tr>
    <tr><td valign="top" style="padding:4px 10px 4px 0;color:#1d4a34;font-weight:700;">&#10003;</td><td style="padding:4px 0;"><b style="font-weight:600;">Website deployed</b> <span style="color:#5b3a35;">&middot; landing, pricing and demo pages</span></td></tr>
    <tr><td valign="top" style="padding:4px 10px 4px 0;color:#1d4a34;font-weight:700;">&#10003;</td><td style="padding:4px 0;"><b style="font-weight:600;">Features loading</b> <span style="color:#5b3a35;">&middot; procedures, training, manager home</span></td></tr>
  </table>
</td></tr>

<tr><td class="em-pad" style="padding:22px 40px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#370808;border-radius:12px;">
    <tr><td style="padding:18px 22px;font-family:Helvetica,Arial,sans-serif;">
      <p style="margin:0;font-size:13px;color:#f3a58f;">The one thing left</p>
      <p style="margin:6px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:24px;line-height:1.2;color:#fbf7ef;">Good marketing.</p>
      <p style="margin:10px 0 0;font-size:15px;line-height:1.55;color:#eadfd0;">A good product only succeeds when the right people hear about it. From today, our focus is getting baysics in front of restaurant owners and booking demos.</p>
    </td></tr>
  </table>
</td></tr>

<tr><td class="em-pad" style="padding:24px 40px 0;font-family:Helvetica,Arial,sans-serif;">
  <p style="margin:0;font-size:16px;line-height:1.6;color:#5b3a35;">We've attached a short PDF on what we're offering, so we all tell the same story when we talk about baysics.</p>
  <p style="margin:14px 0 0;font-size:16px;line-height:1.6;color:#5b3a35;">And thank you. Every screen, every fix and every late night went into this. It exists because of the effort each of you put in.</p>
  <p style="margin:14px 0 0;font-size:16px;line-height:1.6;color:#5b3a35;">Wishing all of us success from here.</p>
</td></tr>

<tr><td class="em-pad" style="padding:24px 40px 40px;font-family:Helvetica,Arial,sans-serif;">
  <p style="margin:0;font-size:15px;line-height:1.5;color:#5b3a35;">With gratitude,</p>
  <p style="margin:4px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:22px;color:#370808;">Team Designing Solutions</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`,
  };
}
