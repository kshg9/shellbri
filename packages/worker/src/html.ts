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
    .error { background: #3a1d1d !important; border-color: #6b2c2c !important; }
  }
  .card {
    width: 100%;
    max-width: 520px;
    background: #fff;
    border: 1px solid #dfe3e8;
    border-radius: 12px;
    padding: 32px;
  }
  h1 { font-size: 1.35rem; margin: 0 0 16px; }
  p { margin: 0 0 12px; }
  a { color: #2563eb; }
  .muted { color: #5c6670; font-size: 0.9rem; }
  .error {
    border: 1px solid #e3b5b5;
    background: #fdeeee;
    border-radius: 8px;
    padding: 12px 14px;
    margin: 0 0 16px;
    font-size: 0.92rem;
  }
`;

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main class="card">
${body}
</main>
</body>
</html>`;
}

export function errorPage(
  title: string,
  message: string,
  status = 400,
  linkHref?: string,
  linkLabel?: string
): Response {
  const footer =
    linkHref !== undefined && linkLabel !== undefined
      ? `<p><a href="${escapeHtml(linkHref)}">${escapeHtml(linkLabel)}</a></p>`
      : `<p class="muted">Close this tab and start again from your app.</p>`;
  return htmlResponse(
    page(
      title,
      `<h1>${escapeHtml(title)}</h1>
       <p class="error">${escapeHtml(message)}</p>
       ${footer}`
    ),
    status
  );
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
