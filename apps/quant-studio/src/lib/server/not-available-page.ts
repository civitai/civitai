const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string)
  );

// A signed-in user outside the rollout gets this page; signing in again as the same account can't help,
// so it offers the account chooser.
export function notAvailablePage(opts: { username?: string; switchUrl: string }) {
  const signedInAs = opts.username
    ? `\n  <p>Signed in as <strong>${escapeHtml(opts.username)}</strong></p>`
    : '';
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Quant Studio</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1a1b1e;
    color: #c1c2c5; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
  .card { max-width: 30rem; padding: 2.5rem; text-align: center; }
  h1 { color: #fff; font-size: 1.5rem; margin: 0 0 .5rem; }
  a { color: #4dabf7; }
</style></head>
<body><div class="card">
  <h1>Quant Studio isn't available yet</h1>
  <p>It is rolling out in stages. Check back soon.</p>${signedInAs}
  <p style="margin-top:1rem"><a href="${escapeHtml(
    opts.switchUrl
  )}">Switch account</a> · <a href="https://civitai.com/models">← Back to models</a></p>
</div></body></html>`,
    { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}
