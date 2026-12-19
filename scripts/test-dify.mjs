#!/usr/bin/env node
/**
 * Dify streaming 判定の単体テスト。
 * Usage: node --experimental-strip-types scripts/test-dify.mjs
 */

import {
  DIFY_NODE_ERROR_MAX_COUNT,
  DIFY_NODE_ERROR_TEXT_MAX,
  classifyHttpFailure,
  classifySseEvent,
  collectDifyNodeError,
  consumeDifySseStream,
  formatErrorEventDetail,
  isFinalQueueAttempt,
  isTimeoutErrorPayload,
  isWorkflowFinishedSuccess,
  parseSseBlocks,
  shouldRetryOutcome,
  workflowFinishedFailureDetail,
} from "../src/dify.ts";
import { formatDifyFailureEmail } from "../src/notify.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed++;
  } else {
    console.log("OK:", msg);
  }
}

// --- timeout payload ---
assert(
  isTimeoutErrorPayload({
    status: 500,
    message: "Provider timeout / Request timed out",
    code: "provider_error",
  }),
  "provider timeout message is timeout"
);
assert(
  isTimeoutErrorPayload({ message: "Request timed out" }),
  "timed out alone is timeout"
);
assert(
  !isTimeoutErrorPayload({ status: 500, message: "LLM rate limit", code: "provider_error" }),
  "non-timeout provider_error is not timeout"
);

// --- workflow_finished ---
assert(
  isWorkflowFinishedSuccess({
    event: "workflow_finished",
    data: { status: "succeeded", id: "run-1" },
  }),
  "succeeded is success"
);
assert(
  !isWorkflowFinishedSuccess({
    event: "workflow_finished",
    data: { status: "failed", error: "boom" },
  }),
  "failed is not success"
);
assert(
  workflowFinishedFailureDetail({ data: { status: "failed", error: "boom" } }).includes("boom"),
  "failure detail includes error"
);

// --- SSE parse ---
const blocks = parseSseBlocks(`event: ping

data: {"event":"workflow_started","workflow_run_id":"abc"}

event: error
data: {"status":500,"message":"Provider timeout / Request timed out","code":"provider_error"}

data: {"event":"workflow_finished","data":{"status":"succeeded","id":"abc"}}

`);
assert(blocks.length === 3, `parsed 3 data blocks, got ${blocks.length}`);
assert(blocks[0].eventType === "workflow_started", "started event type");
assert(blocks[1].eventType === "error", "SSE event: error");
assert(blocks[2].eventType === "workflow_finished", "finished from data.event");

assert(classifySseEvent("error", blocks[1].data).kind === "timeout", "error event classified timeout");
assert(
  classifySseEvent(null, { event: "error", message: "something else", code: "x" }).kind === "retryable",
  "other error is retryable"
);
assert(classifySseEvent(null, blocks[2].data).kind === "success", "finished succeeded");
assert(classifySseEvent("ping", null).kind === "ignore", "ping ignored");

// --- stream consume ---
function streamFrom(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

const ok = await consumeDifySseStream(
  streamFrom(`data: {"event":"workflow_started","workflow_run_id":"r1"}

data: {"event":"workflow_finished","workflow_run_id":"r1","data":{"status":"succeeded","id":"r1"}}

`)
);
assert(ok.kind === "success" && ok.workflowRunId === "r1", `success stream: ${JSON.stringify(ok)}`);

const timedOut = await consumeDifySseStream(
  streamFrom(`event: error
data: {"status": 500, "message": "Provider timeout / Request timed out", "code": "provider_error"}

`)
);
assert(timedOut.kind === "timeout", `timeout stream: ${timedOut.kind}`);
assert(!shouldRetryOutcome(timedOut), "timeout should not retry");

const failedWf = await consumeDifySseStream(
  streamFrom(`data: {"event":"workflow_finished","data":{"status":"failed","error":"llm exploded"}}

`)
);
assert(failedWf.kind === "retryable", `failed workflow retryable: ${failedWf.kind}`);
assert(shouldRetryOutcome(failedWf), "failed workflow should retry");

const disconnected = await consumeDifySseStream(
  streamFrom(`data: {"event":"workflow_started","workflow_run_id":"r2"}

`)
);
assert(disconnected.kind === "disconnect", `early end is disconnect: ${disconnected.kind}`);
assert(!shouldRetryOutcome(disconnected), "disconnect should not retry");

assert(classifyHttpFailure(504, "timeout").kind === "timeout", "HTTP 504 is timeout");
assert(classifyHttpFailure(429, "slow down").kind === "retryable", "HTTP 429 is retryable");
assert(classifyHttpFailure(500, "err").kind === "retryable", "HTTP 500 is retryable");

assert(!isFinalQueueAttempt(1), "attempt 1 not final");
assert(!isFinalQueueAttempt(3), "attempt 3 not final");
assert(isFinalQueueAttempt(4), "attempt 4 is final with max_retries=3");

const mail = formatDifyFailureEmail({
  targetDate: "2026-09-12",
  venueCode: "06",
  raceNo: 1,
  raceUrl: "https://example.test",
  attempts: 4,
  detail: "error event: boom",
});
assert(mail.subject.includes("Dify失敗") && mail.subject.includes("06"), "dify failure subject");
assert(mail.text.includes("error event: boom") && mail.text.includes("試行回数: 4"), "dify failure body");

assert(formatErrorEventDetail({ status: 500, code: "provider_error", message: "x" }).includes("provider_error"), "format error detail");

assert(classifySseEvent("node_finished", { data: { status: "failed" } }).kind === "ignore", "node_finished does not end the stream");
assert(classifySseEvent("node_retry", { data: { error: "again" } }).kind === "ignore", "node_retry does not end the stream");
assert(classifySseEvent("node_started", { data: { title: "LLM" } }).kind === "ignore", "node_started is ignored");

const exceptionNode = collectDifyNodeError("node_finished", {
  event: "node_finished",
  data: {
    id: "node-exec-1",
    node_id: "llm-1",
    node_type: "llm",
    title: "予想",
    status: "exception",
    error: "provider error",
    outputs: {
      text: "予想本文は通知に入れない",
      error_type: "QuotaExceeded",
      error_message: "You exceeded your current quota",
    },
  },
});
assert(exceptionNode.status === "exception", "exception status is kept");
assert(exceptionNode.error === "QuotaExceeded: You exceeded your current quota", `exception error uses outputs, got ${exceptionNode.error}`);
assert(!exceptionNode.error.includes("予想本文"), "exception error omits output text");
assert(exceptionNode.node_id === "llm-1" && exceptionNode.title === "予想" && exceptionNode.node_type === "llm", "exception keeps node identity");

const succeededNode = collectDifyNodeError("node_finished", {
  data: { node_id: "ok", status: "succeeded", outputs: { text: "予想本文" } },
});
assert(succeededNode == null, "succeeded node is not an error");

const retryNode = collectDifyNodeError("node_retry", {
  data: { node_id: "llm-1", title: "LLM", node_type: "llm", status: "failed", error: "429 RESOURCE_EXHAUSTED", retry_index: 0 },
});
assert(retryNode.status === "retry" && retryNode.retry_index === 0, "node_retry is status retry");
assert(retryNode.error.includes("RESOURCE_EXHAUSTED"), "node_retry keeps the error");

const partial = await consumeDifySseStream(
  streamFrom(`data: {"event":"workflow_started","workflow_run_id":"run-real","data":{"id":"run-real"}}

data: {"event":"node_started","workflow_run_id":"run-real","data":{"id":"node-exec-1","node_id":"llm-1","title":"予想","node_type":"llm"}}

data: {"event":"node_finished","data":{"id":"node-exec-1","node_id":"llm-1","node_type":"llm","title":"予想","status":"exception","outputs":{"text":"予想本文は通知に入れない","error_type":"QuotaExceeded","error_message":"You exceeded your current quota"}}}

data: {"event":"node_retry","workflow_run_id":"run-real","data":{"id":"node-exec-2","node_id":"llm-1","node_type":"llm","title":"予想","error":"temporary","retry_index":1,"status":"failed"}}

data: {"event":"node_finished","workflow_run_id":"run-real","data":{"id":"node-exec-3","node_id":"end","node_type":"end","title":"終了","status":"succeeded","outputs":{"text":"done"}}}

data: {"event":"workflow_finished","workflow_run_id":"run-real","data":{"id":"run-real","status":"partial-succeeded","exceptions_count":1,"error":""}}

`)
);
assert(partial.kind === "retryable", `partial-succeeded stays retryable: ${partial.kind}`);
assert(partial.workflowRunId === "run-real", `run id is not the node execution id: ${partial.workflowRunId}`);
assert(partial.trace.workflowStatus === "partial-succeeded", "trace keeps workflow status");
assert(partial.trace.exceptionsCount === 1, "trace keeps exceptions_count");
assert(partial.trace.nodeErrors.length === 2, `exception and retry are kept, got ${partial.trace.nodeErrors.length}`);
assert(partial.trace.nodeErrors[0].status === "exception" && partial.trace.nodeErrors[0].error.includes("quota"), "first node is the exception");
assert(!JSON.stringify(partial.trace).includes("予想本文"), "trace does not include node output text");
assert(partial.trace.nodeErrors[1].status === "retry" && partial.trace.nodeErrors[1].retry_index === 1, "second node is the retry");

const stoppedOnly = await consumeDifySseStream(
  streamFrom(`data: {"event":"node_finished","workflow_run_id":"run-stop","data":{"node_id":"n1","title":"停止","node_type":"llm","status":"stopped","error":"cancelled"}}

data: {"event":"workflow_finished","workflow_run_id":"run-stop","data":{"id":"run-stop","status":"stopped","exceptions_count":0}}

`)
);
assert(stoppedOnly.kind === "retryable", "stopped workflow is retryable");
assert(stoppedOnly.trace.nodeErrors.length === 1 && stoppedOnly.trace.nodeErrors[0].status === "stopped", "stopped node is collected");
assert(stoppedOnly.trace.exceptionsCount === 0, "zero exceptions_count is kept");

const many = Array.from({ length: DIFY_NODE_ERROR_MAX_COUNT + 3 }, (_, i) => {
  const error = `e${i}-${"x".repeat(DIFY_NODE_ERROR_TEXT_MAX)}`;
  return `data: {"event":"node_finished","data":{"node_id":"n${i}","title":"T${i}","node_type":"llm","status":"failed","error":${JSON.stringify(error)}}}\n\n`;
}).join("");
const capped = await consumeDifySseStream(
  streamFrom(`${many}data: {"event":"workflow_finished","workflow_run_id":"run-cap","data":{"id":"run-cap","status":"failed","error":"boom"}}\n\n`)
);
assert(capped.trace.nodeErrors.length === DIFY_NODE_ERROR_MAX_COUNT, `node errors are capped at ${DIFY_NODE_ERROR_MAX_COUNT}, got ${capped.trace.nodeErrors.length}`);
assert(capped.trace.nodeErrors[0].node_id === "n0", "cap keeps the earliest node");
assert(capped.trace.nodeErrors[0].error.length === DIFY_NODE_ERROR_TEXT_MAX, `node error text is capped, got ${capped.trace.nodeErrors[0].error.length}`);
assert(capped.trace.nodeErrors[0].error.endsWith("..."), "capped node error ends with ellipsis");
assert(!capped.trace.nodeErrors.some((node) => node.node_id === `n${DIFY_NODE_ERROR_MAX_COUNT}`), "nodes past the cap are dropped");

const cleanSuccess = await consumeDifySseStream(
  streamFrom(`data: {"event":"node_finished","workflow_run_id":"run-ok","data":{"node_id":"llm","title":"LLM","node_type":"llm","status":"succeeded","outputs":{"text":"予想本文"}}}

data: {"event":"workflow_finished","workflow_run_id":"run-ok","data":{"id":"run-ok","status":"succeeded","exceptions_count":0}}

`)
);
assert(cleanSuccess.kind === "success" && cleanSuccess.trace.nodeErrors.length === 0, "success without bad nodes has an empty trace");
assert(!JSON.stringify(cleanSuccess.trace).includes("予想本文"), "success trace does not keep outputs");

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll dify tests passed");
