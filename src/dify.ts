/**
 * Dify Workflow API（streaming）の呼び出しと結果判定。
 *
 * - 成功: workflow_finished かつ status=succeeded
 * - タイムアウト系 error / 接続切断: ack（リトライしない）
 * - それ以外の失敗: リトライ
 *
 * node_finished / node_retry は成功判定を変えない。通知用に trace へ集めるだけ。
 * ノードの inputs や outputs 本文は持たない。
 */

export const DIFY_QUEUE_MAX_RETRIES = 3; // wrangler.jsonc の max_retries と揃える

/** 通知に載せるノードエラーの件数。超えた分は捨てる。 */
export const DIFY_NODE_ERROR_MAX_COUNT = 12;
/** node_id / title / node_type の上限。 */
export const DIFY_NODE_LABEL_MAX = 80;
/** ノード error の上限。 */
export const DIFY_NODE_ERROR_TEXT_MAX = 240;

export interface DifyNodeError {
  node_id: string;
  title: string;
  node_type: string;
  status: string;
  error: string;
  retry_index?: number;
}

export interface DifyStreamTrace {
  workflowStatus?: string;
  exceptionsCount?: number;
  nodeErrors: DifyNodeError[];
}

export interface DifyRunOutcome {
  kind: "success" | "timeout" | "disconnect" | "retryable";
  workflowRunId?: string;
  detail: string;
  /** ストリームを読んだときだけ付く。HTTP 失敗のときは無い。 */
  trace?: DifyStreamTrace;
}

export interface DifyRunInput {
  apiUrl: string;
  apiKey: string;
  raceUrl: string;
  remarks: string;
  query: string;
  user?: string;
}

/** タイムアウト扱いにする error イベントか（文言は揺れうるので部分一致） */
export function isTimeoutErrorPayload(payload: unknown): boolean {
  const obj = asRecord(payload);
  if (!obj) return false;
  const message = collectErrorText(obj);
  if (/timed?\s*out|timeout/i.test(message)) return true;
  return false;
}

/** workflow_finished の成功判定 */
export function isWorkflowFinishedSuccess(payload: unknown): boolean {
  const obj = asRecord(payload);
  if (!obj) return false;
  const data = asRecord(obj.data) ?? obj;
  const status = typeof data.status === "string" ? data.status : "";
  return status === "succeeded";
}

export function workflowFinishedFailureDetail(payload: unknown): string {
  const obj = asRecord(payload);
  const data = asRecord(obj?.data) ?? obj ?? {};
  const status = typeof data.status === "string" ? data.status : "unknown";
  const error = typeof data.error === "string" ? data.error : "";
  return error ? `workflow_finished status=${status}: ${error}` : `workflow_finished status=${status}`;
}

export function formatErrorEventDetail(payload: unknown): string {
  const obj = asRecord(payload);
  if (!obj) return "error event";
  const status = obj.status != null ? String(obj.status) : "";
  const code = typeof obj.code === "string" ? obj.code : "";
  const message = collectErrorText(obj);
  return [status && `status=${status}`, code && `code=${code}`, message]
    .filter(Boolean)
    .join(" ");
}

/**
 * SSE テキストをイベント配列に分解（テスト用にも公開）。
 * `event:` 行と data JSON 内の `event` の両方を扱う。
 */
export function parseSseBlocks(text: string): Array<{ eventType: string | null; data: unknown; rawData: string }> {
  const blocks = text.replace(/\r\n/g, "\n").split("\n\n");
  const out: Array<{ eventType: string | null; data: unknown; rawData: string }> = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventType: string | null = null;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        eventType = line.slice("event:".length).trim() || null;
        continue;
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length === 0) continue; // ping など
    const rawData = dataLines.join("\n");
    let data: unknown = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // 非 JSON はそのまま
    }
    const dataObj = asRecord(data);
    if (!eventType && dataObj && typeof dataObj.event === "string") {
      eventType = dataObj.event;
    }
    out.push({ eventType, data, rawData });
  }
  return out;
}

/**
 * 1 件分の SSE ストリームを読んで結果を決める。
 * 切断（本文途中終了・読取例外）は disconnect。
 * 終わった理由とは別に、異常なノードと workflow_finished の status を trace に残す。
 */
export async function consumeDifySseStream(
  body: ReadableStream<Uint8Array> | null
): Promise<DifyRunOutcome> {
  if (!body) {
    return { kind: "disconnect", detail: "empty response body", trace: emptyTrace() };
  }

  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let workflowRunId: string | undefined;
  const trace = emptyTrace();

  const absorb = (ev: { eventType: string | null; data: unknown }) => {
    const id = extractWorkflowRunId(ev.data, ev.eventType);
    if (id) workflowRunId = id;
    const node = collectDifyNodeError(ev.eventType, ev.data);
    if (node) rememberNodeError(trace, node);
    const finished = collectWorkflowFinishedMeta(ev.eventType, ev.data);
    if (!finished) return;
    if (finished.status) trace.workflowStatus = finished.status;
    if (finished.exceptionsCount != null) trace.exceptionsCount = finished.exceptionsCount;
  };

  const finish = (outcome: DifyRunOutcome): DifyRunOutcome => {
    const runId = workflowRunId ?? outcome.workflowRunId;
    return { ...outcome, ...(runId ? { workflowRunId: runId } : {}), trace };
  };

  const applyEvents = (chunk: string): DifyRunOutcome | null => {
    for (const ev of parseSseBlocks(chunk)) {
      absorb(ev);
      const outcome = classifySseEvent(ev.eventType, ev.data);
      if (outcome.kind === "ignore") continue;
      return finish(outcome);
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      if (parts.length > 0) {
        const decided = applyEvents(`${parts.join("\n\n")}\n\n`);
        if (decided) return decided;
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      const decided = applyEvents(`${buffer}\n\n`);
      if (decided) return decided;
    }
  } catch (error) {
    return finish({
      kind: "disconnect",
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return finish({
    kind: "disconnect",
    detail: workflowRunId
      ? `stream ended without workflow_finished (workflow_run_id=${workflowRunId})`
      : "stream ended without workflow_finished",
  });
}

/**
 * node_finished の failed / exception / stopped と、node_retry を 1 件にする。
 * exception の error は outputs.error_type と outputs.error_message。本文は入れない。
 * node_retry の status は "retry"。
 */
export function collectDifyNodeError(eventType: string | null, payload: unknown): DifyNodeError | null {
  const obj = asRecord(payload);
  const type = (eventType ?? (typeof obj?.event === "string" ? obj.event : "")).toLowerCase();
  const data = asRecord(obj?.data) ?? obj;
  if (!data) return null;

  if (type === "node_retry") {
    const retryIndex = integerField(data.retry_index);
    return {
      node_id: stringField(data.node_id),
      title: stringField(data.title),
      node_type: stringField(data.node_type),
      status: "retry",
      error: stringField(data.error),
      ...(retryIndex == null ? {} : { retry_index: retryIndex }),
    };
  }

  if (type !== "node_finished") return null;
  const status = stringField(data.status).toLowerCase();
  if (status !== "failed" && status !== "exception" && status !== "stopped") return null;
  return {
    node_id: stringField(data.node_id),
    title: stringField(data.title),
    node_type: stringField(data.node_type),
    status,
    error: status === "exception" ? exceptionErrorText(data) : stringField(data.error),
  };
}

export function collectWorkflowFinishedMeta(
  eventType: string | null,
  payload: unknown
): { status?: string; exceptionsCount?: number } | null {
  const obj = asRecord(payload);
  const type = (eventType ?? (typeof obj?.event === "string" ? obj.event : "")).toLowerCase();
  if (type !== "workflow_finished") return null;
  const data = asRecord(obj?.data) ?? obj;
  if (!data) return null;
  const status = typeof data.status === "string" ? data.status : undefined;
  const exceptionsCount = typeof data.exceptions_count === "number" && Number.isFinite(data.exceptions_count)
    ? data.exceptions_count
    : undefined;
  return { status, exceptionsCount };
}

type Classified = DifyRunOutcome | { kind: "ignore" };

export function classifySseEvent(eventType: string | null, data: unknown): Classified {
  const type = (eventType ?? (asRecord(data)?.event as string | undefined) ?? "").toLowerCase();

  if (!type || type === "ping") return { kind: "ignore" };

  if (type === "error") {
    const detail = formatErrorEventDetail(data);
    if (isTimeoutErrorPayload(data)) {
      return { kind: "timeout", detail };
    }
    return { kind: "retryable", detail: `error event: ${detail}` };
  }

  if (type === "workflow_finished") {
    if (isWorkflowFinishedSuccess(data)) {
      const id = extractWorkflowRunId(data);
      return { kind: "success", workflowRunId: id, detail: "workflow_finished succeeded" };
    }
    return { kind: "retryable", detail: workflowFinishedFailureDetail(data) };
  }

  return { kind: "ignore" };
}

/** HTTP ステータスから初期判定（ストリーム開始前） */
export function classifyHttpFailure(status: number, bodyText: string): DifyRunOutcome {
  // エッジ／ゲートウェイのタイムアウトっぽいもの
  if (status === 408 || status === 504 || status === 524) {
    return { kind: "timeout", detail: `HTTP ${status}: ${trimBody(bodyText)}` };
  }
  return { kind: "retryable", detail: `HTTP ${status}: ${trimBody(bodyText)}` };
}

export async function runDifyWorkflowStreaming(input: DifyRunInput): Promise<DifyRunOutcome> {
  let res: Response;
  try {
    res = await fetch(input.apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        inputs: {
          url: input.raceUrl,
          remarks: input.remarks,
        },
        query: input.query,
        response_mode: "streaming",
        user: input.user ?? "cloudflare-queue-worker",
      }),
    });
  } catch (error) {
    return {
      kind: "disconnect",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return classifyHttpFailure(res.status, errText);
  }

  return consumeDifySseStream(res.body);
}

/** リトライしてよいか。success / timeout / disconnect は不可 */
export function shouldRetryOutcome(outcome: DifyRunOutcome): boolean {
  return outcome.kind === "retryable";
}

/** attempts は 1 始まり。max_retries=3 なら 4 回目が最終 */
export function isFinalQueueAttempt(attempts: number, maxRetries = DIFY_QUEUE_MAX_RETRIES): boolean {
  return attempts > maxRetries;
}

function emptyTrace(): DifyStreamTrace {
  return { nodeErrors: [] };
}

function rememberNodeError(trace: DifyStreamTrace, error: DifyNodeError): void {
  if (trace.nodeErrors.length >= DIFY_NODE_ERROR_MAX_COUNT) return;
  const clipped: DifyNodeError = {
    node_id: clipField(error.node_id, DIFY_NODE_LABEL_MAX),
    title: clipField(error.title, DIFY_NODE_LABEL_MAX),
    node_type: clipField(error.node_type, DIFY_NODE_LABEL_MAX),
    status: clipField(error.status, DIFY_NODE_LABEL_MAX),
    error: clipField(error.error, DIFY_NODE_ERROR_TEXT_MAX),
  };
  if (error.retry_index != null) clipped.retry_index = error.retry_index;
  trace.nodeErrors.push(clipped);
}

function exceptionErrorText(data: Record<string, unknown>): string {
  const outputs = asRecord(data.outputs);
  const errorType = outputs ? stringField(outputs.error_type) : "";
  const errorMessage = outputs ? stringField(outputs.error_message) : "";
  if (errorType && errorMessage) return `${errorType}: ${errorMessage}`;
  if (errorMessage) return errorMessage;
  if (errorType) return errorType;
  return stringField(data.error);
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function integerField(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

function clipField(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  if (max <= 3) return flat.slice(0, max);
  return `${flat.slice(0, max - 3)}...`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function collectErrorText(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof obj.message === "string") parts.push(obj.message);
  if (typeof obj.error === "string") parts.push(obj.error);
  const data = asRecord(obj.data);
  if (data) {
    if (typeof data.message === "string") parts.push(data.message);
    if (typeof data.error === "string") parts.push(data.error);
  }
  return parts.join(" ");
}

function extractWorkflowRunId(payload: unknown, eventType?: string | null): string | undefined {
  const obj = asRecord(payload);
  if (!obj) return undefined;
  if (typeof obj.workflow_run_id === "string" && obj.workflow_run_id.trim()) {
    return obj.workflow_run_id.trim();
  }
  const type = (eventType ?? (typeof obj.event === "string" ? obj.event : "")).toLowerCase();
  // node_* の data.id はノード実行 ID。workflow run id ではない。
  if (type.startsWith("node_")) return undefined;
  const data = asRecord(obj.data);
  if (data && typeof data.id === "string" && data.id.trim()) return data.id.trim();
  return undefined;
}

function trimBody(text: string, max = 300): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
