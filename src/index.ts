import { authorizePredict } from "./access.ts";
import { handleJockeyTrainerStats } from "./stats.ts";
import { getSchedulesForDate, type ScheduleItem } from "./schedules/index.ts";
import {
  fetchBabaAndCourse,
  selectMeasurement,
  formatBabaSummary,
  buildLatestBaba,
  resolveVenueKey,
} from "./baba.ts";
import {
  handleNotifyTest,
  notifyBatchCompleted,
  notifyDifyAttempt,
  notifyDifyFailure,
  notifyRaceUrlFailures,
} from "./notify.ts";
import { verifyVenue1RUrls, type RaceUrlCheck } from "./verifyRaceUrl.ts";
import { DEFAULT_PREFIX } from "./checksum.ts";
import {
  addPendingCorrection,
  formatResolvedSeeds,
  seedFormUrl,
  type PendingCorrection,
} from "./seedStore.ts";
import { rowsForSchedules, type RaceUrlRow } from "./raceUrls.ts";
import { handleSeedRequest, type SeedEnqueueResult, type UpdatedVenueSeed } from "./seedForm.ts";
import {
  acceptsHtml,
  renderKickForm,
  renderKickResult,
  wantsKickForm,
} from "./kickForm.ts";
import {
  DIFY_QUEUE_MAX_RETRIES,
  isFinalQueueAttempt,
  runDifyWorkflowStreaming,
  type DifyRunOutcome,
} from "./dify.ts";
import { decideDifyAttempt } from "./difyError.ts";
import { robotsTxtResponse, withNoindex } from "./crawlGuard.ts";
import {
  effectiveAttempts,
  handleConcurrencyRequest,
  readConcurrency,
  splitForConcurrency,
  withCarriedAttempts,
} from "./concurrency.ts";

export type { ScheduleItem };

export interface Env {
  DIFY_API_KEY: string;
  DIFY_API_URL: string;
  PREFIX_CODE?: string;
  PUBLIC_BASE_URL?: string;
  CHECKSUM_SEED?: KVNamespace;
  RACE_QUEUE: Queue<RaceMessage>;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAIL?: string;
  /** Service Token 名。未設定なら grok-bot-api。Client Secret は入れない */
  CF_ACCESS_ALLOWED_SERVICE_TOKENS?: string;
  /** Service Token の Client ID。未設定なら Client ID では通さない。Client Secret は入れない */
  CF_ACCESS_ALLOWED_CLIENT_IDS?: string;
  /**
   * `/stats/jockey-trainer` の GET/HEAD 用。読み取り専用 Service Token 名。
   * 未設定なら誰も読み取り専用では通さない。フル権限の既定名にはフォールバックしない。Client Secret は入れない
   */
  CF_ACCESS_STATS_READ_SERVICE_TOKENS?: string;
  /**
   * `/stats/jockey-trainer` の GET/HEAD 用。読み取り専用 Service Token の Client ID。
   * 未設定なら Client ID では通さない。Client Secret は入れない
   */
  CF_ACCESS_STATS_READ_CLIENT_IDS?: string;
  PREDICT_SECRET?: string;
  /** Cloudflare Email Service（send_email バインディング） */
  EMAIL?: import("./notify").SendEmailBinding;
  /** 通知先。Email Routing の検証済み Destination。未設定時は CF_ACCESS_ALLOWED_EMAIL */
  NOTIFY_EMAIL?: string;
  /** From（koumeinowana.info 上のアドレス） */
  NOTIFY_FROM?: string;
  /** 最終失敗と一括完了の Webhook。未設定なら最終失敗はメール、一括完了は送らない */
  NOTIFY_WEBHOOK_URL?: string;
  /** Webhook のキー本体。Bearer は Worker が付ける */
  NOTIFY_WEBHOOK_KEY?: string;
  /** キーを載せるヘッダー名。未設定なら Authorization */
  NOTIFY_WEBHOOK_KEY_HEADER?: string;
  /**
   * dify_error をいつ送るか。平文。all（既定）/ final_only / off。
   * race_failed の最終失敗は絞らない。課金切れの再試行停止も絞らない。
   */
  NOTIFY_DIFY_ERROR_MODE?: string;
}

/** RaceMessage に載せる馬場サマリ（remarks へ差し込む） */
export interface BabaAttachment {
  summary: string; // remarks に入れる 1 行テキスト
  measuredAt: string; // 計測時刻（生文字列）
}

/** JST の暦日。extraDays=1 なら JST の翌日 */
export function jstDateKey(now = new Date(), extraDays = 0): string {
  const t = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  t.setUTCDate(t.getUTCDate() + extraDays);
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, "0");
  const d = String(t.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export interface RaceMessage {
  targetDate: string;
  venueCode: string;
  raceNo: number;
  raceUrl: string;
  baba?: BabaAttachment;
  /**
   * 同時実行の枠が足りずキューへ戻したとき、それまでの試行回数。
   * 戻したメッセージは attempts が 1 から再開するため、失敗判定は priorAttempts + attempts - 1。
   * Cron /run /seed は付けない。
   */
  priorAttempts?: number;
}

type RaceRow = RaceUrlRow;

function prefixOf(env: Env): string {
  return env.PREFIX_CODE?.trim() || DEFAULT_PREFIX;
}

/**
 * 対象日の各場について馬場データを 1 件ずつ引く（best-effort）。
 * 取得に失敗しても投入は止めない（空 Map を返す）。
 * req が無い経路（Cron）でも JRA は取る。placement は fetch ハンドラにだけ効く。
 */
async function loadBabaByVenue(
  targetDate: string,
  venueCodes: string[],
  req: { cf?: unknown; headers?: Headers } | null = null
): Promise<Map<string, BabaAttachment>> {
  const map = new Map<string, BabaAttachment>();
  try {
    const { venues, courseByVenue } = await fetchBabaAndCourse(fetch, req);
    for (const code of new Set(venueCodes)) {
      const sel = selectMeasurement(venues, code, targetDate);
      if (!sel) continue;
      map.set(code, {
        summary: formatBabaSummary(sel.measurement, courseByVenue.get(code)),
        measuredAt: sel.measurement.time,
      });
    }
  } catch (error) {
    console.error("Failed to fetch baba data (continuing without it):", error);
  }
  return map;
}

async function sendRaceBatch(env: Env, messages: MessageSendRequest<RaceMessage>[]): Promise<void> {
  const chunkSize = 100;
  for (let i = 0; i < messages.length; i += chunkSize) {
    await env.RACE_QUEUE.sendBatch(messages.slice(i, i + chunkSize));
  }
}

function raceLabel(body: RaceMessage): string {
  return `${body.targetDate} 場:${body.venueCode} ${body.raceNo}R`;
}

function logDifyOutcome(remarks: string, outcome: DifyRunOutcome, category: string): void {
  const run = outcome.workflowRunId ? ` run=${outcome.workflowRunId}` : "";
  if (category === "llm_billing_or_quota") {
    console.error(`Dify billing or quota (final, no retry): ${remarks}${run} ${outcome.detail}`);
    return;
  }
  if (outcome.kind === "success") {
    console.log(`Dify succeeded: ${remarks}${run}`);
    return;
  }
  if (outcome.kind === "timeout" || outcome.kind === "disconnect") {
    console.warn(`Dify ${outcome.kind} (ack, no retry): ${remarks} ${outcome.detail}`);
    return;
  }
  console.error(`Dify retryable failure: ${remarks} ${outcome.detail}`);
}

/** リトライ対象の失敗。最終回だけ通知して ack。途中は retry()（attempts が増える）。通知失敗でも ack は変えない。 */
async function finishRetryable(
  msg: Message<RaceMessage>,
  env: Env,
  outcome: { attempts: number; detail: string; workflowRunId?: string },
  settle: { ack: () => void; retry: () => void }
): Promise<void> {
  const { targetDate, venueCode, raceNo, raceUrl } = msg.body;
  if (isFinalQueueAttempt(outcome.attempts, DIFY_QUEUE_MAX_RETRIES)) {
    await notifyDifyFailure(env, {
      targetDate,
      venueCode,
      raceNo,
      raceUrl,
      attempts: outcome.attempts,
      detail: outcome.detail,
      workflowRunId: outcome.workflowRunId,
    });
    settle.ack();
    return;
  }
  settle.retry();
}

/**
 * 1 レースを Dify へ送る。ack / retry は必ず一度だけ。
 * 予期しない例外もその 1 件だけをリトライ対象にし、バッチの残りを巻き込まない。
 */
async function processRaceMessage(msg: Message<RaceMessage>, env: Env): Promise<void> {
  let settled = false;
  const ack = () => {
    if (settled) return;
    settled = true;
    msg.ack();
  };
  const retry = () => {
    if (settled) return;
    settled = true;
    msg.retry();
  };
  let attempts = 1;
  let remarks = "(unknown race)";

  try {
    attempts = effectiveAttempts(msg.attempts, msg.body?.priorAttempts);
    const { raceUrl, baba } = msg.body;
    remarks = `${raceLabel(msg.body)}${baba ? ` ｜ ${baba.summary}` : ""}`;
    const query = raceLabel(msg.body);
    console.log(`Executing Dify API (streaming, attempt=${attempts}): ${remarks} ${raceUrl}`);
    const outcome = await runDifyWorkflowStreaming({
      apiUrl: env.DIFY_API_URL,
      apiKey: env.DIFY_API_KEY,
      raceUrl,
      remarks,
      query,
    });

    const trace = outcome.trace;
    const decision = decideDifyAttempt({
      streamKind: outcome.kind,
      attempts,
      mode: env.NOTIFY_DIFY_ERROR_MODE,
      workflowStatus: trace?.workflowStatus,
      nodeErrors: trace?.nodeErrors,
      detail: outcome.detail,
      maxRetries: DIFY_QUEUE_MAX_RETRIES,
    });
    logDifyOutcome(remarks, outcome, decision.category);
    try {
      await notifyDifyAttempt(
        env,
        {
          targetDate: msg.body.targetDate,
          venueCode: msg.body.venueCode,
          raceNo: msg.body.raceNo,
          raceUrl,
          attempts,
          detail: outcome.detail,
          workflowRunId: outcome.workflowRunId,
          workflowStatus: trace?.workflowStatus,
          exceptionsCount: trace?.exceptionsCount,
          nodeErrors: trace?.nodeErrors ?? [],
          occurredAt: new Date(msg.timestamp),
        },
        decision
      );
    } catch (notifyError) {
      console.error(`Dify notify failed (ack unchanged): ${remarks}`, notifyError);
    }
    if (decision.retry) retry();
    else ack();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Dify consumer threw: ${remarks} ${detail}`);
    if (settled) return;
    try {
      await finishRetryable(msg, env, { attempts, detail }, { ack, retry });
    } catch (settleError) {
      console.error(`Failed to settle race ${remarks}:`, settleError);
      retry();
    }
  }
}

/**
 * N を超えたレースを同じキューへ戻す。retry() は使わないので max_retries は減らない。
 * 戻したあとに ack する。sendBatch が失敗した分だけ、通常の失敗リトライに乗せる。
 */
async function deferExcessRaces(env: Env, messages: readonly Message<RaceMessage>[]): Promise<void> {
  const chunkSize = 100;
  for (let i = 0; i < messages.length; i += chunkSize) {
    const slice = messages.slice(i, i + chunkSize);
    try {
      await env.RACE_QUEUE.sendBatch(
        slice.map((msg) => ({
          body: withCarriedAttempts(msg.body, msg.attempts),
        }))
      );
    } catch (error) {
      console.error(`Failed to requeue ${slice.length} races above concurrency:`, error);
      const detail = error instanceof Error ? error.message : String(error);
      for (const msg of messages.slice(i)) {
        await finishRetryable(
          msg,
          env,
          {
            attempts: effectiveAttempts(msg.attempts, msg.body.priorAttempts),
            detail: `concurrency requeue failed: ${detail}`,
          },
          { ack: () => msg.ack(), retry: () => msg.retry() }
        );
      }
      return;
    }
    for (const msg of slice) msg.ack();
  }
  console.log(
    `Requeued ${messages.length} races above concurrency: ${messages
      .map((m) => `${m.body.venueCode}:${m.body.raceNo}R`)
      .join(",")}`
  );
}

// ---------------------------------------------------------
// Cloudflare Worker Handler
// ---------------------------------------------------------
export default {
  // Cron Trigger: 金・土 16:45 JST に、JST 翌日分のレースを Queue に送信
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const targetDateKey = jstDateKey(new Date(), 1);
    console.log(`Cron ${controller.cron} target=${targetDateKey}`);

    const schedules = getSchedulesForDate(targetDateKey);
    if (!schedules || schedules.length === 0) {
      console.log(`No race scheduled for tomorrow: ${targetDateKey}`);
      return;
    }

    const { rows: allRows, seeds } = await rowsForSchedules(
      env.CHECKSUM_SEED,
      schedules,
      targetDateKey,
      prefixOf(env)
    );

    const { rows, checks } = await filterRowsBy1RVerification(env, targetDateKey, allRows);
    logVerification(targetDateKey, checks);

    if (rows.length === 0) {
      console.log(`No races enqueued for ${targetDateKey} after 1R URL verification`);
      await notifyBatchCompleted(env, {
        date: targetDateKey,
        source: "cron",
        enqueued: 0,
        skippedVenues: errorPageVenues(checks),
      });
      return;
    }

    const babaByVenue = await loadBabaByVenue(targetDateKey, rows.map((r) => r.venueCode));
    const messages: MessageSendRequest<RaceMessage>[] = rows.map((r) => ({
      body: {
        targetDate: targetDateKey,
        venueCode: r.venueCode,
        raceNo: r.raceNo,
        raceUrl: r.url,
        baba: babaByVenue.get(r.venueCode),
      },
    }));

    await sendRaceBatch(env, messages);
    console.log(
      `Successfully enqueued ${messages.length} races for ${targetDateKey} (seeds=${formatResolvedSeeds(seeds)})`
    );
    await notifyBatchCompleted(env, {
      date: targetDateKey,
      source: "cron",
      enqueued: messages.length,
      skippedVenues: errorPageVenues(checks),
    });
  },

  // 2. Queue Consumer: Dify API を streaming でキック。
  //    同時に投げるのは N 件（KV、未設定なら 3）。バッチは max_concurrency=1 で 1 本だけ。
  //    成功 = workflow_finished(succeeded)。タイムアウト／切断は ack。他エラーは最大 3 回リトライ後に通知。
  //    途中ノードの異常は dify_error。課金切れはその試行で最終失敗にし、開催日の通知は最初の 1 件。
  async queue(batch: MessageBatch<RaceMessage>, env: Env): Promise<void> {
    const setting = await readConcurrency(env.CHECKSUM_SEED);
    const { active, deferred } = splitForConcurrency(batch.messages, setting.concurrency);
    console.log(
      `Queue batch size=${batch.messages.length} concurrency=${setting.concurrency} (${setting.source}) active=${active.length} deferred=${deferred.length}`
    );

    // Dify より先に余りを戻す。処理中に Worker が落ちても、戻した分の試行回数は増えない。
    // max_concurrency が 1 なので、戻したメッセージは次のバッチまで届かない。
    if (deferred.length > 0) {
      await deferExcessRaces(env, deferred);
    }

    // 1 件の失敗でバッチ全体を落とさない。落とすと未 ack の分まで attempts が増える。
    await Promise.allSettled(active.map((msg) => processRaceMessage(msg, env)));
  },

  // 3. GET / は馬柱 URL の一覧のみ。予想は GET|POST /run（認証必須）。
  //    ブラウザの /kick とクエリ無し GET /run はキック用フォーム。
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withNoindex(await handleFetch(req, env, ctx));
  }
};

async function handleFetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/robots.txt") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    return robotsTxtResponse();
  }

  if (path === "/kick") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    if (req.method === "GET" || req.method === "HEAD") {
      return renderKickForm({
        todayKey: jstDateKey(),
        selectedDate: url.searchParams.get("date") || undefined,
        selectedVenue: url.searchParams.get("venue") || undefined,
        selectedRace: url.searchParams.get("race") || undefined,
      });
    }
    if (req.method === "POST") {
      return enqueueRaces(req, env);
    }
    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, POST" } });
  }

  if (path === "/run") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    if (wantsKickForm(req)) {
      return renderKickForm({ todayKey: jstDateKey() });
    }
    return enqueueRaces(req, env);
  }

  if (path === "/verify") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    return verifyRaces(req, env);
  }

  if (path === "/seed") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    return handleSeedRequest(req, env, (updated, pending) =>
      enqueueAfterSeedUpdate(env, updated, pending, req)
    );
  }

  if (path === "/concurrency") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    return handleConcurrencyRequest(req, env.CHECKSUM_SEED);
  }

  if (path === "/notify/test") {
    const denied = await authorizePredict(req, env, ctx);
    if (denied) return denied;
    return handleNotifyTest(req, env);
  }

  if (path === "/stats/jockey-trainer") {
    return handleJockeyTrainerStats(req, env, ctx);
  }

  if (path === "/baba/latest") {
    if (req.method === "OPTIONS") return corsPreflight();
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed\n", { status: 405, headers: publicHeaders("text/plain; charset=utf-8") });
    }
    return babaLatest(req);
  }

  if (path === "/baba") {
    return babaDebug(req);
  }

  if (path !== "/") {
    return new Response("Not found\n", { status: 404 });
  }

  return listRaceUrls(req, env);
}

/**
 * 各場 1R を検証し、エラーページの場を除外する。
 * エラー／取得失敗はメール通知（設定時）。取得失敗の場は除外せず投入を続行する。
 * パラメータエラーの場は KV に補正待ちとして残し、メールに /seed へのリンクを付ける。
 */
async function filterRowsBy1RVerification(
  env: Env,
  date: string,
  rows: RaceRow[],
  requestUrl?: string
): Promise<{ rows: RaceRow[]; checks: RaceUrlCheck[] }> {
  const checks = await verifyVenue1RUrls(rows);
  await recordFailuresAndNotify(env, date, checks, requestUrl);
  const badVenues = new Set(
    checks.filter((c) => c.kind === "error_page").map((c) => c.venueCode)
  );
  if (badVenues.size === 0) return { rows, checks };
  return {
    rows: rows.filter((r) => !badVenues.has(r.venueCode)),
    checks,
  };
}

async function recordFailuresAndNotify(
  env: Env,
  date: string,
  checks: RaceUrlCheck[],
  requestUrl?: string
): Promise<void> {
  const errorPages = checks.filter((c) => c.kind === "error_page");
  const notifyTargets = checks.filter((c) => c.kind === "error_page" || c.kind === "fetch_failed");
  if (errorPages.length > 0) {
    await addPendingCorrection(
      env.CHECKSUM_SEED,
      date,
      errorPages.map((c) => ({
        venueCode: c.venueCode,
        url: c.url,
        reason: c.reason,
      }))
    );
  }
  if (notifyTargets.length === 0) return;
  await notifyRaceUrlFailures(env, date, notifyTargets, {
    seedFormUrl: errorPages.length > 0 ? seedFormUrl(env, requestUrl) : undefined,
  });
}

function errorPageVenues(checks: RaceUrlCheck[]): string[] {
  return checks.filter((c) => c.kind === "error_page").map((c) => c.venueCode);
}

function logVerification(date: string, checks: RaceUrlCheck[]): void {
  if (checks.length === 0) {
    console.log(`1R URL verification skipped for ${date} (no 1R in selection)`);
    return;
  }
  for (const c of checks) {
    const line = `1R verify ${date} 場:${c.venueCode} ${c.kind} ${c.reason ?? ""} ${c.url}`;
    if (c.ok) console.log(line);
    else console.error(line);
  }
}

/** シード更新後、失敗していた日付・場を各場の seed で再生成して Queue へ入れる */
async function enqueueAfterSeedUpdate(
  env: Env,
  updated: UpdatedVenueSeed,
  pending: PendingCorrection[],
  req: { cf?: unknown; headers?: Headers } | null = null
): Promise<SeedEnqueueResult[]> {
  const results: SeedEnqueueResult[] = [];
  const prefix = prefixOf(env);
  for (const item of pending) {
    const schedules = getSchedulesForDate(item.date);
    const wanted = new Set(item.venues.map((v) => v.venueCode));
    const selected = (schedules ?? []).filter((s) => wanted.has(s.venueCode));
    const { rows, seeds } = await rowsForSchedules(
      env.CHECKSUM_SEED,
      selected,
      item.date,
      prefix,
      undefined,
      updated
    );
    const checks = await verifyVenue1RUrls(rows);
    logVerification(item.date, checks);
    const stillBad = new Set(
      checks.filter((c) => !c.ok).map((c) => c.venueCode)
    );
    const okRows = rows.filter((r) => !stillBad.has(r.venueCode));
    const babaByVenue = await loadBabaByVenue(item.date, okRows.map((r) => r.venueCode), req);
    const messages: MessageSendRequest<RaceMessage>[] = okRows.map((r) => ({
      body: {
        targetDate: item.date,
        venueCode: r.venueCode,
        raceNo: r.raceNo,
        raceUrl: r.url,
        baba: babaByVenue.get(r.venueCode),
      },
    }));
    if (messages.length > 0) await sendRaceBatch(env, messages);
    await notifyBatchCompleted(env, {
      date: item.date,
      source: "seed",
      enqueued: messages.length,
      skippedVenues: [...stillBad],
    });
    const preview = okRows
      .map((r) => {
        const baba = babaByVenue.get(r.venueCode);
        return `${r.venueCode}:${r.raceNo}R ${r.url}${baba ? ` | ${baba.summary}` : ""}`;
      })
      .join("\n");
    results.push({
      date: item.date,
      venueCodes: [...new Set(okRows.map((r) => r.venueCode))],
      enqueued: messages.length,
      stillFailed: checks
        .filter((c) => !c.ok)
        .map((c) => ({
          venueCode: c.venueCode,
          reason: c.reason ?? c.kind,
          url: c.url,
        })),
      preview,
      checks,
    });
    console.log(
      `Seed re-enqueue ${item.date}: ${messages.length} races, stillFailed=${stillBad.size} (${formatResolvedSeeds(seeds)})`
    );
  }
  return results;
}

function publicHeaders(contentType: string, extra?: Record<string, string>): HeadersInit {
  return {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    ...extra,
  };
}

function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: publicHeaders("text/plain; charset=utf-8") });
}

function publicJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: publicHeaders("application/json; charset=utf-8"),
  });
}

// GET /baba/latest : 各場の最新計測だけを返す（認証なし・AI / HTTP ツール向け）。
// ?venue=06 または ?venue=中山 で 1 場に絞る。?format=text で text/plain。
async function babaLatest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const venue = url.searchParams.get("venue") || undefined;
  const format = (url.searchParams.get("format") || "json").toLowerCase();

  if (venue && !resolveVenueKey(venue)) {
    const body = { error: `unknown venue: ${venue}`, venues: [] as const };
    if (format === "text") {
      return new Response(`unknown venue: ${venue}\n`, {
        status: 400,
        headers: publicHeaders("text/plain; charset=utf-8"),
      });
    }
    return publicJson(body, 400);
  }

  try {
    const { venues, courseByVenue } = await fetchBabaAndCourse(fetch, req);
    const payload = buildLatestBaba(venues, courseByVenue, { venueFilter: venue });
    if (venue && payload.venues.length === 0) {
      const msg = `no baba data for venue: ${venue}`;
      if (format === "text") {
        return new Response(`${msg}\n`, { status: 404, headers: publicHeaders("text/plain; charset=utf-8") });
      }
      return publicJson({ error: msg, fetchedAt: payload.fetchedAt, text: "", venues: [] }, 404);
    }
    if (format === "text") {
      const body = payload.text ? `${payload.text}\n` : "";
      return new Response(body, { status: 200, headers: publicHeaders("text/plain; charset=utf-8") });
    }
    return publicJson(payload);
  } catch (error) {
    const msg = `baba fetch error: ${error}`;
    if (format === "text") {
      return new Response(`${msg}\n`, { status: 502, headers: publicHeaders("text/plain; charset=utf-8") });
    }
    return publicJson({ error: msg }, 502);
  }
}

// GET /baba : 取得・パースした馬場データを JSON で返す（読み取り専用・認証なし）。
// ?date=YYYY-MM-DD を付けると、各場について選ばれる計測（対象日 or 直近参考値）も返す。
async function babaDebug(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const date = url.searchParams.get("date") || undefined;
  try {
    const { venues, courseByVenue } = await fetchBabaAndCourse(fetch, req);
    const course = Object.fromEntries(courseByVenue);
    const selected = date
      ? venues.map((v) => ({
          venueCode: v.venueCode,
          venueName: v.venueName,
          course: v.venueCode ? courseByVenue.get(v.venueCode) ?? null : null,
          ...(selectMeasurement(venues, v.venueCode ?? "", date) ?? { measurement: null, exact: false })
        }))
      : undefined;
    return Response.json({ fetchedAt: new Date().toISOString(), date: date ?? null, venues, course, selected });
  } catch (error) {
    return new Response(`baba fetch error: ${error}\n`, { status: 502 });
  }
}

async function requestParams(req: Request): Promise<URLSearchParams> {
  const params = new URLSearchParams(new URL(req.url).searchParams);
  const ct = req.headers.get("Content-Type") ?? "";
  if (
    req.method === "POST" &&
    (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data"))
  ) {
    try {
      const form = await req.formData();
      for (const [key, value] of form.entries()) {
        if (typeof value !== "string") continue;
        const trimmed = value.trim();
        if (!trimmed) continue;
        if (!params.has(key)) params.set(key, trimmed);
      }
    } catch {
      // 読めない body はクエリだけ使う
    }
  }
  return params;
}

function kickSelectionFromParams(params: URLSearchParams) {
  return {
    selectedDate: params.get("date") || undefined,
    selectedVenue: params.get("venue") || undefined,
    selectedRace: params.get("race") || undefined,
  };
}

async function resolveRaces(
  req: Request,
  env: Env
): Promise<
  | { date: string; rows: RaceRow[]; params: URLSearchParams }
  | { error: string; status: number; params: URLSearchParams }
> {
  const params = await requestParams(req);
  const targetDateKey = params.get("date") || jstDateKey();
  const venueFilter = params.get("venue");
  const raceFilter = params.get("race");
  const schedules = getSchedulesForDate(targetDateKey);

  if (!schedules) {
    return { error: `No schedule found for date: ${targetDateKey}`, status: 404, params };
  }

  const selected = venueFilter
    ? schedules.filter(s => s.venueCode === venueFilter)
    : schedules;
  if (selected.length === 0) {
    return { error: `No venue ${venueFilter} on ${targetDateKey}`, status: 404, params };
  }

  const raceNo = raceFilter ? Number(raceFilter) : undefined;
  if (raceFilter && (!Number.isInteger(raceNo) || raceNo! < 1 || raceNo! > 12)) {
    return { error: `Invalid race: ${raceFilter}`, status: 400, params };
  }

  const { rows } = await rowsForSchedules(
    env.CHECKSUM_SEED,
    selected,
    targetDateKey,
    prefixOf(env),
    raceNo
  );

  if (rows.length === 0) {
    return { error: `No races matched for ${targetDateKey}`, status: 404, params };
  }

  return { date: targetDateKey, rows, params };
}

function plainOrKickError(
  req: Request,
  resolved: { error: string; status: number; params: URLSearchParams }
): Response {
  if (acceptsHtml(req)) {
    return renderKickForm(
      {
        todayKey: jstDateKey(),
        error: resolved.error,
        ...kickSelectionFromParams(resolved.params),
      },
      resolved.status
    );
  }
  return new Response(resolved.error, { status: resolved.status });
}

function plainOrKickResult(req: Request, ok: boolean, text: string, status: number, error?: string): Response {
  if (acceptsHtml(req)) {
    return renderKickResult({ ok, text, status, error });
  }
  return new Response(text, { status });
}

async function listRaceUrls(req: Request, env: Env): Promise<Response> {
  const resolved = await resolveRaces(req, env);
  if ("error" in resolved) {
    return new Response(resolved.error, { status: resolved.status });
  }

  const body = `${resolved.rows.map((r) => r.url).join("\n")}\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

async function enqueueRaces(req: Request, env: Env): Promise<Response> {
  const resolved = await resolveRaces(req, env);
  if ("error" in resolved) return plainOrKickError(req, resolved);

  const { rows, checks } = await filterRowsBy1RVerification(env, resolved.date, resolved.rows, req.url);
  logVerification(resolved.date, checks);

  if (rows.length === 0) {
    await notifyBatchCompleted(env, {
      date: resolved.date,
      source: "run",
      enqueued: 0,
      skippedVenues: errorPageVenues(checks),
    });
    const detail = formatVerifyLines(checks);
    const text = `No races enqueued for ${resolved.date} (1R URL verification failed)\n${detail}\n`;
    return plainOrKickResult(req, false, text, 422, "1R URL の検証に失敗したため投入しませんでした。");
  }

  const babaByVenue = await loadBabaByVenue(resolved.date, rows.map((r) => r.venueCode), req);

  const messages = rows.map((r) => ({
    body: {
      targetDate: resolved.date,
      venueCode: r.venueCode,
      raceNo: r.raceNo,
      raceUrl: r.url,
      baba: babaByVenue.get(r.venueCode),
    },
  }));

  await sendRaceBatch(env, messages);
  await notifyBatchCompleted(env, {
    date: resolved.date,
    source: "run",
    enqueued: messages.length,
    skippedVenues: errorPageVenues(checks),
  });
  const skipped = checks.filter((c) => c.kind === "error_page");
  const verifyBlock = checks.length
    ? `\n1R verification:\n${formatVerifyLines(checks)}\n`
    : "\n";
  const skipNote =
    skipped.length > 0
      ? `Skipped venues (error page): ${skipped.map((c) => c.venueCode).join(",")}\n`
      : "";
  const preview = rows
    .map((r) => {
      const baba = babaByVenue.get(r.venueCode);
      return `${r.venueCode}:${r.raceNo}R ${r.url}${baba ? ` | ${baba.summary}` : ""}`;
    })
    .join("\n");
  const text = `Enqueued ${messages.length} races for ${resolved.date}\n${skipNote}${verifyBlock}${preview}\n`;
  return plainOrKickResult(req, true, text, 200);
}

/** GET|POST /verify : 各場 1R の URL 検証のみ（キュー投入なし・認証必須） */
async function verifyRaces(req: Request, env: Env): Promise<Response> {
  const resolved = await resolveRaces(req, env);
  if ("error" in resolved) {
    return new Response(resolved.error, { status: resolved.status });
  }

  const checks = await verifyVenue1RUrls(resolved.rows);
  logVerification(resolved.date, checks);

  const errorPages = checks.filter((c) => c.kind === "error_page");
  if (errorPages.length > 0) {
    await addPendingCorrection(
      env.CHECKSUM_SEED,
      resolved.date,
      errorPages.map((c) => ({
        venueCode: c.venueCode,
        url: c.url,
        reason: c.reason,
      }))
    );
  }

  const notify = new URL(req.url).searchParams.get("notify") === "1";
  if (notify) {
    const failures = checks.filter((c) => !c.ok);
    if (failures.length > 0) {
      await notifyRaceUrlFailures(env, resolved.date, failures, {
        seedFormUrl: errorPages.length > 0 ? seedFormUrl(env, req.url) : undefined,
      });
    }
  }

  const failed = checks.some((c) => !c.ok);
  const body = `Verified ${checks.length} venue 1R URL(s) for ${resolved.date}\n${formatVerifyLines(checks)}\n`;
  return new Response(body, {
    status: failed ? 422 : 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function formatVerifyLines(checks: RaceUrlCheck[]): string {
  if (checks.length === 0) return "(no 1R in selection)";
  return checks
    .map((c) => `${c.venueCode}:1R ${c.kind} ${c.reason ?? ""} ${c.url}`)
    .join("\n");
}
