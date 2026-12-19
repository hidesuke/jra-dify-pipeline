export interface PredictAuthEnv {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAIL?: string;
  /**
   * 許可する Service Token 名（JWT の common_name）。カンマ区切り。
   * 未設定または空なら `grok-bot-api` だけ。値を書くとその一覧に置き換わる。
   * Vars でも Secret でもよい。Client Secret は入れない。
   */
  CF_ACCESS_ALLOWED_SERVICE_TOKENS?: string;
  /**
   * 許可する Service Token の Client ID。カンマ区切り。
   * 未設定または空なら Client ID では通さない（BASHIRA の ACCESS_CLIENT_ID_* が空のときと同じ）。
   * Client Secret は入れない。
   */
  CF_ACCESS_ALLOWED_CLIENT_IDS?: string;
  /**
   * `/stats/jockey-trainer` の GET/HEAD だけに使う読み取り専用 Service Token 名（JWT の common_name）。
   * カンマ区切り。未設定または空なら誰も読み取り専用では通さない。
   * フル権限の既定名（grok-bot-api）にはフォールバックしない。Client Secret は入れない。
   */
  CF_ACCESS_STATS_READ_SERVICE_TOKENS?: string;
  /**
   * `/stats/jockey-trainer` の GET/HEAD だけに使う読み取り専用 Service Token の Client ID。
   * カンマ区切り。未設定または空なら Client ID では通さない。Client Secret は入れない。
   */
  CF_ACCESS_STATS_READ_CLIENT_IDS?: string;
  PREDICT_SECRET?: string;
}

/** 未設定時に許可する Service Token 名。BASHIRA が common_name の grok をコード側の既定にしているのと同じ扱い。 */
export const DEFAULT_SERVICE_TOKEN_NAME = "grok-bot-api";

type AccessJwtIdentity = {
  email?: string;
  commonName?: string;
  sub?: string;
};

type RuntimeAccessIdentity = {
  email?: string;
  [key: string]: unknown;
};

export type AccessExecutionContext = {
  access?: {
    getIdentity?: () => Promise<RuntimeAccessIdentity | undefined>;
  };
};

function stringClaim(identity: { [key: string]: unknown }, key: string): string | undefined {
  const value = identity[key];
  return typeof value === "string" ? value : undefined;
}

function b64urlToBytes(input: string): Uint8Array {
  const pad = "=".repeat((4 - (input.length % 4)) % 4);
  const b64 = (input + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function emailAllowed(email: string | undefined, env: PredictAuthEnv): boolean {
  if (!email) return false;
  const allow = env.CF_ACCESS_ALLOWED_EMAIL?.trim().toLowerCase();
  if (!allow) return true;
  return email.toLowerCase() === allow;
}

/**
 * 未設定・空は既定のトークン名だけ。BASHIRA の Client ID が空でも common_name の grok は通る、の対応。
 * 非空のときはその一覧だけ（既定名は自動では足さない）。
 */
export function configuredServiceTokenNames(env: PredictAuthEnv): string[] {
  const raw = env.CF_ACCESS_ALLOWED_SERVICE_TOKENS;
  if (raw === undefined || raw.trim() === "") return [DEFAULT_SERVICE_TOKEN_NAME];
  return splitList(raw);
}

/** 未設定・空は空リスト。Client ID を設定するまで Client ID では一致させない。 */
export function configuredAccessClientIds(env: PredictAuthEnv): string[] {
  return splitList(env.CF_ACCESS_ALLOWED_CLIENT_IDS);
}

/**
 * 成績 GET 用。未設定・空・空白だけは空リスト。
 * フル権限と違い、空でも既定のトークン名は足さない。
 */
export function configuredStatsReadServiceTokens(env: PredictAuthEnv): string[] {
  return splitList(env.CF_ACCESS_STATS_READ_SERVICE_TOKENS);
}

/** 成績 GET 用の Client ID。未設定・空は空リスト。 */
export function configuredStatsReadClientIds(env: PredictAuthEnv): string[] {
  return splitList(env.CF_ACCESS_STATS_READ_CLIENT_IDS);
}

function listHas(value: string, list: string[], foldCase: boolean): boolean {
  const left = foldCase ? value.toLowerCase() : value;
  return list.some((item) => (foldCase ? item.toLowerCase() : item) === left);
}

/** 署名済みクレームが許可トークン名、または許可 Client ID と一致するか。 */
function claimAllowed(claim: string | undefined, env: PredictAuthEnv): boolean {
  const value = claim?.trim();
  if (!value) return false;
  if (listHas(value, configuredServiceTokenNames(env), true)) return true;
  return listHas(value, configuredAccessClientIds(env), false);
}

/**
 * BASHIRA の identifyCaller と同じく、CF-Access-Client-Id を設定済み Client ID と比較する。
 * common_name がある JWT はクレームだけで判断し、未許可の名前はヘッダーでは覆さない。
 */
function clientIdHeaderAllowed(req: Request, identity: AccessJwtIdentity, env: PredictAuthEnv): boolean {
  if (identity.commonName?.trim()) return false;
  const headerId = req.headers.get("CF-Access-Client-Id")?.trim() ?? "";
  if (!headerId) return false;
  return listHas(headerId, configuredAccessClientIds(env), false);
}

function serviceTokenAllowed(identity: AccessJwtIdentity, req: Request, env: PredictAuthEnv): boolean {
  const commonName = identity.commonName?.trim() ?? "";
  if (commonName) return claimAllowed(commonName, env);
  if (claimAllowed(identity.sub, env)) return true;
  return clientIdHeaderAllowed(req, identity, env);
}

/**
 * email がある JWT は従来どおりメールだけで判断する。
 * email が無いときだけ Service Token（common_name / Client ID）を見る。
 */
function accessIdentityAllowed(identity: AccessJwtIdentity, req: Request, env: PredictAuthEnv): boolean {
  if (identity.email) return emailAllowed(identity.email, env);
  return serviceTokenAllowed(identity, req, env);
}

function getAccessJwt(req: Request): string | null {
  const header = req.headers.get("Cf-Access-Jwt-Assertion");
  if (header) return header;
  const cookie = req.headers.get("Cookie") ?? "";
  const match = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** `/run` と `/seed`・`/kick` など Access アプリが複数あるときはカンマ区切り */
export function configuredAccessAuds(env: PredictAuthEnv): string[] {
  return (env.CF_ACCESS_AUD ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function audMatches(payloadAud: string | string[] | undefined, allowed: string[]): boolean {
  if (!payloadAud || allowed.length === 0) return false;
  const presented = Array.isArray(payloadAud) ? payloadAud : [payloadAud];
  return allowed.some((a) => presented.includes(a));
}

async function verifyAccessJwt(token: string, env: PredictAuthEnv): Promise<AccessJwtIdentity | null> {
  const team = env.CF_ACCESS_TEAM_DOMAIN?.replace(/\/$/, "");
  const allowedAuds = configuredAccessAuds(env);
  if (!team || allowedAuds.length === 0) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;

  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: string | string[];
    email?: string;
    exp?: number;
    iss?: string;
    sub?: string;
    common_name?: string;
  };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    return null;
  }

  if (header.alg !== "RS256") return null;
  if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) return null;

  if (!audMatches(payload.aud, allowedAuds)) return null;

  if (payload.iss && payload.iss.replace(/\/$/, "") !== team) return null;

  const certsRes = await fetch(`${team}/cdn-cgi/access/certs`);
  if (!certsRes.ok) return null;
  const certs = (await certsRes.json()) as { keys?: JsonWebKey[] };
  const jwk = certs.keys?.find((k) => (k as JsonWebKey & { kid?: string }).kid === header.kid);
  if (!jwk) return null;

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]) as BufferSource,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!ok) return null;
  return {
    email: typeof payload.email === "string" ? payload.email : undefined,
    commonName: typeof payload.common_name === "string" ? payload.common_name : undefined,
    sub: typeof payload.sub === "string" ? payload.sub : undefined
  };
}

function bearerToken(req: Request): string | null {
  const raw = req.headers.get("Authorization");
  if (!raw?.startsWith("Bearer ")) return null;
  return raw.slice("Bearer ".length).trim() || null;
}

export function predictAuthConfigured(env: PredictAuthEnv): boolean {
  const accessReady = Boolean(env.CF_ACCESS_TEAM_DOMAIN?.trim() && configuredAccessAuds(env).length > 0);
  const secretReady = Boolean(env.PREDICT_SECRET?.trim());
  return accessReady || secretReady;
}

/**
 * `/run`・`/kick`・`/verify`・`/seed`・`/concurrency`・`/notify/test` と `POST /stats/jockey-trainer` を通してよければ null。拒否なら Response。
 * Access 未設定のまま公開しない。
 * email が許可されていれば従来どおり通す。email が無い Service Token は、
 * 署名・AUD・有効期限・issuer を検証した JWT の common_name（トークン名または Client ID）が
 * フル権限の許可リストと一致するときだけ通す。
 * `CF_ACCESS_STATS_READ_*` はここでは見ない。読み取り専用トークンは通さない。
 */
export async function authorizePredict(
  req: Request,
  env: PredictAuthEnv,
  ctx: AccessExecutionContext
): Promise<Response | null> {
  try {
    const runtime = await ctx.access?.getIdentity?.();
    if (runtime?.email && emailAllowed(runtime.email, env)) {
      return null;
    }
    if (runtime && !runtime.email) {
      const commonName = stringClaim(runtime, "common_name")?.trim() ?? "";
      if (commonName) {
        if (claimAllowed(commonName, env)) return null;
      } else if (claimAllowed(stringClaim(runtime, "sub"), env)) {
        return null;
      }
    }
  } catch {
    // Access 未接続なら identity API は失敗しうる
  }

  const jwt = getAccessJwt(req);
  if (jwt && env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    const identity = await verifyAccessJwt(jwt, env);
    if (identity && accessIdentityAllowed(identity, req, env)) {
      return null;
    }
  }

  const secret = env.PREDICT_SECRET?.trim();
  const presented = bearerToken(req);
  if (secret && presented && presented === secret) {
    return null;
  }

  if (!predictAuthConfigured(env)) {
    return new Response(
      "予想の実行は未設定です。Cloudflare Access（CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD）か PREDICT_SECRET を入れてください。\n",
      { status: 503 }
    );
  }

  return new Response("Unauthorized\n", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" }
  });
}

/** 読み取り専用リスト（トークン名は大文字小文字を無視、Client ID は区別する）。 */
function statsReadClaimAllowed(claim: string | undefined, env: PredictAuthEnv): boolean {
  const value = claim?.trim();
  if (!value) return false;
  if (listHas(value, configuredStatsReadServiceTokens(env), true)) return true;
  return listHas(value, configuredStatsReadClientIds(env), false);
}

/**
 * common_name がある JWT はクレームだけで判断する。
 * 未許可の名前を CF-Access-Client-Id ヘッダーでは覆さない（フル権限と同じ）。
 */
function statsReadHeaderAllowed(req: Request, identity: AccessJwtIdentity, env: PredictAuthEnv): boolean {
  if (identity.commonName?.trim()) return false;
  const headerId = req.headers.get("CF-Access-Client-Id")?.trim() ?? "";
  if (!headerId) return false;
  return listHas(headerId, configuredStatsReadClientIds(env), false);
}

/** email 付き JWT はユーザー認可なので、読み取り専用サービストークンとしては扱わない。 */
function statsReadIdentityAllowed(identity: AccessJwtIdentity, req: Request, env: PredictAuthEnv): boolean {
  if (identity.email) return false;
  const commonName = identity.commonName?.trim() ?? "";
  if (commonName) return statsReadClaimAllowed(commonName, env);
  if (statsReadClaimAllowed(identity.sub, env)) return true;
  return statsReadHeaderAllowed(req, identity, env);
}

async function runtimeStatsReadAllowed(
  env: PredictAuthEnv,
  ctx: AccessExecutionContext
): Promise<boolean> {
  try {
    const runtime = await ctx.access?.getIdentity?.();
    if (!runtime || runtime.email) return false;
    const commonName = stringClaim(runtime, "common_name")?.trim() ?? "";
    if (commonName) return statsReadClaimAllowed(commonName, env);
    return statsReadClaimAllowed(stringClaim(runtime, "sub"), env);
  } catch {
    return false;
  }
}

/** 提示された資格情報が読み取り専用リストに一致する検証済み Service Token なら true。 */
async function presentedStatsReadToken(
  req: Request,
  env: PredictAuthEnv,
  ctx: AccessExecutionContext
): Promise<boolean> {
  if (await runtimeStatsReadAllowed(env, ctx)) return true;
  const jwt = getAccessJwt(req);
  if (!jwt || !env.CF_ACCESS_TEAM_DOMAIN?.trim() || configuredAccessAuds(env).length === 0) return false;
  try {
    const identity = await verifyAccessJwt(jwt, env);
    return Boolean(identity && statsReadIdentityAllowed(identity, req, env));
  } catch {
    return false;
  }
}

function statsReadForbidden(): Response {
  return new Response("読み取り専用トークンではこの操作はできません\n", {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

/**
 * `GET` / `HEAD /stats/jockey-trainer` 用。
 * フル権限（authorizePredict）か、読み取り専用 Service Token なら null。
 */
export async function authorizeStatsRead(
  req: Request,
  env: PredictAuthEnv,
  ctx: AccessExecutionContext
): Promise<Response | null> {
  const denied = await authorizePredict(req, env, ctx);
  if (denied === null) return null;
  if (denied.status === 401 && (await presentedStatsReadToken(req, env, ctx))) return null;
  return denied;
}

/**
 * `POST /stats/jockey-trainer` 用。フル権限だけ通す。
 * 読み取り専用トークンだけが一致したときは 403。それ以外は authorizePredict の応答（401 / 503）。
 */
export async function authorizeStatsWrite(
  req: Request,
  env: PredictAuthEnv,
  ctx: AccessExecutionContext
): Promise<Response | null> {
  const denied = await authorizePredict(req, env, ctx);
  if (denied === null) return null;
  if (denied.status === 401 && (await presentedStatsReadToken(req, env, ctx))) return statsReadForbidden();
  return denied;
}
