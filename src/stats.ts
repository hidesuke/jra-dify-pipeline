// 騎手・調教師の直近成績 JSON。
//
// 保存先は既存の CHECKSUM_SEED。キーは `stats:jockey_trainer:v1`。
// `checksum_seed:` では始まらないので、場ごとの seed を list する処理とは重ならない。
// 更新時に直前の値があれば `stats:jockey_trainer:v1:prev` へ退避する。

import {
  authorizeStatsRead,
  authorizeStatsWrite,
  type AccessExecutionContext,
  type PredictAuthEnv,
} from "./access.ts";

export const JOCKEY_TRAINER_STATS_KEY = "stats:jockey_trainer:v1";
export const JOCKEY_TRAINER_STATS_PREV_KEY = "stats:jockey_trainer:v1:prev";
export const JOCKEY_TRAINER_STATS_MAX_BYTES = 256 * 1024;

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SHRINK_TOLERANCE = 0.001;
const ISO8601 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface StatsKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface JockeyTrainerStatsEnv extends PredictAuthEnv {
  CHECKSUM_SEED?: StatsKv;
}

type Tier = "high" | "mid" | "low";

interface StatsEntry {
  name: string;
  starts: number;
  top3: number;
  place_rate: number;
  shrunk_rate: number;
  tier: Tier;
}

interface StatsDocument {
  schema_version: 1;
  updated_at: string;
  data_through: string;
  source: string;
  window: { days: number; min_starts: number; scope: string };
  shrinkage_k: number;
  prior_place_rate: number;
  tier_thresholds: { high: number; low: number };
  jockeys: Record<string, StatsEntry>;
  trainers: Record<string, StatsEntry>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function inUnitInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** タイムゾーン付き ISO8601 を UTC ミリ秒へ。暦として存在しない日は null。 */
function parseIso8601(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = ISO8601.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day ||
    wall.getUTCHours() !== hour ||
    wall.getUTCMinutes() !== minute ||
    wall.getUTCSeconds() !== second
  ) {
    return null;
  }
  let offsetMs = 0;
  const tz = match[8];
  if (tz !== "Z") {
    const sign = tz.startsWith("-") ? -1 : 1;
    const tzHour = Number(tz.slice(1, 3));
    const tzMinute = Number(tz.slice(4, 6));
    if (tzHour > 23 || tzMinute > 59) return null;
    offsetMs = sign * (tzHour * 60 + tzMinute) * 60_000;
  }
  let ms = wall.getTime() - offsetMs;
  const fraction = match[7];
  if (fraction) {
    const millis = Number(fraction.slice(1, 4).padEnd(3, "0"));
    if (!Number.isFinite(millis)) return null;
    ms += millis;
  }
  return ms;
}

/** `YYYY-MM-DD` をその日の 00:00:00Z として解釈する。存在しない日は null。 */
function parseYmd(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = YMD.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.getTime();
}

function beyondOneDay(ms: number, now: number): boolean {
  return ms > now + ONE_DAY_MS;
}

function jsonResponse(data: unknown, status = 200, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers });
}

function invalid(message: string): Response {
  return jsonResponse({ error: "invalid", message }, 400);
}

function isJsonContentType(header: string | null): boolean {
  if (!header) return false;
  const media = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return media === "application/json";
}

function headerSafe(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return null;
  if (/[\u0000-\u001F\u007F]/.test(value)) return null;
  return value;
}

function countRecords(
  label: "jockeys" | "trainers",
  value: unknown,
  min: number,
  max: number
): string | null {
  if (!isPlainObject(value)) {
    return `${label} は ${min} 件以上 ${max} 件以下のオブジェクトである必要があります`;
  }
  const keys = Object.keys(value);
  if (keys.length < min || keys.length > max) {
    return `${label} は ${min} 件以上 ${max} 件以下のオブジェクトである必要があります`;
  }
  if (keys.some((key) => key.trim() === "")) return `${label} に空のキーがあります`;
  return null;
}

function validateEntry(
  label: "jockeys" | "trainers",
  key: string,
  entry: unknown,
  minStarts: number,
  shrinkageK: number,
  prior: number
): string | null {
  const where = `${label}.${key}`;
  if (!isPlainObject(entry)) return `${where} はオブジェクトである必要があります`;
  if (!nonEmptyString(entry.name)) return `${where}.name は空でない文字列である必要があります`;
  const starts = entry.starts;
  if (typeof starts !== "number" || !Number.isInteger(starts) || starts < minStarts) {
    return `${where}.starts は window.min_starts 以上の整数である必要があります`;
  }
  const top3 = entry.top3;
  if (typeof top3 !== "number" || !Number.isInteger(top3) || top3 < 0 || top3 > starts) {
    return `${where}.top3 は 0 以上 starts 以下の整数である必要があります`;
  }
  if (!inUnitInterval(entry.place_rate)) {
    return `${where}.place_rate は 0 以上 1 以下である必要があります`;
  }
  const shrunk = entry.shrunk_rate;
  if (!inUnitInterval(shrunk)) {
    return `${where}.shrunk_rate は 0 以上 1 以下である必要があります`;
  }
  const expected = (top3 + shrinkageK * prior) / (starts + shrinkageK);
  if (Math.abs(shrunk - expected) > SHRINK_TOLERANCE + 1e-9) {
    return `${where}.shrunk_rate が計算値と 0.001 を超えてずれています`;
  }
  if (entry.tier !== "high" && entry.tier !== "mid" && entry.tier !== "low") {
    return `${where}.tier は high、mid、low のいずれかである必要があります`;
  }
  return null;
}

function validateEntries(
  label: "jockeys" | "trainers",
  records: Record<string, unknown>,
  minStarts: number,
  shrinkageK: number,
  prior: number
): string | null {
  for (const [key, entry] of Object.entries(records)) {
    const message = validateEntry(label, key, entry, minStarts, shrinkageK, prior);
    if (message) return message;
  }
  return null;
}

/** 違反時は日本語の理由。now より 1 日を超える未来の時刻・日付は拒否する。 */
function validateJockeyTrainerStats(value: unknown, now = Date.now()): string | null {
  if (!isPlainObject(value)) return "JSON はオブジェクトである必要があります";
  if (value.schema_version !== 1) return "schema_version は 1 である必要があります";

  const updatedAt = parseIso8601(value.updated_at);
  if (updatedAt === null) return "updated_at はタイムゾーン付きの ISO8601 日時である必要があります";
  if (beyondOneDay(updatedAt, now)) return "updated_at が現在時刻の 1 日より先です";

  const dataThrough = parseYmd(value.data_through);
  if (dataThrough === null) return "data_through は YYYY-MM-DD 形式の実在する日付である必要があります";
  if (beyondOneDay(dataThrough, now)) return "data_through が現在時刻の 1 日より先です";

  if (!nonEmptyString(value.source)) return "source は空でない文字列である必要があります";
  if (!isPlainObject(value.window)) return "window はオブジェクトである必要があります";
  const days = value.window.days;
  const minStarts = value.window.min_starts;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1) {
    return "window.days は正の整数である必要があります";
  }
  if (typeof minStarts !== "number" || !Number.isInteger(minStarts) || minStarts < 1) {
    return "window.min_starts は 1 以上の整数である必要があります";
  }
  if (!nonEmptyString(value.window.scope)) return "window.scope は空でない文字列である必要があります";
  if (typeof value.shrinkage_k !== "number" || !Number.isFinite(value.shrinkage_k) || value.shrinkage_k <= 0) {
    return "shrinkage_k は 0 より大きい数である必要があります";
  }
  if (!inUnitInterval(value.prior_place_rate)) {
    return "prior_place_rate は 0 以上 1 以下である必要があります";
  }
  if (!isPlainObject(value.tier_thresholds)) return "tier_thresholds はオブジェクトである必要があります";
  const { high, low } = value.tier_thresholds;
  if (!inUnitInterval(high) || !inUnitInterval(low) || low >= high) {
    return "tier_thresholds.low と tier_thresholds.high は 0 以上 1 以下、かつ low < high である必要があります";
  }

  const jockeyError = countRecords("jockeys", value.jockeys, 100, 400);
  if (jockeyError) return jockeyError;
  const trainerError = countRecords("trainers", value.trainers, 100, 500);
  if (trainerError) return trainerError;

  const shrinkageK = value.shrinkage_k;
  const prior = value.prior_place_rate;
  const jockeys = value.jockeys as Record<string, unknown>;
  const trainers = value.trainers as Record<string, unknown>;
  return (
    validateEntries("jockeys", jockeys, minStarts, shrinkageK, prior) ??
    validateEntries("trainers", trainers, minStarts, shrinkageK, prior)
  );
}

async function readBoundedText(req: Request): Promise<{ text: string } | { response: Response }> {
  const declared = req.headers.get("Content-Length");
  if (declared != null && /^\d+$/.test(declared.trim())) {
    if (Number(declared) > JOCKEY_TRAINER_STATS_MAX_BYTES) {
      await req.body?.cancel().catch(() => undefined);
      return { response: payloadTooLarge() };
    }
  }
  if (!req.body) return { text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > JOCKEY_TRAINER_STATS_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { response: payloadTooLarge() };
      }
      chunks.push(value);
    }
  } catch {
    return { response: invalid("リクエストボディを読めません") };
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf) };
  } catch {
    return { response: invalid("ボディは UTF-8 である必要があります") };
  }
}

function payloadTooLarge(): Response {
  return jsonResponse(
    { error: "payload_too_large", message: "リクエストボディは 256KB 以下にしてください" },
    413
  );
}

function storedUpdatedAt(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { updated_at?: unknown };
    return typeof parsed?.updated_at === "string" ? parsed.updated_at : null;
  } catch {
    return null;
  }
}

function corruptStored(): Response {
  return jsonResponse(
    { error: "corrupt_json", message: "保存済みの成績 JSON を読めません" },
    502
  );
}

function readResponse(raw: string, method: string): Response {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return corruptStored();
  }
  if (!isPlainObject(parsed)) return corruptStored();
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, max-age=300",
  });
  const updatedAt = headerSafe(parsed.updated_at);
  if (updatedAt) headers.set("X-Stats-Updated-At", updatedAt);
  return new Response(method === "HEAD" ? null : raw, { status: 200, headers });
}

async function readStats(req: Request, kv: StatsKv | undefined): Promise<Response> {
  if (!kv) {
    return jsonResponse(
      { error: "kv_unavailable", message: "CHECKSUM_SEED KV が無いため成績を配信できません" },
      503
    );
  }
  let raw: string | null;
  try {
    raw = await kv.get(JOCKEY_TRAINER_STATS_KEY);
  } catch (error) {
    console.error("Failed to read jockey trainer stats", error);
    return corruptStored();
  }
  if (raw == null) {
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return new Response(req.method === "HEAD" ? null : JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers,
    });
  }
  return readResponse(raw, req.method);
}

async function writeStats(req: Request, kv: StatsKv | undefined): Promise<Response> {
  if (!isJsonContentType(req.headers.get("Content-Type"))) {
    return jsonResponse(
      { error: "unsupported_media_type", message: "Content-Type は application/json のみ受け付けます" },
      415
    );
  }
  const body = await readBoundedText(req);
  if ("response" in body) return body.response;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return invalid("JSON として解釈できません");
  }
  const now = Date.now();
  const message = validateJockeyTrainerStats(parsed, now);
  if (message) return invalid(message);
  if (!kv) {
    return jsonResponse(
      { error: "kv_unavailable", message: "CHECKSUM_SEED KV が無いため成績を保存できません" },
      503
    );
  }
  const doc = parsed as StatsDocument;

  let existing: string | null;
  try {
    existing = await kv.get(JOCKEY_TRAINER_STATS_KEY);
  } catch (error) {
    console.error("Failed to read jockey trainer stats before write", error);
    return corruptStored();
  }

  const previousUpdatedAt = storedUpdatedAt(existing);
  const force = new URL(req.url).searchParams.get("force") === "1";
  const incomingMs = parseIso8601(doc.updated_at);
  const storedMs = parseIso8601(previousUpdatedAt);
  if (incomingMs != null && storedMs != null && incomingMs < storedMs && !force) {
    return jsonResponse(
      {
        error: "conflict",
        message: "保存済みの updated_at より古いため更新しません。上書きするときは ?force=1 を付けてください",
        stored_updated_at: previousUpdatedAt,
      },
      409
    );
  }

  try {
    if (existing != null) await kv.put(JOCKEY_TRAINER_STATS_PREV_KEY, existing);
    await kv.put(JOCKEY_TRAINER_STATS_KEY, body.text);
  } catch (error) {
    console.error("Failed to store jockey trainer stats", error);
    return jsonResponse(
      { error: "store_failed", message: "成績を保存できませんでした" },
      502
    );
  }

  const bytes = new TextEncoder().encode(body.text).byteLength;
  const jockeys = Object.keys(doc.jockeys).length;
  const trainers = Object.keys(doc.trainers).length;
  console.log(
    `Stored jockey trainer stats bytes=${bytes} jockeys=${jockeys} trainers=${trainers} updated_at=${doc.updated_at}`
  );
  return jsonResponse({
    ok: true,
    bytes,
    jockeys,
    trainers,
    updated_at: doc.updated_at,
    previous_updated_at: previousUpdatedAt,
  });
}

/**
 * `GET` / `HEAD` はフル権限または読み取り専用トークン。
 * `POST` はフル権限のみ。それ以外のメソッドは 405。
 */
export async function handleJockeyTrainerStats(
  req: Request,
  env: JockeyTrainerStatsEnv,
  ctx: AccessExecutionContext
): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return jsonResponse(
      { error: "method_not_allowed", message: "GET、HEAD、POST のみ受け付けます" },
      405,
      { Allow: "GET, HEAD, POST" }
    );
  }
  if (method === "POST") {
    const denied = await authorizeStatsWrite(req, env, ctx);
    if (denied) return denied;
    return writeStats(req, env.CHECKSUM_SEED);
  }
  const denied = await authorizeStatsRead(req, env, ctx);
  if (denied) return denied;
  return readStats(req, env.CHECKSUM_SEED);
}
