/**
 * Dify の途中エラーを、通知用の category に分ける。
 * 予想の入力や出力はここでは触らない。SSE の本文もここでは読まない。
 */

import { DIFY_QUEUE_MAX_RETRIES, isFinalQueueAttempt } from "./dify.ts";

export type DifyErrorCategory =
  | "llm_billing_or_quota"
  | "rate_limit"
  | "node_error"
  | "timeout"
  | "disconnect"
  | "workflow_failed";

export type DifyErrorNotifyMode = "all" | "final_only" | "off";

export type DifyStreamKind = "success" | "timeout" | "disconnect" | "retryable";

export type DifyNotifyOutcome = "succeeded" | "retrying" | "failed" | "timeout" | "disconnect";

const CATEGORIES: readonly DifyErrorCategory[] = [
  "llm_billing_or_quota",
  "rate_limit",
  "node_error",
  "timeout",
  "disconnect",
  "workflow_failed",
];

/** 課金切れ・クォータ超過。429 のレート制限だけでは一致させない。大文字小文字は見ない。 */
const BILLING_PATTERN = /quota|resource[_\s-]*exhausted|billing|dunning|\b402\b|\bcredits?\b/i;

/** 課金文言が無いときのレート制限。 */
const RATE_LIMIT_PATTERN = /\b429\b|rate[\s-]*limit|too many requests/i;

const WORKFLOW_BAD_STATUS = new Set(["partial-succeeded", "failed", "stopped"]);

export interface CategoryNode {
  status?: string;
  error?: string;
  title?: string;
}

export interface CategoryInput {
  /** ストリームの終わり方。課金切れで failed に書き換える前の値。 */
  outcome: DifyNotifyOutcome;
  workflowStatus?: string;
  nodeErrors?: CategoryNode[];
  detail?: string;
}

export function isDifyErrorCategory(value: string | null | undefined): value is DifyErrorCategory {
  return CATEGORIES.some((category) => category === value);
}

/** 平文の NOTIFY_DIFY_ERROR_MODE。未知の値は all。 */
export function resolveDifyErrorMode(raw: string | undefined): DifyErrorNotifyMode {
  const value = raw?.trim().toLowerCase();
  if (value === "final_only" || value === "off" || value === "all") return value;
  return "all";
}

export function classifyDifyErrorCategory(input: CategoryInput): DifyErrorCategory {
  const text = evidenceText(input);
  if (BILLING_PATTERN.test(text)) return "llm_billing_or_quota";
  if (RATE_LIMIT_PATTERN.test(text)) return "rate_limit";
  if (input.outcome === "timeout") return "timeout";
  if (input.outcome === "disconnect") return "disconnect";
  if (hasNodeFailure(input.nodeErrors)) return "node_error";
  return "workflow_failed";
}

/** dify_error を送る中身があるか。モードと最終回かどうかは見ない。 */
export function hasDifyErrorReason(input: {
  outcome: DifyNotifyOutcome;
  workflowStatus?: string;
  nodeErrors?: CategoryNode[];
}): boolean {
  if (input.outcome === "timeout" || input.outcome === "disconnect") return true;
  if (input.workflowStatus && WORKFLOW_BAD_STATUS.has(input.workflowStatus)) return true;
  return hasNodeFailure(input.nodeErrors);
}

export interface DifyAttemptInput {
  streamKind: DifyStreamKind;
  attempts: number;
  mode?: string;
  workflowStatus?: string;
  nodeErrors?: CategoryNode[];
  detail: string;
  maxRetries?: number;
}

export interface DifyAttemptDecision {
  category: DifyErrorCategory;
  /** この試行でリトライを終えるか */
  final: boolean;
  /** 通知の outcome。課金切れは failed */
  outcome: DifyNotifyOutcome;
  sendDifyError: boolean;
  sendRaceFailed: boolean;
  retry: boolean;
  /** race_failed の error。課金切れのときはノードの文も足す */
  raceFailedDetail: string;
}

/**
 * 1 試行の終わりに、リトライするかと、どの通知を送るかを決める。
 * 課金切れはやり直しても直らないので、回数に関係なく最終失敗にする。
 */
export function decideDifyAttempt(input: DifyAttemptInput): DifyAttemptDecision {
  const mode = resolveDifyErrorMode(input.mode);
  const maxRetries = input.maxRetries ?? DIFY_QUEUE_MAX_RETRIES;
  const streamEnds = input.streamKind !== "retryable";
  const finalBeforeBilling = streamEnds || isFinalQueueAttempt(input.attempts, maxRetries);
  const streamOutcome = outcomeOf(input.streamKind, finalBeforeBilling);
  const category = classifyDifyErrorCategory({
    outcome: streamOutcome,
    workflowStatus: input.workflowStatus,
    nodeErrors: input.nodeErrors,
    detail: input.detail,
  });
  const final = finalBeforeBilling || category === "llm_billing_or_quota";
  const outcome = category === "llm_billing_or_quota" ? "failed" : outcomeOf(input.streamKind, final);
  const sendDifyError =
    mode !== "off" &&
    (mode === "all" || final) &&
    hasDifyErrorReason({
      outcome: streamOutcome,
      workflowStatus: input.workflowStatus,
      nodeErrors: input.nodeErrors,
    });
  const sendRaceFailed =
    category === "llm_billing_or_quota" || (input.streamKind === "retryable" && final);
  return {
    category,
    final,
    outcome,
    sendDifyError,
    sendRaceFailed,
    retry: input.streamKind === "retryable" && !final,
    raceFailedDetail:
      category === "llm_billing_or_quota"
        ? billingFailureDetail(input.detail, input.nodeErrors)
        : input.detail,
  };
}

export function billingFailureDetail(detail: string, nodeErrors: CategoryNode[] | undefined): string {
  const node = nodeErrors?.find((item) => item.error?.trim());
  const nodePart = node ? [node.title?.trim(), node.error?.trim()].filter(Boolean).join(": ") : "";
  const parts = ["llm_billing_or_quota"];
  if (nodePart) parts.push(nodePart);
  const trimmed = detail.trim();
  if (trimmed && trimmed !== nodePart) parts.push(trimmed);
  return parts.join(" | ");
}

function outcomeOf(kind: DifyStreamKind, final: boolean): DifyNotifyOutcome {
  if (kind === "success") return "succeeded";
  if (kind === "timeout") return "timeout";
  if (kind === "disconnect") return "disconnect";
  return final ? "failed" : "retrying";
}

function hasNodeFailure(nodeErrors: CategoryNode[] | undefined): boolean {
  return (nodeErrors ?? []).some((node) => {
    const status = node.status ?? "";
    return status === "failed" || status === "exception" || status === "retry";
  });
}

function evidenceText(input: CategoryInput): string {
  const parts = [input.detail ?? ""];
  for (const node of input.nodeErrors ?? []) {
    if (node.error) parts.push(node.error);
  }
  return parts.join("\n");
}

/** 同じ開催日の課金切れ通知を、最初の 1 件だけにする。TTL は秒。 */
export const DIFY_BILLING_NOTIFY_TTL_SECONDS = 48 * 60 * 60;

export const DIFY_BILLING_NOTIFY_KEY_PREFIX = "dify_billing_notified:";

export interface BillingKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export function billingNotifyKey(date: string): string {
  const clean = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "unknown";
  return `${DIFY_BILLING_NOTIFY_KEY_PREFIX}${clean}`;
}

/**
 * 開催日につき 1 回だけ通知してよいか。
 * 印が既にあれば deliver は false。書き込みは、印が無いとき 1 回だけ。
 * 同じインスタンスの並列実行は日付ごとに直列にして、同時に 2 件書かない。
 * KV が読めないときは、そのインスタンスの最初の 1 件だけ通し、あとは省く。
 */
export async function claimDailyBillingAlert(
  kv: BillingKv | undefined,
  date: string,
  now = Date.now()
): Promise<{ deliver: boolean }> {
  const store = kv ?? missingKv;
  return withDateLock(store, date, () => claimUnlocked(kv, date, now));
}

// 日付の印だけを、KV バインディングごと覚える。リクエスト本文は持たない。
// 同じバッチの並列実行が、KV の読み取り直後に二重に書かないようにする。
const missingKv = {};
const missingMemory = new Map<string, number>();
const rememberedByKv = new WeakMap<object, Map<string, number>>();
const chainsByKv = new WeakMap<object, Map<string, Promise<void>>>();

async function claimUnlocked(
  kv: BillingKv | undefined,
  date: string,
  now: number
): Promise<{ deliver: boolean }> {
  const memory = kv ? rememberedMap(kv) : missingMemory;
  const until = memory.get(date);
  if (until != null && until > now) return { deliver: false };
  if (until != null) memory.delete(date);

  const ttlMs = DIFY_BILLING_NOTIFY_TTL_SECONDS * 1000;
  if (!kv) {
    memory.set(date, now + ttlMs);
    return { deliver: true };
  }

  const key = billingNotifyKey(date);
  try {
    const existing = await kv.get(key);
    if (existing) {
      memory.set(date, now + ttlMs);
      return { deliver: false };
    }
  } catch {
    console.error(JSON.stringify({ event: "dify_billing_kv_failed", op: "get" }));
    memory.set(date, now + ttlMs);
    return { deliver: true };
  }

  try {
    await kv.put(key, new Date(now).toISOString(), {
      expirationTtl: DIFY_BILLING_NOTIFY_TTL_SECONDS,
    });
  } catch {
    console.error(JSON.stringify({ event: "dify_billing_kv_failed", op: "put" }));
    memory.set(date, now + ttlMs);
    return { deliver: true };
  }

  memory.set(date, now + ttlMs);
  return { deliver: true };
}

function rememberedMap(kv: object): Map<string, number> {
  let map = rememberedByKv.get(kv);
  if (!map) {
    map = new Map();
    rememberedByKv.set(kv, map);
  }
  return map;
}

async function withDateLock<T>(kv: object, date: string, fn: () => Promise<T>): Promise<T> {
  let chains = chainsByKv.get(kv);
  if (!chains) {
    chains = new Map();
    chainsByKv.set(kv, chains);
  }
  const prev = chains.get(date) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  chains.set(date, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (chains.get(date) === tail) chains.delete(date);
  }
}
