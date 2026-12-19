#!/usr/bin/env node
/**
 * 最終失敗と一括完了の Webhook、および POST /notify/test。
 * Usage: node --experimental-strip-types scripts/test-notify.mjs
 */

import worker from "../src/index.ts";
import { MemorySeedKv } from "../src/seedStore.ts";
import {
  NOTIFY_ERROR_MAX_CHARS,
  NOTIFY_TIMEOUT_MS,
  buildBatchCompletedPayload,
  buildNotifyTestPayload,
  buildRaceFailedPayload,
  handleNotifyTest,
  notifyBatchCompleted,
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
  assert(!("test" in payload), "a real failure is not marked test");

  const unknown = racePayload({ detail: "一時的な失敗", workflowRunId: "  " });
  assert(unknown.http_status === undefined, "unknown status is omitted");
  assert(!("http_status" in JSON.parse(JSON.stringify(unknown))), "omitted status is not in JSON");
  assert(unknown.run_id === "", "missing run id is an empty string");

  const fromStatus = racePayload({ detail: "error event: status=429 code=rate" });
  assert(fromStatus.http_status === 429, "status=429 is kept");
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
  assert(calls.length === 2 && post, "final failure posts once after Dify");
  const body = JSON.parse(String(post.init.body));
  assert(body.type === "race_failed" && body.test !== true, "queue failure is not a test");
  assert(body.race_key === "20260912-06-08" && body.run_id === "wf-final", `run id from the stream ${body.run_id}`);
  assert(body.attempts === 4 && body.error.includes("llm exploded"), "payload keeps the final attempt");
  assert(new Headers(post.init.headers).get("authorization") === `Bearer ${KEY}`, "queue post uses Bearer");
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

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll notify tests passed");
