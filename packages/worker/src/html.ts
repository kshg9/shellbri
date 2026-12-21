export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

const STYLES = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 40px 24px;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    line-height: 1.5;
    background: #f5f6f8;
    color: #1b1f24;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #14171a; color: #e6e8eb; }
    .card { background: #1e2328 !important; border-color: #2f363d !important; }
    .muted { color: #9aa4ae !important; }
    .button, button { background: #2d5bd7 !important; color: #fff !important; }
    button.secondary, a.secondary { background: #2a3036 !important; color: #e6e8eb !important; }
    button.danger { background: #a33a31 !important; }
    .notice { background: #2a2214 !important; border-color: #5c4a1f !important; }
    .error { background: #3a1d1d !important; border-color: #6b2c2c !important; }
    code, .code-block { background: #2a3036 !important; }
    .device { border-color: #2f363d !important; }
    .badge { background: #2a3036 !important; color: #9aa4ae !important; }
    .badge.online { background: #1c3a26 !important; color: #5fce8a !important; }
  }
  .card {
    width: 100%;
    max-width: 520px;
    background: #fff;
    border: 1px solid #dfe3e8;
    border-radius: 12px;
    padding: 32px;
  }
  .card.wide { max-width: 820px; }
  h1 { font-size: 1.35rem; margin: 0 0 16px; }
  h2 { font-size: 1rem; margin: 24px 0 8px; }
  h3 { font-size: 0.98rem; margin: 0 0 4px; }
  p { margin: 0 0 12px; }
  a { color: #2563eb; }
  .header { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; }
  .header h1 { margin: 0; }
  .muted { color: #5c6670; font-size: 0.9rem; }
  .button, button {
    display: inline-block;
    width: 100%;
    padding: 10px 16px;
    margin: 8px 0 0;
    border: 0;
    border-radius: 8px;
    background: #2563eb;
    color: #fff;
    font: inherit;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
  }
  button.secondary, a.secondary { background: #e9ecf0; color: #1b1f24; }
  button.danger { background: #c0392b; }
  button.small, .button.small { width: auto; padding: 6px 12px; font-size: 0.85rem; margin: 0; }
  .row { display: flex; gap: 12px; }
  .row > * { flex: 1; }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .inline-form { display: inline; margin: 0; }
  .notice, .error {
    border: 1px solid #e6d9a8;
    background: #fff9e6;
    border-radius: 8px;
    padding: 12px 14px;
    margin: 0 0 16px;
    font-size: 0.92rem;
  }
  .error { border-color: #e3b5b5; background: #fdeeee; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.88em;
    background: #eef1f4;
    padding: 1px 5px;
    border-radius: 4px;
  }
  .code-block {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.88rem;
    background: #eef1f4;
    padding: 10px 12px;
    border-radius: 8px;
    word-break: break-all;
    margin: 8px 0 16px;
  }
  .device-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 1.8rem;
    letter-spacing: 0.12em;
    font-weight: 700;
    text-align: center;
    margin: 16px 0;
  }
  .device {
    border: 1px solid #dfe3e8;
    border-radius: 10px;
    padding: 14px;
    margin: 10px 0;
    display: flex;
    justify-content: space-between;
    gap: 12px;
    align-items: flex-start;
  }
  .badge {
    display: inline-block;
    font-size: 0.78rem;
    padding: 2px 8px;
    border-radius: 999px;
    background: #e9ecf0;
    color: #5c6670;
  }
  .badge.online { background: #e3f6ea; color: #1b7a3d; }
  ul { padding-left: 20px; margin: 8px 0 16px; }
  li { margin: 4px 0; }
`;

export function page(title: string, body: string, wide = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main class="card${wide ? " wide" : ""}">
${body}
</main>
</body>
</html>`;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  // Must not be "no-referrer": browsers send Origin: null on form POSTs from
  // such pages, which breaks the same-origin check on approval/logout forms.
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

/** Wraps HTML in the page template and adds security headers. */
export function htmlResponse(
  html: string,
  status = 200,
  extraHeaders?: Headers
): Response {
  const headers = new Headers(extraHeaders);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  headers.set("Content-Type", "text/html; charset=utf-8");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(html, { status, headers });
}

export function textResponse(
  text: string,
  status = 200,
  extraHeaders?: Headers
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(text, { status, headers });
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Headers
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}

export function redirectResponse(
  location: string,
  extraHeaders?: Headers
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}
