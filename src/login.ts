import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseNpsso, type Session } from "./auth.js";

const LIFETIME_MS = 10 * 60_000;
const MAX_BODY_BYTES = 4096;

interface Pending {
  server: Server;
  url: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

/** Serves a one-time page on 127.0.0.1, so the NPSSO token never passes through the chat. */
export class LoginFlow {
  private pending: Pending | undefined;

  constructor(private readonly session: Session) {}

  async begin(): Promise<{ url: string; expiresAt: number }> {
    if (this.pending) return { url: this.pending.url, expiresAt: this.pending.expiresAt };

    const path = `/login/${randomBytes(24).toString("base64url")}`;
    let origin = "";
    const server = createServer((req, res) => {
      this.handle(req, res, path, origin).catch(() => {
        if (!res.headersSent) send(res, 500, page("<p>Something went wrong. Reload and try again.</p>"));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Neither the page nor its timer should keep the process alive.
    server.unref();
    const timer = setTimeout(() => this.cancel(), LIFETIME_MS);
    timer.unref();
    this.pending = { server, url: origin + path, expiresAt: Date.now() + LIFETIME_MS, timer };
    return { url: this.pending.url, expiresAt: this.pending.expiresAt };
  }

  isPending(): boolean {
    return this.pending !== undefined;
  }

  cancel(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.server.close();
    this.pending.server.closeIdleConnections();
    this.pending = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, path: string, origin: string): Promise<void> {
    // The Host check blocks DNS rebinding; the random path keeps other local pages out.
    if (`http://${req.headers.host}` !== origin || req.url !== path) {
      return send(res, 404, page("<p>Not found.</p>"));
    }
    if (req.method === "GET") return send(res, 200, page(form()));
    if (req.method !== "POST") return send(res, 405, page("<p>Method not allowed.</p>"));
    if (req.headers.origin !== undefined && req.headers.origin !== origin) {
      return send(res, 403, page("<p>Request refused.</p>"));
    }

    const body = await readBody(req);
    if (body === null) return send(res, 413, page(form("That is too long to be an NPSSO token.")));
    let npsso: string;
    try {
      npsso = parseNpsso(new URLSearchParams(body).get("npsso") ?? "");
    } catch (error) {
      return send(res, 400, page(form((error as Error).message)));
    }
    try {
      await this.session.signIn(npsso);
    } catch {
      return send(res, 502, page(form("Sign-in failed. Get a fresh token and check your connection, then try again.")));
    }
    res.once("finish", () => this.cancel());
    send(res, 200, page("<p><strong>You're signed in.</strong> You can close this tab.</p>"));
  }
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  res.end(html);
}

/** `error` is always one of this file's or parseNpsso's fixed messages, never user input. */
function form(error?: string): string {
  return `${error ? `<p role="alert" class="error">${error}</p>` : ""}
<ol>
  <li>Sign in at <a href="https://www.playstation.com/" target="_blank" rel="noreferrer">playstation.com</a>.</li>
  <li>In the same browser, open <a href="https://ca.account.sony.com/api/v1/ssocookie" target="_blank" rel="noreferrer">Sony's token page</a>.</li>
  <li>Copy everything it shows and paste it here.</li>
</ol>
<form method="post">
  <label for="npsso">NPSSO token</label>
  <input id="npsso" name="npsso" type="password" autocomplete="off" required autofocus>
  <button>Sign in</button>
</form>
<p class="note">This page runs on your own computer. The token is sent only to Sony. Treat it like a password.</p>`;
}

function page(body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to PlayStation Network</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 10vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.5rem; }
  li { margin: .4rem 0; }
  label { display: block; font-weight: 600; margin: 1.5rem 0 .35rem; }
  input, button { font: inherit; padding: .6rem .75rem; box-sizing: border-box; }
  input { width: 100%; }
  button { margin-top: .75rem; }
  .error { border-left: 4px solid #c62828; padding-left: .75rem; }
  .note { font-size: .875rem; }
</style>
</head>
<body>
<h1>Sign in to PlayStation Network</h1>
${body}
</body>
</html>`;
}
