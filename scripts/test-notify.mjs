#!/usr/bin/env node
/**
 * 最終失敗と一括完了の Webhook、および POST /notify/test。
 * Usage: node --experimental-strip-types scripts/test-notify.mjs
 */

import worker from "../src/index.ts";
import { MemorySeedKv } from "../src/seedStore.ts";
import {
  DIFY_BILLING_NOTIFY_TTL_SECONDS,
  billingNotifyKey,
  claimDailyBillingAlert,
  classifyDifyErrorCategory,
  decideDifyAttempt,
  resolveDifyErrorMode,
} from "../src/difyError.ts";
import {
  NOTIFY_ERROR_MAX_CHARS,
  NOTIFY_TIMEOUT_MS,
  buildBatchCompletedPayload,
  buildDifyErrorPayload,
  buildDifyErrorTestPayload,
  buildNotifyTestPayload,
  buildRaceFailedPayload,
  dateFromRaceKey,
  handleNotifyTest,
  notifyBatchCompleted,
  notifyDifyAttempt,
  notifyDifyFailure,
  postNotifyWebhook,
  shortError,
  webhookHeaders,
} from "../src/notify.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed++;
  } else {
    console.log("OK:", msg);
  }
}

const occurredAt = new Date("2026-11-08T07:31:00.000Z");
const WEBHOOK = "https://hooks.example/notify";
const KEY = "test-key";

function racePayload(overrides = {}) {
  return buildRaceFailedPayload({
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 1,
    attempts: 4,
    detail: "HTTP 500: nope",
    workflowRunId: "run-1",
    occurredAt,
    ...overrides,
  });
}

{
  const payload = racePayload();
  assert(payload.type === "race_failed", "type is race_failed");
  assert(payload.pipeline === "jra-dify-pipeline", "pipeline names this worker");
  assert(payload.race_key === "20260912-06-01", `race_key ${payload.race_key}`);
  assert(payload.run_id === "run-1", "run_id is the workflow run id");
  assert(payload.phase_at_failure === "dify", "phase is dify");
  assert(payload.error === "HTTP 500: nope", "error keeps the detail");
  assert(payload.attempts === 4, "attempts is the final count");
  assert(payload.http_status === 500, "http_status comes from HTTP 500");
  assert(payload.inspect_path === "/verify?date=2026-09-12&venue=06&race=1", "inspect_path is /verify");
  assert(payload.jobs_path === "/run?date=2026-09-12&venue=06&race=1", "jobs_path is /run");
  assert(payload.occurred_at_jst === "2026-11-08T16:31:00+09:00", `jst ${payload.occurred_at_jst}`);
  assert(payload.category === "workflow_failed", `http 500 is workflow_failed, got ${payload.category}`);
  assert(!("test" in payload), "a real failure is not marked test");

  const unknown = racePayload({ detail: "一時的な失敗", workflowRunId: "  " });
  assert(unknown.http_status === undefined, "unknown status is omitted");
  assert(!("http_status" in JSON.parse(JSON.stringify(unknown))), "omitted status is not in JSON");
  assert(unknown.run_id === "", "missing run id is an empty string");

  const fromStatus = racePayload({ detail: "error event: status=429 code=rate" });
  assert(fromStatus.http_status === 429, "status=429 is kept");
  assert(fromStatus.category === "rate_limit", "429 without billing words is rate_limit");

  const quota = racePayload({ detail: "[gemini] You exceeded your current quota" });
  assert(quota.category === "llm_billing_or_quota", "quota text on race_failed is billing");
}

{
  const long = `  一行目\n${"あ".repeat(NOTIFY_ERROR_MAX_CHARS)}  `;
  const text = shortError(long);
  assert(text.length === NOTIFY_ERROR_MAX_CHARS, `error is capped, got ${text.length}`);
  assert(text.endsWith("..."), "capped error ends with ellipsis");
  assert(!text.includes("\n"), "error is one line");
  assert(racePayload({ detail: long }).error === text, "payload uses the short error");
}

{
  const batch = buildBatchCompletedPayload({
    date: "2026-09-12",
    source: "cron",
    enqueued: 24,
    skippedVenues: ["06"],
    occurredAt,
  });
  assert(batch.type === "batch_completed", "batch type");
  assert(batch.pipeline === "jra-dify-pipeline", "batch pipeline");
  assert(batch.date === "2026-09-12" && batch.source === "cron", "batch date and source");
  assert(batch.enqueued === 24 && batch.skipped_venues.join(",") === "06", "batch counts");
  assert(batch.occurred_at_jst === "2026-11-08T16:31:00+09:00", "batch timestamp");
}

{
  const testPayload = buildNotifyTestPayload(occurredAt);
  assert(testPayload.type === "race_failed" && testPayload.test === true, "test payload is a marked race_failed");
  assert(testPayload.race_key === "20990101-01-01" && testPayload.run_id === "test", "test ids are dummy");
  assert(testPayload.attempts === 0 && testPayload.error === "notify test", "test is not a real attempt");
}

{
  const bearer = webhookHeaders({ NOTIFY_WEBHOOK_KEY: KEY });
  assert(bearer.get("authorization") === `Bearer ${KEY}`, "default header is Bearer");
  assert(bearer.get("content-type") === "application/json", "body is JSON");

  const named = webhookHeaders({ NOTIFY_WEBHOOK_KEY: KEY, NOTIFY_WEBHOOK_KEY_HEADER: "X-Webhook-Key" });
  assert(named.get("x-webhook-key") === KEY, "custom header gets the raw key");
  assert(named.get("authorization") === null, "custom header does not also set Authorization");

  const explicit = webhookHeaders({
    NOTIFY_WEBHOOK_KEY: KEY,
    NOTIFY_WEBHOOK_KEY_HEADER: " authorization ",
  });
  assert(explicit.get("authorization") === `Bearer ${KEY}`, "Authorization name is case-insensitive");

  const open = webhookHeaders({});
  assert(open.get("authorization") === null, "missing key adds no auth header");
  assert([...open.keys()].join(",") === "content-type", "open request is JSON only");

  const json = webhookHeaders({ NOTIFY_WEBHOOK_KEY: KEY, NOTIFY_WEBHOOK_KEY_HEADER: "Content-Type" });
  assert(json.get("content-type") === "application/json", "key header cannot replace content-type");
  assert(json.get("authorization") === null, "content-type key is dropped");
}

function captureLogs(fn) {
  const lines = [];
  const origLog = console.log;
  const origError = console.error;
  const push = (args) => lines.push(args.map((part) => String(part)).join(" "));
  console.log = (...args) => push(args);
  console.error = (...args) => push(args);
  return Promise.resolve()
    .then(fn)
    .then((value) => ({ value, lines }))
    .finally(() => {
      console.log = origLog;
      console.error = origError;
    });
}

{
  let calls = 0;
  const { lines } = await captureLogs(() =>
    postNotifyWebhook(
      { NOTIFY_WEBHOOK_URL: "  ", NOTIFY_WEBHOOK_KEY: KEY },
      racePayload(),
      {
        fetch: async () => {
          calls += 1;
          return new Response(null, { status: 204 });
        },
      }
    )
  );
  assert(calls === 0, "blank URL does not fetch");
  assert(lines.length === 0, "blank URL does not log");
}

{
  let seenUrl = "";
  let init;
  const { value, lines } = await captureLogs(() =>
    postNotifyWebhook(
      { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY, NOTIFY_WEBHOOK_KEY_HEADER: "X-Webhook-Key" },
      racePayload({ detail: "一時的な失敗", workflowRunId: undefined }),
      {
        fetch: async (url, request) => {
          seenUrl = String(url);
          init = request;
          return new Response(`echo ${KEY}`, { status: 200 });
        },
      }
    )
  );
  assert(value.sent === true && value.status === 200, "2xx is sent");
  assert(seenUrl === WEBHOOK, "posts to the configured URL");
  assert(NOTIFY_TIMEOUT_MS === 10_000, "timeout is 10 seconds");
  assert(init?.signal instanceof AbortSignal, "request has a timeout signal");
  assert(new Headers(init?.headers).get("x-webhook-key") === KEY, "request carries the key header");
  const body = JSON.parse(String(init?.body));
  assert(body.type === "race_failed" && body.http_status === undefined, "posted JSON omits unknown status");
  assert(lines.length === 1 && lines[0].includes('"event":"notify_sent"') && lines[0].includes('"status":200'), `sent log ${lines.join(" | ")}`);
  assert(!lines.join("\n").includes("hooks.example"), "log does not include the URL");
  assert(!lines.join("\n").includes(KEY), "log does not include the key");
}

{
  const { value, lines } = await captureLogs(() =>
    postNotifyWebhook(
      { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
      racePayload(),
      { fetch: async () => new Response("no", { status: 502 }) }
    )
  );
  assert(value.sent === false && value.status === 502, "HTTP error is not thrown");
  const thrown = await captureLogs(() =>
    postNotifyWebhook(
      { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
      racePayload(),
      {
        fetch: async () => {
          throw new Error(`connect ${WEBHOOK} ${KEY}`);
        },
      }
    )
  );
  assert(thrown.value.sent === false && thrown.value.status === null, "network error is not thrown");
  const text = [...lines, ...thrown.lines].join("\n");
  assert(text.includes('"status":502') && text.includes('"status":null'), `failure logs ${text}`);
  assert(!text.includes("hooks.example") && !text.includes(KEY), "failure log hides URL and key");
}

{
  const emails = [];
  const env = {
    NOTIFY_EMAIL: "ops@example.com",
    NOTIFY_FROM: "noreply@example.com",
    EMAIL: {
      async send(message) {
        emails.push(message);
      },
    },
  };
  const sent = await notifyDifyFailure(env, {
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 8,
    raceUrl: "https://example.test/race",
    attempts: 4,
    detail: "HTTP 500: nope",
  });
  assert(sent === true && emails.length === 1, "unset webhook falls back to email");
  assert(emails[0].subject.includes("06") && emails[0].text.includes("試行回数: 4"), "fallback email keeps the race");

  let calls = 0;
  const quiet = await notifyBatchCompleted(env, {
    date: "2026-09-12",
    source: "run",
    enqueued: 1,
    skippedVenues: [],
  }, {
    fetch: async () => {
      calls += 1;
      return new Response(null, { status: 204 });
    },
  });
  assert(quiet === false && calls === 0, "unset webhook does not send batch_completed");
}

{
  const emails = [];
  let body;
  const env = {
    NOTIFY_WEBHOOK_URL: WEBHOOK,
    NOTIFY_WEBHOOK_KEY: KEY,
    NOTIFY_EMAIL: "ops@example.com",
    EMAIL: {
      async send(message) {
        emails.push(message);
      },
    },
  };
  const sent = await notifyDifyFailure(env, {
    targetDate: "2026-09-12",
    venueCode: "6",
    raceNo: 8,
    raceUrl: "https://example.test/race",
    attempts: 4,
    detail: "HTTP 500: nope",
    workflowRunId: "run-9",
    occurredAt,
  }, {
    fetch: async (_url, init) => {
      body = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    },
  });
  assert(sent === true && emails.length === 0, "configured webhook does not also email");
  assert(body.race_key === "20260912-06-08" && body.run_id === "run-9" && body.attempts === 4, `race payload ${JSON.stringify(body)}`);

  const failedSend = await notifyDifyFailure(env, {
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 1,
    raceUrl: "https://example.test/race",
    attempts: 4,
    detail: "boom",
  }, {
    fetch: async () => {
      throw new Error("down");
    },
  });
  assert(failedSend === false && emails.length === 0, "webhook failure does not fall back to email");

  let batch;
  const done = await notifyBatchCompleted(env, {
    date: "2026-09-12",
    source: "seed",
    enqueued: 3,
    skippedVenues: ["09"],
    occurredAt,
  }, {
    fetch: async (_url, init) => {
      batch = JSON.parse(String(init.body));
      return new Response(null, { status: 200 });
    },
  });
  assert(done === true && batch.type === "batch_completed" && batch.source === "seed", "batch posts when configured");
  assert(batch.enqueued === 3 && batch.skipped_venues[0] === "09", "batch payload counts");
}

{
  const secret = "predict-secret";
  const ctx = {};
  const denied = await worker.fetch(
    new Request("https://example.test/notify/test", { method: "POST" }),
    { PREDICT_SECRET: secret },
    ctx
  );
  assert(denied.status === 401, `missing bearer is 401, got ${denied.status}`);

  const unconfigured = await worker.fetch(
    new Request("https://example.test/notify/test", { method: "POST" }),
    {},
    ctx
  );
  assert(unconfigured.status === 503, `auth not configured is 503, got ${unconfigured.status}`);

  const wrongMethod = await worker.fetch(
    new Request("https://example.test/notify/test", {
      headers: { Authorization: `Bearer ${secret}` },
    }),
    { PREDICT_SECRET: secret, NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
    ctx
  );
  assert(wrongMethod.status === 405, `GET is 405, got ${wrongMethod.status}`);
  assert(wrongMethod.headers.get("allow") === "POST", "Allow is POST");

  const noWebhook = await worker.fetch(
    new Request("https://example.test/notify/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
    }),
    { PREDICT_SECRET: secret },
    ctx
  );
  const noWebhookBody = await noWebhook.json();
  assert(noWebhook.status === 503 && noWebhookBody.error === "webhook_not_configured", "test without URL does not pretend to send");
}

{
  const original = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init };
    return new Response(null, { status: 204 });
  };
  try {
    const res = await handleNotifyTest(
      new Request("https://example.test/notify/test", { method: "POST" }),
      { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
      { now: occurredAt }
    );
    const json = await res.json();
    assert(res.status === 200 && json.ok === true && json.test === true && json.status === 204, `test response ${JSON.stringify(json)}`);
    assert(seen.url === WEBHOOK, "test posts once to the webhook");
    assert(new Headers(seen.init.headers).get("authorization") === `Bearer ${KEY}`, "test uses Bearer");
    const posted = JSON.parse(String(seen.init.body));
    assert(posted.type === "race_failed" && posted.test === true && posted.run_id === "test", "posted test is distinguishable");
    assert(posted.occurred_at_jst === "2026-11-08T16:31:00+09:00", "test timestamp is JST");
  } finally {
    globalThis.fetch = original;
  }

  const down = await handleNotifyTest(
    new Request("https://example.test/notify/test", { method: "POST" }),
    { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
    {
      fetch: async () => new Response(null, { status: 500 }),
    }
  );
  const downBody = await down.json();
  assert(down.status === 502 && downBody.ok === false && downBody.status === 500, `upstream failure ${down.status} ${JSON.stringify(downBody)}`);
  assert(!JSON.stringify(downBody).includes(WEBHOOK) && !JSON.stringify(downBody).includes(KEY), "response hides URL and key");
}

function fakeMessage(body, attempts = 1) {
  const state = { acked: false, retried: false };
  return {
    id: `${body.raceUrl}#${attempts}`,
    timestamp: occurredAt,
    body,
    attempts,
    ack() {
      state.acked = true;
    },
    retry() {
      state.retried = true;
    },
    state,
  };
}

function queueEnv(extra = {}) {
  const emails = [];
  return {
    emails,
    env: {
      DIFY_API_URL: "https://dify.example/v1/workflows/run",
      DIFY_API_KEY: "test-key",
      CHECKSUM_SEED: new MemorySeedKv(),
      NOTIFY_EMAIL: "ops@example.com",
      EMAIL: {
        async send(message) {
          emails.push(message);
        },
      },
      RACE_QUEUE: { async sendBatch() {} },
      NOTIFY_WEBHOOK_URL: WEBHOOK,
      NOTIFY_WEBHOOK_KEY: KEY,
      ...extra,
    },
  };
}

async function runOne(env, message, fetchImpl) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return fetchImpl(String(url), init, calls.length);
  };
  try {
    await worker.queue(
      { queue: "jra-race-queue", messages: [message], ackAll() {}, retryAll() {} },
      env
    );
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

{
  const { env, emails } = queueEnv();
  const message = fakeMessage({
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 8,
    raceUrl: "https://example.test/race-8",
  }, 1);
  const calls = await runOne(env, message, async () => new Response("nope", { status: 500 }));
  assert(calls.length === 1 && calls[0].url.includes("dify.example"), "a retry in progress calls Dify only");
  assert(message.state.retried && !message.state.acked, "non-final failure retries");
  assert(emails.length === 0, "non-final failure does not email");
}

{
  const { env, emails } = queueEnv();
  const message = fakeMessage({
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 8,
    raceUrl: "https://example.test/race-8",
  }, 4);
  const calls = await runOne(env, message, async (url, init) => {
    if (url === WEBHOOK) return new Response(null, { status: 204 });
    return new Response(
      'data: {"event":"workflow_finished","workflow_run_id":"wf-final","data":{"id":"wf-final","status":"failed","error":"llm exploded"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  });
  assert(message.state.acked && !message.state.retried, "final failure acks");
  assert(emails.length === 0, "final failure with webhook does not email");
  const post = calls.find((call) => call.url === WEBHOOK);
  const posts = calls.filter((call) => call.url === WEBHOOK);
  assert(calls.length === 3 && posts.length === 2, "final workflow failure posts dify_error then race_failed");
  const first = JSON.parse(String(posts[0].init.body));
  const second = JSON.parse(String(posts[1].init.body));
  assert(first.type === "dify_error" && second.type === "race_failed", "dify_error is sent before race_failed");
  assert(second.test !== true, "queue failure is not a test");
  assert(second.race_key === "20260912-06-08" && second.run_id === "wf-final", `run id from the stream ${second.run_id}`);
  assert(second.attempts === 4 && second.error.includes("llm exploded"), "payload keeps the final attempt");
  assert(second.category === "workflow_failed" && first.category === "workflow_failed", "both notices share the category");
  assert(first.date === "2026-09-12" && first.occurred_at_jst === "2026-11-08T16:31:00+09:00", "dify_error has the race date and JST time");
  assert(first.final === true && first.outcome === "failed" && first.attempt === 4, "final attempt is marked failed");
  assert(first.workflow_status === "failed" && first.workflow_run_id === "wf-final" && first.run_id === "wf-final", "dify_error keeps the workflow run");
  assert(Array.isArray(first.node_errors) && first.node_errors.length === 0, "workflow failure without nodes has an empty list");
  assert(first.jobs_path === "/run?date=2026-09-12&venue=06&race=8", "jobs_path points at /run");
  assert(new Headers(posts[1].init.headers).get("authorization") === `Bearer ${KEY}`, "queue post uses Bearer");
}

{
  const { env, emails } = queueEnv();
  const message = fakeMessage({
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 1,
    raceUrl: "https://example.test/race-1",
  }, 4);
  await runOne(env, message, async (url) => {
    if (url === WEBHOOK) throw new Error(`connect ${WEBHOOK} ${KEY}`);
    return new Response("nope", { status: 500 });
  });
  assert(message.state.acked && !message.state.retried, "webhook throw still acks");
  assert(emails.length === 0, "webhook throw does not change the attempt into an email");
}

{
  assert(resolveDifyErrorMode(undefined) === "all", "missing mode is all");
  assert(resolveDifyErrorMode(" ALL ") === "all", "mode is trimmed and lowercased");
  assert(resolveDifyErrorMode("final_only") === "final_only", "final_only is kept");
  assert(resolveDifyErrorMode("off") === "off", "off is kept");
  assert(resolveDifyErrorMode("sometimes") === "all", "unknown mode falls back to all");

  assert(
    classifyDifyErrorCategory({
      outcome: "retrying",
      nodeErrors: [{ status: "failed", error: "[gemini] You exceeded your current QUOTA" }],
    }) === "llm_billing_or_quota",
    "quota is case-insensitive billing"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "failed",
      detail: "429 RESOURCE_EXHAUSTED",
    }) === "llm_billing_or_quota",
    "RESOURCE_EXHAUSTED is billing even with 429"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "failed",
      detail: "HTTP 403: Lightning dunning decision is deny",
    }) === "llm_billing_or_quota",
    "dunning is billing"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "failed",
      detail: "HTTP 402: credit balance is empty",
    }) === "llm_billing_or_quota",
    "402 and credit are billing"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "failed",
      nodeErrors: [{ status: "failed", error: "Billing" }],
    }) === "llm_billing_or_quota",
    "billing word is billing"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "retrying",
      detail: "HTTP 429: too many requests",
    }) === "rate_limit",
    "429 without billing words is rate_limit"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "retrying",
      nodeErrors: [{ status: "failed", error: "rate limit exceeded" }],
    }) === "rate_limit",
    "rate limit text is rate_limit"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "timeout",
      detail: "Provider timeout",
      nodeErrors: [{ status: "failed", error: "upstream failed" }],
    }) === "timeout",
    "timeout stays timeout when the text is not billing"
  );
  assert(
    classifyDifyErrorCategory({ outcome: "disconnect", detail: "socket hang up" }) === "disconnect",
    "disconnect stays disconnect"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "succeeded",
      workflowStatus: "succeeded",
      nodeErrors: [{ status: "exception", error: "default value" }],
    }) === "node_error",
    "a handled exception is node_error"
  );
  assert(
    classifyDifyErrorCategory({
      outcome: "failed",
      workflowStatus: "failed",
      detail: "workflow_finished status=failed: llm exploded",
    }) === "workflow_failed",
    "workflow failure without node text is workflow_failed"
  );

  const billing = decideDifyAttempt({
    streamKind: "retryable",
    attempts: 1,
    detail: "workflow_finished status=failed: boom",
    workflowStatus: "failed",
    nodeErrors: [{ status: "failed", title: "LLM", error: "[gemini] You exceeded your current quota" }],
  });
  assert(billing.category === "llm_billing_or_quota", "attempt 1 with quota is billing");
  assert(billing.retry === false && billing.final === true, "billing does not retry");
  assert(billing.sendDifyError && billing.sendRaceFailed && billing.outcome === "failed", "billing sends both as failed");
  assert(billing.raceFailedDetail.includes("quota") && billing.raceFailedDetail.includes("LLM"), "race_failed detail keeps the node text");

  const mid = decideDifyAttempt({
    streamKind: "retryable",
    attempts: 1,
    mode: "all",
    detail: "workflow_finished status=failed: boom",
    workflowStatus: "failed",
    nodeErrors: [{ status: "failed", error: "llm exploded" }],
  });
  assert(mid.retry === true && mid.final === false && mid.outcome === "retrying", "a normal node error still retries");
  assert(mid.sendDifyError === true && mid.sendRaceFailed === false, "mode all sends dify_error before the last attempt");

  const held = decideDifyAttempt({
    streamKind: "retryable",
    attempts: 1,
    mode: "final_only",
    detail: "workflow_finished status=failed: boom",
    workflowStatus: "failed",
    nodeErrors: [{ status: "failed", error: "llm exploded" }],
  });
  assert(held.sendDifyError === false && held.retry === true && held.sendRaceFailed === false, "final_only skips the in-progress dify_error");

  const quiet = decideDifyAttempt({
    streamKind: "retryable",
    attempts: 4,
    mode: "off",
    detail: "workflow_finished status=failed: boom",
    workflowStatus: "failed",
    nodeErrors: [{ status: "failed", error: "llm exploded" }],
  });
  assert(quiet.sendDifyError === false && quiet.sendRaceFailed === true && quiet.retry === false, "off still sends the final race_failed");

  const passed = decideDifyAttempt({
    streamKind: "success",
    attempts: 1,
    detail: "workflow_finished succeeded",
    workflowStatus: "succeeded",
    nodeErrors: [{ status: "exception", error: "handled" }],
  });
  assert(passed.outcome === "succeeded" && passed.sendDifyError && !passed.sendRaceFailed && !passed.retry, "success with a node error notifies without race_failed");

  const timed = decideDifyAttempt({
    streamKind: "timeout",
    attempts: 1,
    detail: "error event: status=504 Request timed out",
    nodeErrors: [{ status: "failed", error: "slow" }],
  });
  assert(timed.category === "timeout" && timed.sendDifyError && !timed.sendRaceFailed && !timed.retry, "timeout notifies dify_error and does not retry");
}

{
  const payload = buildDifyErrorPayload({
    targetDate: "2026-09-12",
    venueCode: "6",
    raceNo: 8,
    attempts: 2,
    workflowRunId: "wf-2",
    workflowStatus: "partial-succeeded",
    exceptionsCount: 1,
    nodeErrors: [
      { node_id: "llm-1", title: "LLM", node_type: "llm", status: "exception", error: "QuotaExceeded: quota" },
    ],
    category: "node_error",
    outcome: "retrying",
    final: false,
    occurredAt,
  });
  assert(payload.type === "dify_error" && payload.pipeline === "jra-dify-pipeline", "dify_error type");
  assert(payload.race_key === "20260912-06-08", `dify_error race_key ${payload.race_key}`);
  assert(payload.date === "2026-09-12" && payload.date === dateFromRaceKey(payload.race_key), "date comes from the race_key");
  assert(payload.occurred_at_jst === "2026-11-08T16:31:00+09:00", "dify_error timestamp is JST");
  assert(payload.run_id === "wf-2" && payload.workflow_run_id === "wf-2", "run ids match");
  assert(payload.attempt === 2 && payload.final === false && payload.outcome === "retrying", "in-progress attempt");
  assert(payload.workflow_status === "partial-succeeded" && payload.exceptions_count === 1, "workflow meta is copied");
  assert(payload.node_errors.length === 1 && payload.node_errors[0].status === "exception", "node_errors are copied");
  assert(payload.jobs_path === "/run?date=2026-09-12&venue=06&race=8", "dify_error jobs_path");
  assert(!("suppress_following" in payload) && !("test" in payload), "a normal dify_error is not a suppressed test");
}

{
  const sample = buildDifyErrorTestPayload({ occurredAt });
  assert(sample.type === "dify_error" && sample.test === true, "dify_error test is marked");
  assert(sample.category === "llm_billing_or_quota" && sample.suppress_following === true, "default test category is billing");
  assert(sample.date === "2099-01-01" && sample.occurred_at_jst.endsWith("+09:00"), "test has date and JST");
  assert(sample.node_errors.length === 1 && sample.node_errors[0].node_id === "node-test", "test has a dummy node");
  assert(sample.race_key === "20990101-01-01" && sample.run_id === "test" && sample.attempt === 0, "test ids are dummy");
  const timed = buildDifyErrorTestPayload({ occurredAt, category: "timeout" });
  assert(timed.category === "timeout" && timed.outcome === "timeout" && !("suppress_following" in timed), "test category can be overridden");
}

{
  const puts = [];
  const kv = new MemorySeedKv();
  const date = "2026-09-12";
  let gets = 0;
  const slow = {
    async get(key) {
      gets += 1;
      await Promise.resolve();
      return kv.get(key);
    },
    async put(key, value, options) {
      puts.push({ key, value, options });
      await kv.put(key, value);
    },
  };
  const [a, b] = await Promise.all([
    claimDailyBillingAlert(slow, date, occurredAt.getTime()),
    claimDailyBillingAlert(slow, date, occurredAt.getTime()),
  ]);
  assert(a.deliver !== b.deliver && (a.deliver || b.deliver), "only one parallel claim delivers");
  assert(gets === 1, "the second claim does not read KV again");
  assert(puts.length === 1, `billing writes KV once, got ${puts.length}`);
  assert(puts[0].key === billingNotifyKey(date), "billing key is the race date");
  assert(puts[0].options?.expirationTtl === DIFY_BILLING_NOTIFY_TTL_SECONDS, "billing mark has a TTL");
  const again = await claimDailyBillingAlert(slow, date, occurredAt.getTime());
  assert(again.deliver === false && puts.length === 1, "a later race the same day does not write again");
  const other = await claimDailyBillingAlert(slow, "2026-09-13", occurredAt.getTime());
  assert(other.deliver === true && puts.length === 2, "another date is a separate mark");
  const broken = await claimDailyBillingAlert(
    {
      async get() {
        throw new Error("kv down");
      },
      async put() {
        throw new Error("kv down");
      },
    },
    date,
    occurredAt.getTime()
  );
  assert(broken.deliver === true, "a KV read failure still delivers the first alert");
}

{
  const report = {
    targetDate: "2026-09-12",
    venueCode: "06",
    raceNo: 1,
    raceUrl: "https://example.test/race-1",
    attempts: 1,
    detail: "workflow_finished status=failed: boom",
    workflowRunId: "wf-bill",
    workflowStatus: "failed",
    exceptionsCount: 1,
    nodeErrors: [
      {
        node_id: "llm-1",
        title: "LLM",
        node_type: "llm",
        status: "failed",
        error: "[gemini] You exceeded your current quota",
      },
    ],
    occurredAt,
  };
  const decision = decideDifyAttempt({
    streamKind: "retryable",
    attempts: 1,
    detail: report.detail,
    workflowStatus: "failed",
    nodeErrors: report.nodeErrors,
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const types = [];
  let raceStartedBeforeDifyDone = false;
  let difyDone = false;
  const env = {
    NOTIFY_WEBHOOK_URL: WEBHOOK,
    NOTIFY_WEBHOOK_KEY: KEY,
    CHECKSUM_SEED: new MemorySeedKv(),
  };
  const pending = notifyDifyAttempt(env, report, decision, {
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      types.push(body.type);
      if (body.type === "dify_error") {
        await gate;
        difyDone = true;
        return new Response(null, { status: 500 });
      }
      raceStartedBeforeDifyDone = !difyDone;
      return new Response(null, { status: 204 });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(types.length === 1 && types[0] === "dify_error", "race_failed is not started while dify_error is in flight");
  release();
  await pending;
  assert(raceStartedBeforeDifyDone === false, "race_failed starts after dify_error returns");
  assert(types.join(",") === "dify_error,race_failed", `order is dify_error then race_failed, got ${types.join(",")}`);
}

{
  function sse(events) {
    return new Response(events, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  const quota = `data: {"event":"node_finished","workflow_run_id":"wf-q","data":{"node_id":"llm-1","title":"LLM","node_type":"llm","status":"failed","error":"[gemini] You exceeded your current quota"}}

data: {"event":"workflow_finished","workflow_run_id":"wf-q","data":{"id":"wf-q","status":"failed","error":"node failed","exceptions_count":0}}

`;
  const { env } = queueEnv();
  const first = fakeMessage({
    targetDate: "2026-10-04",
    venueCode: "06",
    raceNo: 1,
    raceUrl: "https://example.test/race-1",
  }, 1);
  const second = fakeMessage({
    targetDate: "2026-10-04",
    venueCode: "06",
    raceNo: 2,
    raceUrl: "https://example.test/race-2",
  }, 1);
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === WEBHOOK) {
      posts.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }
    return sse(quota);
  };
  try {
    await worker.queue({ queue: "jra-race-queue", messages: [first, second], ackAll() {}, retryAll() {} }, env);
  } finally {
    globalThis.fetch = original;
  }
  assert(first.state.acked && !first.state.retried, "billing on attempt 1 acks");
  assert(second.state.acked && !second.state.retried, "the next race the same day also stops retrying");
  assert(posts.length === 2 && posts[0].type === "dify_error" && posts[1].type === "race_failed", "only the first billing race notifies, dify_error first");
  assert(posts[0].suppress_following === true && posts[0].category === "llm_billing_or_quota", "the first notice says later races are suppressed");
  assert(posts[0].date === "2026-10-04" && posts[1].category === "llm_billing_or_quota", "race_failed uses the same category");
  assert(posts[0].node_errors[0].error.includes("quota"), "node error text is included");
  const stored = await env.CHECKSUM_SEED.get(billingNotifyKey("2026-10-04"));
  assert(typeof stored === "string" && stored.length > 0, "the day is marked in KV");
}

{
  const { env, emails } = queueEnv({ NOTIFY_DIFY_ERROR_MODE: "final_only" });
  const early = fakeMessage({
    targetDate: "2026-10-05",
    venueCode: "05",
    raceNo: 3,
    raceUrl: "https://example.test/early",
  }, 1);
  const calls = await runOne(env, early, async (url) => {
    if (url === WEBHOOK) return new Response(null, { status: 204 });
    return new Response(
      'data: {"event":"node_finished","workflow_run_id":"wf-e","data":{"node_id":"llm","title":"LLM","node_type":"llm","status":"failed","error":"llm exploded"}}\n\ndata: {"event":"workflow_finished","workflow_run_id":"wf-e","data":{"id":"wf-e","status":"failed","error":"llm exploded"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  });
  assert(early.state.retried && !early.state.acked, "final_only still retries a normal failure");
  assert(calls.every((call) => call.url !== WEBHOOK) && emails.length === 0, "final_only does not notify mid-retry");

  const last = fakeMessage({
    targetDate: "2026-10-05",
    venueCode: "05",
    raceNo: 3,
    raceUrl: "https://example.test/last",
  }, 4);
  const finalCalls = await runOne(env, last, async (url) => {
    if (url === WEBHOOK) return new Response(null, { status: 204 });
    return new Response(
      'data: {"event":"workflow_finished","workflow_run_id":"wf-last","data":{"id":"wf-last","status":"failed","error":"llm exploded"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  });
  const posted = finalCalls.filter((call) => call.url === WEBHOOK).map((call) => JSON.parse(String(call.init.body)).type);
  assert(last.state.acked && posted.join(",") === "dify_error,race_failed", `final_only sends both at the end, got ${posted.join(",")}`);
}

{
  const { env } = queueEnv({ NOTIFY_DIFY_ERROR_MODE: "off" });
  const message = fakeMessage({
    targetDate: "2026-10-06",
    venueCode: "05",
    raceNo: 1,
    raceUrl: "https://example.test/off",
  }, 4);
  const calls = await runOne(env, message, async (url) => {
    if (url === WEBHOOK) return new Response(null, { status: 204 });
    return new Response(
      'data: {"event":"node_finished","workflow_run_id":"wf-off","data":{"node_id":"llm","title":"LLM","node_type":"llm","status":"failed","error":"llm exploded"}}\n\ndata: {"event":"workflow_finished","workflow_run_id":"wf-off","data":{"id":"wf-off","status":"failed","error":"llm exploded"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  });
  const posted = calls.filter((call) => call.url === WEBHOOK).map((call) => JSON.parse(String(call.init.body)));
  assert(posted.length === 1 && posted[0].type === "race_failed", "off skips dify_error and still sends race_failed");
  assert(message.state.acked, "off still acks the final failure");
}

{
  const { env, emails } = queueEnv();
  const message = fakeMessage({
    targetDate: "2026-10-07",
    venueCode: "09",
    raceNo: 4,
    raceUrl: "https://example.test/success",
  }, 1);
  const calls = await runOne(env, message, async () =>
    new Response(
      'data: {"event":"node_finished","workflow_run_id":"wf-ok","data":{"node_id":"llm","title":"LLM","node_type":"llm","status":"exception","outputs":{"error_message":"branch handled","error_type":"ValueError","text":"予想本文"}}}\n\ndata: {"event":"workflow_finished","workflow_run_id":"wf-ok","data":{"id":"wf-ok","status":"succeeded","exceptions_count":1}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )
  );
  assert(message.state.acked && !message.state.retried, "success with a handled node error still acks");
  const posted = calls.filter((call) => call.url === WEBHOOK).map((call) => JSON.parse(String(call.init.body)));
  assert(posted.length === 1 && posted[0].type === "dify_error" && posted[0].outcome === "succeeded", "success still reports the node error");
  assert(posted[0].category === "node_error" && posted[0].final === true, "handled exception is a final node_error");
  assert(!JSON.stringify(posted[0]).includes("予想本文"), "the notice does not include the node output");
  assert(emails.length === 0, "a node error on success does not email");
}

{
  const { env } = queueEnv();
  const message = fakeMessage({
    targetDate: "2026-10-08",
    venueCode: "09",
    raceNo: 5,
    raceUrl: "https://example.test/down",
  }, 4);
  const calls = await runOne(env, message, async (url, init) => {
    if (url === WEBHOOK) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.type === "dify_error") throw new Error("webhook down");
      return new Response(null, { status: 204 });
    }
    return new Response(
      'data: {"event":"workflow_finished","workflow_run_id":"wf-down","data":{"id":"wf-down","status":"failed","error":"llm exploded"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  });
  const posted = calls.filter((call) => call.url === WEBHOOK).map((call) => JSON.parse(String(call.init.body)).type);
  assert(posted.join(",") === "dify_error,race_failed", `a failed dify_error still allows race_failed, got ${posted.join(",")}`);
  assert(message.state.acked && !message.state.retried, "webhook failure does not change ack");
}

{
  const secret = "predict-secret";
  const seen = [];
  const res = await handleNotifyTest(
    new Request("https://example.test/notify/test?type=dify_error&category=llm_billing_or_quota", { method: "POST" }),
    { NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
    {
      now: occurredAt,
      fetch: async (_url, init) => {
        seen.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      },
    }
  );
  const json = await res.json();
  assert(res.status === 200 && json.type === "dify_error" && json.category === "llm_billing_or_quota", `dify_error test response ${JSON.stringify(json)}`);
  assert(seen[0].test === true && seen[0].suppress_following === true && seen[0].node_errors.length === 1, "dify_error test body is a marked dummy");
  assert(seen[0].date === "2099-01-01" && seen[0].occurred_at_jst === "2026-11-08T16:31:00+09:00", "dify_error test has date and time");

  const originalFetch = globalThis.fetch;
  let posted;
  globalThis.fetch = async (_url, init) => {
    posted = JSON.parse(String(init.body));
    return new Response(null, { status: 204 });
  };
  try {
    const viaWorker = await worker.fetch(
      new Request("https://example.test/notify/test?type=dify_error&category=node_error", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
      }),
      { PREDICT_SECRET: secret, NOTIFY_WEBHOOK_URL: WEBHOOK, NOTIFY_WEBHOOK_KEY: KEY },
      {}
    );
    assert(viaWorker.status === 200, `worker dify_error test is ${viaWorker.status}`);
    assert(posted?.type === "dify_error" && posted.category === "node_error" && posted.test === true, "query category overrides the dummy");
  } finally {
    globalThis.fetch = originalFetch;
  }
  const defaultTest = buildNotifyTestPayload(occurredAt);
  assert(defaultTest.type === "race_failed" && defaultTest.category === "workflow_failed", "default test stays race_failed");
}

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll notify tests passed");
