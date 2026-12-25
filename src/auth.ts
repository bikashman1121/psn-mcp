import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuthTokensResponse } from "psn-api";

export interface AuthApi {
  exchangeNpssoForAccessCode(npsso: string): Promise<string>;
  exchangeAccessCodeForAuthTokens(code: string): Promise<AuthTokensResponse>;
  exchangeRefreshTokenForAuthTokens(token: string): Promise<AuthTokensResponse>;
}

interface StoredTokens {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}

export class NotSignedInError extends Error {
  constructor(reason = "Not signed in to PlayStation Network.") {
    super(`${reason} Call psn_begin_login to sign in.`);
  }
}

/** Refresh this long before the access token really expires. */
const EXPIRY_MARGIN_MS = 60_000;

export function defaultDataDir(): string {
  return process.env.PSN_MCP_HOME || join(homedir(), ".config", "psn-mcp");
}

/** Accepts the bare token or the whole {"npsso":"..."} JSON that Sony's page shows. */
export function parseNpsso(input: string): string {
  let value = input.trim();
  if (value.startsWith("{")) {
    try {
      const parsed: unknown = (JSON.parse(value) as { npsso?: unknown }).npsso;
      value = typeof parsed === "string" ? parsed : "";
    } catch {
      value = "";
    }
  }
  // The token goes into a Cookie header, so only allow its known shape.
  if (!/^[A-Za-z0-9]{64}$/.test(value)) {
    throw new Error("That is not a valid NPSSO token. It should be 64 letters and digits.");
  }
  return value;
}

export class Session {
  private tokens: StoredTokens | null | undefined;
  private refreshing: Promise<string> | undefined;
  private readonly file: string;

  constructor(
    private readonly api: AuthApi,
    private readonly dir: string = defaultDataDir(),
  ) {
    this.file = join(dir, "tokens.json");
  }

  async signIn(npsso: string): Promise<void> {
    const code = await this.api.exchangeNpssoForAccessCode(npsso);
    const response = await this.api.exchangeAccessCodeForAuthTokens(code);
    await this.save(toStored(response, "Sony did not accept the sign-in. Get a fresh NPSSO token and try again."));
  }

  async signOut(): Promise<void> {
    this.tokens = null;
    await rm(this.file, { force: true });
  }

  async isSignedIn(): Promise<boolean> {
    const tokens = await this.load();
    return tokens !== null && tokens.refreshExpiresAt > Date.now();
  }

  async accessToken(): Promise<string> {
    const tokens = await this.load();
    if (!tokens) throw new NotSignedInError();
    if (tokens.accessExpiresAt - EXPIRY_MARGIN_MS > Date.now()) return tokens.accessToken;
    if (tokens.refreshExpiresAt <= Date.now()) {
      throw new NotSignedInError("The PlayStation Network session has expired.");
    }
    // Share one refresh between concurrent tool calls.
    this.refreshing ??= this.refresh(tokens).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async refresh(old: StoredTokens): Promise<string> {
    const response = await this.api.exchangeRefreshTokenForAuthTokens(old.refreshToken);
    // Someone signed out, or in again, while Sony was answering: do not overwrite that.
    if (this.tokens !== old) return this.accessTokenAfterChange();
    let next: StoredTokens;
    try {
      next = toStored(response, "");
    } catch {
      throw new NotSignedInError("Sony refused to renew the session.");
    }
    await this.save(next);
    return next.accessToken;
  }

  private accessTokenAfterChange(): string {
    if (!this.tokens) throw new NotSignedInError();
    return this.tokens.accessToken;
  }

  private async load(): Promise<StoredTokens | null> {
    if (this.tokens !== undefined) return this.tokens;
    let loaded: StoredTokens | null = null;
    try {
      const data = JSON.parse(await readFile(this.file, "utf8")) as StoredTokens;
      if (data?.accessToken && data.refreshToken && data.accessExpiresAt && data.refreshExpiresAt) loaded = data;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!missing && !(error instanceof SyntaxError)) throw error;
    }
    // A sign-in or sign-out may have finished while the file was being read.
    if (this.tokens === undefined) this.tokens = loaded;
    return this.tokens;
  }

  private async save(tokens: StoredTokens): Promise<void> {
    this.tokens = tokens;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(tokens), { mode: 0o600 });
    await rename(temp, this.file);
  }
}

/** psn-api does not check for OAuth errors: a refusal comes back with undefined tokens. */
function toStored(response: AuthTokensResponse, message: string): StoredTokens {
  if (!response.accessToken || !response.refreshToken || !response.expiresIn || !response.refreshTokenExpiresIn) {
    throw new Error(message);
  }
  const now = Date.now();
  return {
    accessToken: response.accessToken,
    accessExpiresAt: now + response.expiresIn * 1000,
    refreshToken: response.refreshToken,
    refreshExpiresAt: now + response.refreshTokenExpiresIn * 1000,
  };
}
