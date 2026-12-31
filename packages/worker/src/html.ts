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
  :root { color-scheme: dark; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 40px 24px;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.55;
    background: #09090b;
    color: #e5e1e4;
  }
  .card {
    width: 100%;
    max-width: 520px;
    background: #131315;
    border: 1px solid #2e2d32;
    border-radius: 6px;
    padding: 32px;
  }
  h1 { font-size: 1.35rem; margin: 0 0 16px; font-weight: 500; }
  p { margin: 0 0 12px; }
  a { color: #e5e1e4; }
  .muted { color: #919095; font-size: 0.9rem; }
  .error {
    border: 1px solid rgba(229, 225, 228, 0.3);
    background: rgba(229, 225, 228, 0.06);
    color: #e5e1e4;
    border-radius: 6px;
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

/** Same-origin check for browser form/API mutations. */
export function hasValidOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin !== null && origin === new URL(request.url).origin;
}

/** Parses a JSON object body, returning null for anything else. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}
