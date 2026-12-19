// 通知。
//
// レースの最終失敗と、一括投入の完了は Webhook（HTTP POST 1 回）。
// 途中ノードの異常は dify_error。最終失敗の race_failed も残す。
// 同じ試行で両方送るときは、dify_error を送り終えてから race_failed を送る。
// NOTIFY_WEBHOOK_URL が未設定のとき、最終失敗だけ従来のメールに戻す。
// dify_error のメールは無い。URL が無ければ送らない。
// 一括完了のメールは元々無いので、URL が無ければ送らない。
// 馬柱 URL の検証失敗は seed 補正用のメールのまま（Webhook には載せない）。
//
// シークレットは NOTIFY_WEBHOOK_URL と NOTIFY_WEBHOOK_KEY。
// キーは値だけを入れ、ここで Authorization: Bearer を付ける。
// ヘッダー名は平文の NOTIFY_WEBHOOK_KEY_HEADER（未設定なら Authorization）。
// dify_error の量は平文の NOTIFY_DIFY_ERROR_MODE（all / final_only / off）。
// 通知の失敗は投げない。ack や再試行回数は変えない。待ちは約 10 秒。

import type { DifyNodeError } from "./dify.ts";
import {
  claimDailyBillingAlert,
  classifyDifyErrorCategory,
  isDifyErrorCategory,
  type BillingKv,
  type DifyAttemptDecision,
  type DifyErrorCategory,
  type DifyNotifyOutcome,
} from "./difyError.ts";
import type { RaceUrlCheck } from "./verifyRaceUrl";

/** Workers の send_email バインディング（Email Service） */
export interface SendEmailBinding {
  send(message: {
    to: string | string[];
    from: string;
    subject: string;
    text?: string;
    html?: string;
  }): Promise<{ messageId?: string } | void>;
}

export interface NotifyEnv {
  /** wrangler.jsonc の send_email バインディング */
  EMAIL?: SendEmailBinding;
  /** 通知先。未設定時は CF_ACCESS_ALLOWED_EMAIL（いずれも Email Routing で Verify 済みであること） */
  NOTIFY_EMAIL?: string;
  CF_ACCESS_ALLOWED_EMAIL?: string;
  /** From。koumeinowana.info 上のアドレス。例: noreply@koumeinowana.info */
  NOTIFY_FROM?: string;
  /** 未設定または空白なら Webhook は送らない */
  NOTIFY_WEBHOOK_URL?: string;
  /** 未設定なら認証ヘッダーを付けない。値だけ（Bearer は Worker が付ける） */
  NOTIFY_WEBHOOK_KEY?: string;
  /** 平文のヘッダー名。未設定なら Authorization */
  NOTIFY_WEBHOOK_KEY_HEADER?: string;
  /** 平文。all（既定）/ final_only / off。dify_error だけを絞る */
  NOTIFY_DIFY_ERROR_MODE?: string;
  /** 課金切れ通知を開催日で 1 件に抑える。既存の CHECKSUM_SEED */
  CHECKSUM_SEED?: BillingKv;
}

/** 通知の POST を待つ上限。超えたら握って捨てる。 */
export const NOTIFY_TIMEOUT_MS = 10_000;
/** Webhook 本文の error はここまで。 */
export const NOTIFY_ERROR_MAX_CHARS = 240;

const DEFAULT_FROM = "noreply@koumeinowana.info";
const PIPELINE = "jra-dify-pipeline";

export function resolveNotifyTo(env: NotifyEnv): string | null {
  const to = (env.NOTIFY_EMAIL ?? env.CF_ACCESS_ALLOWED_EMAIL)?.trim();
  return to || null;
}

export function resolveNotifyFrom(env: NotifyEnv): string {
  return env.NOTIFY_FROM?.trim() || DEFAULT_FROM;
}

export function notifyConfigured(env: NotifyEnv): boolean {
  return Boolean(env.EMAIL && resolveNotifyTo(env));
}

export function webhookConfigured(env: NotifyEnv): boolean {
  return Boolean(env.NOTIFY_WEBHOOK_URL?.trim());
}

/** ISO 時刻を日本時間の `YYYY-MM-DDTHH:mm:ss+09:00` にする。 */
export function formatJst(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}+09:00`;
}

export function formatJstNow(now: Date): string {
  return formatJst(now.toISOString()) ?? now.toISOString();
}

export function shortError(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= NOTIFY_ERROR_MAX_CHARS) return flat;
  return `${flat.slice(0, NOTIFY_ERROR_MAX_CHARS - 3)}...`;
}

/** `HTTP 500` または `status=500` があればその数値。無ければ null。 */
export function httpStatusOfDetail(detail: string): number | null {
  const http = /\bHTTP\s+(\d{3})\b/.exec(detail);
  if (http) return Number(http[1]);
  const status = /\bstatus=(\d{3})\b/.exec(detail);
  if (status) return Number(status[1]);
  return null;
}

/** bashira の race_id / race_key と同じ `YYYYMMDD-場コード2桁-レース番号2桁`。 */
export function raceKeyOf(targetDate: string, venueCode: string, raceNo: number): string {
  const compact = targetDate.replaceAll("-", "");
  const venue = venueCode.padStart(2, "0");
  const race = String(raceNo).padStart(2, "0");
  return `${compact}-${venue}-${race}`;
}

/** race_key の日付を `YYYY-MM-DD` にする。読めなければ空。 */
export function dateFromRaceKey(raceKey: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(raceKey);
  if (!match) return "";
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function jobsPathOf(targetDate: string, venueCode: string, raceNo: number): string {
  const venue = venueCode.padStart(2, "0");
  const params = `date=${encodeURIComponent(targetDate)}&venue=${encodeURIComponent(venue)}&race=${encodeURIComponent(String(raceNo))}`;
  return `/run?${params}`;
}

export interface RaceFailedInput {
  targetDate: string;
  venueCode: string;
  raceNo: number;
  attempts: number;
  detail: string;
  workflowRunId?: string;
  occurredAt?: Date;
  /** 省略時は detail だけから分ける。ノードがある試行は呼び出し側が渡す。 */
  category?: DifyErrorCategory;
}

export interface RaceFailedPayload {
  type: "race_failed";
  pipeline: typeof PIPELINE;
  race_key: string;
  run_id: string;
  phase_at_failure: "dify";
  error: string;
  category: DifyErrorCategory;
  attempts: number;
  http_status?: number;
  inspect_path: string;
  jobs_path: string;
  occurred_at_jst: string;
  test?: true;
}

export function buildRaceFailedPayload(input: RaceFailedInput): RaceFailedPayload {
  const raceKey = raceKeyOf(input.targetDate, input.venueCode, input.raceNo);
  const venue = input.venueCode.padStart(2, "0");
  const params = `date=${encodeURIComponent(input.targetDate)}&venue=${encodeURIComponent(venue)}&race=${encodeURIComponent(String(input.raceNo))}`;
  const payload: RaceFailedPayload = {
    type: "race_failed",
    pipeline: PIPELINE,
    race_key: raceKey,
    run_id: input.workflowRunId?.trim() || "",
    phase_at_failure: "dify",
    error: shortError(input.detail),
    category:
      input.category ??
      classifyDifyErrorCategory({ outcome: "failed", detail: input.detail, nodeErrors: [] }),
    attempts: input.attempts,
    inspect_path: `/verify?${params}`,
    jobs_path: jobsPathOf(input.targetDate, input.venueCode, input.raceNo),
    occurred_at_jst: formatJstNow(input.occurredAt ?? new Date()),
  };
  const httpStatus = httpStatusOfDetail(input.detail);
  if (httpStatus != null) payload.http_status = httpStatus;
  return payload;
}

export type BatchSource = "cron" | "run" | "seed";

export interface BatchCompletedInput {
  date: string;
  source: BatchSource;
  enqueued: number;
  skippedVenues: string[];
  occurredAt?: Date;
}

export interface BatchCompletedPayload {
  type: "batch_completed";
  pipeline: typeof PIPELINE;
  date: string;
  source: BatchSource;
  enqueued: number;
  skipped_venues: string[];
  occurred_at_jst: string;
}

export function buildBatchCompletedPayload(input: BatchCompletedInput): BatchCompletedPayload {
  return {
    type: "batch_completed",
    pipeline: PIPELINE,
    date: input.date,
    source: input.source,
    enqueued: input.enqueued,
    skipped_venues: input.skippedVenues,
    occurred_at_jst: formatJstNow(input.occurredAt ?? new Date()),
  };
}

/** 受け口が本番の失敗と区別できるテスト通知。レースは動かさない。既定は race_failed。 */
export function buildNotifyTestPayload(
  occurredAt = new Date(),
  category: DifyErrorCategory = "workflow_failed"
): RaceFailedPayload {
  return {
    type: "race_failed",
    pipeline: PIPELINE,
    test: true,
    race_key: "20990101-01-01",
    run_id: "test",
    phase_at_failure: "dify",
    error: "notify test",
    category,
    attempts: 0,
    inspect_path: "/notify/test",
    jobs_path: "/notify/test",
    occurred_at_jst: formatJstNow(occurredAt),
  };
}

export interface DifyErrorNodePayload {
  node_id: string;
  title: string;
  node_type: string;
  status: string;
  error: string;
  retry_index?: number;
}

export interface DifyErrorPayload {
  type: "dify_error";
  pipeline: typeof PIPELINE;
  race_key: string;
  /** race_key の日付。YYYY-MM-DD */
  date: string;
  run_id: string;
  workflow_run_id: string;
  attempt: number;
  /** この試行でリトライが終わるか */
  final: boolean;
  outcome: DifyNotifyOutcome;
  workflow_status?: string;
  exceptions_count?: number;
  node_errors: DifyErrorNodePayload[];
  category: DifyErrorCategory;
  occurred_at_jst: string;
  jobs_path: string;
  /** この開催日の課金切れ通知は、この 1 件のあとを省く */
  suppress_following?: true;
  test?: true;
}

export interface DifyErrorInput {
  targetDate: string;
  venueCode: string;
  raceNo: number;
  attempts: number;
  workflowRunId?: string;
  workflowStatus?: string;
  exceptionsCount?: number;
  nodeErrors: DifyNodeError[];
  category: DifyErrorCategory;
  outcome: DifyNotifyOutcome;
  final: boolean;
  occurredAt?: Date;
  suppressFollowing?: boolean;
  jobsPath?: string;
}

export function buildDifyErrorPayload(input: DifyErrorInput): DifyErrorPayload {
  const raceKey = raceKeyOf(input.targetDate, input.venueCode, input.raceNo);
  const runId = input.workflowRunId?.trim() || "";
  const payload: DifyErrorPayload = {
    type: "dify_error",
    pipeline: PIPELINE,
    race_key: raceKey,
    date: dateFromRaceKey(raceKey),
    run_id: runId,
    workflow_run_id: runId,
    attempt: input.attempts,
    final: input.final,
    outcome: input.outcome,
    node_errors: input.nodeErrors.map(nodeErrorPayload),
    category: input.category,
    occurred_at_jst: formatJstNow(input.occurredAt ?? new Date()),
    jobs_path: input.jobsPath ?? jobsPathOf(input.targetDate, input.venueCode, input.raceNo),
  };
  if (input.workflowStatus) payload.workflow_status = input.workflowStatus;
  if (input.exceptionsCount != null) payload.exceptions_count = input.exceptionsCount;
  if (input.suppressFollowing) payload.suppress_following = true;
  return payload;
}

function nodeErrorPayload(node: DifyNodeError): DifyErrorNodePayload {
  const payload: DifyErrorNodePayload = {
    node_id: node.node_id,
    title: node.title,
    node_type: node.node_type,
    status: node.status,
    error: shortError(node.error),
  };
  if (node.retry_index != null) payload.retry_index = node.retry_index;
  return payload;
}

/** `/notify/test?type=dify_error` のダミー。予想は動かさない。 */
export function buildDifyErrorTestPayload(options?: {
  occurredAt?: Date;
  category?: DifyErrorCategory;
}): DifyErrorPayload {
  const category = options?.category ?? "llm_billing_or_quota";
  const outcome: DifyNotifyOutcome =
    category === "timeout" ? "timeout" : category === "disconnect" ? "disconnect" : "failed";
  const payload: DifyErrorPayload = {
    type: "dify_error",
    pipeline: PIPELINE,
    test: true,
    race_key: "20990101-01-01",
    date: "2099-01-01",
    run_id: "test",
    workflow_run_id: "test",
    attempt: 0,
    final: true,
    outcome,
    workflow_status: "failed",
    exceptions_count: 1,
    node_errors: [
      {
        node_id: "node-test",
        title: "LLM",
        node_type: "llm",
        status: "failed",
        error: "[gemini] You exceeded your current quota",
        retry_index: 0,
      },
    ],
    category,
    occurred_at_jst: formatJstNow(options?.occurredAt ?? new Date()),
    jobs_path: "/notify/test",
  };
  if (category === "llm_billing_or_quota") payload.suppress_following = true;
  return payload;
}

export interface DifyAttemptReport {
  targetDate: string;
  venueCode: string;
  raceNo: number;
  raceUrl: string;
  attempts: number;
  detail: string;
  workflowRunId?: string;
  workflowStatus?: string;
  exceptionsCount?: number;
  nodeErrors: DifyNodeError[];
  occurredAt?: Date;
}

/**
 * 1 試行の通知。dify_error を送り終えてから race_failed を送る。
 * 課金切れは開催日の最初の 1 件だけ。あとはログのみ。
 * 失敗しても投げない。
 */
export async function notifyDifyAttempt(
  env: NotifyEnv,
  report: DifyAttemptReport,
  decision: DifyAttemptDecision,
  options?: { fetch?: typeof fetch }
): Promise<void> {
  let deliver = true;
  let suppressFollowing = false;
  if (decision.category === "llm_billing_or_quota") {
    const claim = await claimDailyBillingAlert(env.CHECKSUM_SEED, report.targetDate, report.occurredAt?.getTime());
    deliver = claim.deliver;
    suppressFollowing = claim.deliver;
    if (!deliver) {
      console.warn(
        JSON.stringify({
          event: "dify_billing_suppressed",
          date: report.targetDate,
          race_key: raceKeyOf(report.targetDate, report.venueCode, report.raceNo),
          category: decision.category,
        })
      );
      return;
    }
  }

  if (decision.sendDifyError && webhookConfigured(env)) {
    await postNotifyWebhook(
      env,
      buildDifyErrorPayload({
        targetDate: report.targetDate,
        venueCode: report.venueCode,
        raceNo: report.raceNo,
        attempts: report.attempts,
        workflowRunId: report.workflowRunId,
        workflowStatus: report.workflowStatus,
        exceptionsCount: report.exceptionsCount,
        nodeErrors: report.nodeErrors,
        category: decision.category,
        outcome: decision.outcome,
        final: decision.final,
        occurredAt: report.occurredAt,
        suppressFollowing,
      }),
      options
    );
  }

  if (decision.sendRaceFailed) {
    await notifyDifyFailure(
      env,
      {
        targetDate: report.targetDate,
        venueCode: report.venueCode,
        raceNo: report.raceNo,
        raceUrl: report.raceUrl,
        attempts: report.attempts,
        detail: decision.raceFailedDetail,
        workflowRunId: report.workflowRunId,
        occurredAt: report.occurredAt,
        category: decision.category,
      },
      options
    );
  }
}

export type NotifyPayload = RaceFailedPayload | BatchCompletedPayload | DifyErrorPayload;

/** キーが無ければ認証ヘッダーは付けない。content-type は常に JSON。 */
export function webhookHeaders(env: NotifyEnv): Headers {
  const headers = new Headers();
  const key = env.NOTIFY_WEBHOOK_KEY?.trim() ?? "";
  if (key) {
    const name = env.NOTIFY_WEBHOOK_KEY_HEADER?.trim() || "Authorization";
    const value = name.toLowerCase() === "authorization" ? `Bearer ${key}` : key;
    if (name.toLowerCase() !== "content-type" && name.toLowerCase() !== "content-length") {
      headers.set(name, value);
    }
  }
  headers.set("content-type", "application/json");
  return headers;
}

export interface WebhookPostResult {
  /** URL が無く送らなかったときは false。2xx なら true。 */
  sent: boolean;
  /** 送っていない、または通信失敗のときは null。 */
  status: number | null;
}

/**
 * Webhook へ JSON を 1 回 POST する。
 * URL が無ければ何もしない。失敗しても投げない。
 * ログには type とステータスだけを出し、URL とキーは出さない。本文は読まない。
 */
export async function postNotifyWebhook(
  env: NotifyEnv,
  payload: NotifyPayload,
  options?: { fetch?: typeof fetch }
): Promise<WebhookPostResult> {
  const url = env.NOTIFY_WEBHOOK_URL?.trim() ?? "";
  if (!url) return { sent: false, status: null };
  const fetcher = options?.fetch ?? fetch;
  const type = payload.type;
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: webhookHeaders(env),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    try {
      await response.body?.cancel();
    } catch {
      // 本文は読まない。失敗しても通知結果はステータスだけで足りる。
    }
    const status = response.status;
    const event = response.ok ? "notify_sent" : "notify_failed";
    const line = JSON.stringify({ event, type, status });
    if (response.ok) console.log(line);
    else console.error(line);
    return { sent: response.ok, status };
  } catch {
    console.error(JSON.stringify({ event: "notify_failed", type, status: null }));
    return { sent: false, status: null };
  }
}

export function formatRaceUrlFailureEmail(params: {
  date: string;
  failures: RaceUrlCheck[];
  seedFormUrl?: string;
}): { subject: string; text: string } {
  const { date, failures, seedFormUrl } = params;
  const venues = failures.map((f) => f.venueCode).join(",");
  const subject = `[jra-dify-pipeline] 馬柱URLエラー ${date} 場:${venues}`;
  const errorPages = failures.filter((f) => f.kind === "error_page");
  const lines = [
    `対象日: ${date}`,
    `各場の 1R URL 検証でエラーを検出しました。`,
    ``,
    ...failures.flatMap((f) => [
      `--- 場 ${f.venueCode} ${f.raceNo}R (${f.kind}) ---`,
      `URL: ${f.url}`,
      `title: ${f.title ?? "(なし)"}`,
      `理由: ${f.reason ?? "(なし)"}`,
      ``,
    ]),
  ];
  if (errorPages.length > 0) {
    lines.push(`パラメータエラーの場はキュー投入をスキップしています。`);
    if (seedFormUrl) {
      lines.push(``);
      lines.push(`チェックサムのシードが変わった可能性がある場合は、次のページで失敗した場の正しい 1R URL を入力してください（Cloudflare Access で保護）。更新されるのはその URL の場・年・回の上書きだけです。共通シードは変わりません。失敗している場が複数あるときは、場ごとに 1R URL を入れてください。各場の seed で再生成し、検証に通った場を Queue に再投入します。`);
      lines.push(seedFormUrl);
    }
    lines.push(``);
    lines.push(`開催表の回次・日次ずれが疑われる場合は src/schedules と PREFIX_CODE を先に確認してください。`);
  } else {
    lines.push(`取得失敗のため、該当場は投入を続行しています。`);
  }
  return { subject, text: lines.join("\n") };
}

/**
 * Cloudflare Email で送信。未設定時は no-op（false）。
 * 送信失敗時は例外を投げず false を返す。
 */
export async function sendNotifyEmail(
  env: NotifyEnv,
  mail: { subject: string; text: string }
): Promise<boolean> {
  const to = resolveNotifyTo(env);
  const from = resolveNotifyFrom(env);
  if (!env.EMAIL || !to) {
    console.warn(
      "Email notify skipped: bind send_email as EMAIL and set NOTIFY_EMAIL (or CF_ACCESS_ALLOWED_EMAIL)"
    );
    return false;
  }

  try {
    await env.EMAIL.send({
      to,
      from,
      subject: mail.subject,
      text: mail.text,
    });
    console.log(`Email notify sent to ${to} from ${from}`);
    return true;
  } catch (error) {
    console.error("Failed to send notify email:", error);
    return false;
  }
}

/** 検証失敗一覧をメールする。失敗 0 件なら何もしない。Webhook には切り替えない。 */
export async function notifyRaceUrlFailures(
  env: NotifyEnv,
  date: string,
  failures: RaceUrlCheck[],
  options?: { seedFormUrl?: string }
): Promise<boolean> {
  if (failures.length === 0) return false;
  const mail = formatRaceUrlFailureEmail({ date, failures, seedFormUrl: options?.seedFormUrl });
  console.log(`Notifying race URL failures for ${date}: ${failures.length} venue(s)`);
  return sendNotifyEmail(env, mail);
}

export function formatDifyFailureEmail(params: {
  targetDate: string;
  venueCode: string;
  raceNo: number;
  raceUrl: string;
  attempts: number;
  detail: string;
  category?: DifyErrorCategory;
}): { subject: string; text: string } {
  const { targetDate, venueCode, raceNo, raceUrl, attempts, detail, category } = params;
  const subject = `[jra-dify-pipeline] Dify失敗 ${targetDate} 場:${venueCode} ${raceNo}R`;
  const lines = [
    `Dify ワークフローがリトライ上限後も失敗しました。`,
    ``,
    `対象日: ${targetDate}`,
    `場: ${venueCode}`,
    `レース: ${raceNo}R`,
    `試行回数: ${attempts}`,
    `URL: ${raceUrl}`,
    `詳細: ${detail}`,
  ];
  if (category) lines.push(`分類: ${category}`);
  lines.push(``);
  if (category === "llm_billing_or_quota") {
    lines.push(`課金切れまたはクォータ超過の可能性が高いです。同じ日の他のレースも同じ理由で失敗する可能性が高いです。この通知のあとは、同じ日の同種の通知を省きます。`);
  } else {
    lines.push(`タイムアウト／切断は成功扱いでリトライしていません。この通知はそれ以外のエラーが解消しなかった場合のみ送られます。`);
  }
  return { subject, text: lines.join("\n") };
}

/**
 * Queue でリトライが尽きた Dify 失敗。
 * Webhook が設定されていれば Webhook のみ。未設定ならメール。
 * どちらも失敗しても投げない。
 */
export async function notifyDifyFailure(
  env: NotifyEnv,
  params: {
    targetDate: string;
    venueCode: string;
    raceNo: number;
    raceUrl: string;
    attempts: number;
    detail: string;
    workflowRunId?: string;
    occurredAt?: Date;
    category?: DifyErrorCategory;
  },
  options?: { fetch?: typeof fetch }
): Promise<boolean> {
  const category =
    params.category ??
    classifyDifyErrorCategory({ outcome: "failed", detail: params.detail, nodeErrors: [] });
  const withCategory = { ...params, category };
  if (webhookConfigured(env)) {
    const result = await postNotifyWebhook(env, buildRaceFailedPayload(withCategory), options);
    return result.sent;
  }
  const mail = formatDifyFailureEmail(withCategory);
  console.log(
    `Notifying Dify failure for ${params.targetDate} 場:${params.venueCode} ${params.raceNo}R after ${params.attempts} attempt(s)`
  );
  return sendNotifyEmail(env, mail);
}

/**
 * 一括投入（cron /run /seed）が終わった通知。
 * URL が無ければ何もしない（完了メールは無い）。失敗しても投げない。
 */
export async function notifyBatchCompleted(
  env: NotifyEnv,
  input: BatchCompletedInput,
  options?: { fetch?: typeof fetch }
): Promise<boolean> {
  if (!webhookConfigured(env)) return false;
  const result = await postNotifyWebhook(env, buildBatchCompletedPayload(input), options);
  return result.sent;
}

const NO_STORE = { "cache-control": "no-store" };

/**
 * POST /notify/test。認証は呼び出し側。
 * 既定は race_failed のテスト。`?type=dify_error` で途中エラーのテスト。
 * `category` に分類名を付けるとその値を使う。レースもメールも動かさない。
 */
export async function handleNotifyTest(
  req: Request,
  env: NotifyEnv,
  options?: { fetch?: typeof fetch; now?: Date }
): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method not allowed\n", {
      status: 405,
      headers: { Allow: "POST", ...NO_STORE },
    });
  }
  if (!webhookConfigured(env)) {
    return Response.json(
      { ok: false, error: "webhook_not_configured" },
      { status: 503, headers: NO_STORE }
    );
  }
  const url = new URL(req.url);
  const requested = url.searchParams.get("category")?.trim();
  const category = isDifyErrorCategory(requested) ? requested : undefined;
  const now = options?.now ?? new Date();
  const payload =
    url.searchParams.get("type")?.trim() === "dify_error"
      ? buildDifyErrorTestPayload({ occurredAt: now, category })
      : buildNotifyTestPayload(now, category);
  const result = await postNotifyWebhook(env, payload, options);
  return Response.json(
    { ok: result.sent, type: payload.type, test: true, status: result.status, category: payload.category },
    { status: result.sent ? 200 : 502, headers: NO_STORE }
  );
}
