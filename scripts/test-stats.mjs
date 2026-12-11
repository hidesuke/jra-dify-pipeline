#!/usr/bin/env node
/**
 * /stats/jockey-trainer の GET / HEAD / POST と KV キー。
 * Usage: node --experimental-strip-types scripts/test-stats.mjs
 */

import worker from "../src/index.ts";
import { listVenueSeedRecords, MemorySeedKv } from "../src/seedStore.ts";
import {
  JOCKEY_TRAINER_STATS_KEY,
  JOCKEY_TRAINER_STATS_MAX_BYTES,
  JOCKEY_TRAINER_STATS_PREV_KEY,
} from "../src/stats.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed++;
  } else {
    console.log("OK:", msg);
  }
}

const secret = "test-secret";

function person(name, starts, top3, k, prior, tier) {
  return {
    name,
    starts,
    top3,
    place_rate: top3 / starts,
    shrunk_rate: (top3 + k * prior) / (starts + k),
    tier,
  };
}

function people(prefix, label, count, starts, top3, k, prior, tier) {
  const out = {};
  for (let i = 0; i < count; i++) {
    out[`${prefix}${i}`] = person(`${label}${i}`, starts, top3, k, prior, tier);
  }
  return out;
}

function buildPayload(over = {}) {
  const k = over.shrinkage_k ?? 10;
  const prior = over.prior_place_rate ?? 0.3;
  const minStarts = over.min_starts ?? 10;
  const starts = over.starts ?? Math.max(minStarts, 20);
  const top3 = over.top3 ?? Math.min(6, starts);
  const tier = over.tier ?? "mid";
  const jockeyCount = over.jockeyCount ?? 100;
  const trainerCount = over.trainerCount ?? 100;
  const updatedAt = over.updated_at ?? "2026-12-01T00:00:00.000Z";
  const dataThrough = over.data_through ?? "2026-11-30";
  return {
    schema_version: over.schema_version ?? 1,
    updated_at: updatedAt,
    data_through: dataThrough,
    source: over.source ?? "集計",
    window: over.window ?? { days: over.days ?? 365, min_starts: minStarts, scope: over.scope ?? "中央" },
    shrinkage_k: k,
    prior_place_rate: prior,
    tier_thresholds: over.tier_thresholds ?? { high: 0.4, low: 0.2 },
    jockeys: over.jockeys ?? people("j", "騎手", jockeyCount, starts, top3, k, prior, tier),
    trainers: over.trainers ?? people("t", "調教師", trainerCount, starts, top3, k, prior, tier),
    ...(over.extra ?? {}),
  };
}

function envOf(kv) {
  return {
    PREDICT_SECRET: secret,
    CHECKSUM_SEED: kv,
    DIFY_API_KEY: "test-key",
    DIFY_API_URL: "https://dify.example/v1/workflows/run",
  };
}

async function call(path, env, init) {
  const res = await worker.fetch(new Request(`https://example.test${path}`, init), env, {});
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, text, json, headers: res.headers };
}

function authed(init = {}) {
  return {
    ...init,
    headers: { Authorization: `Bearer ${secret}`, ...(init.headers ?? {}) },
  };
}

async function postJson(kv, payload, query = "") {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return call(`/stats/jockey-trainer${query}`, envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }));
}

assert(!JOCKEY_TRAINER_STATS_KEY.startsWith("checksum_seed:"), "stats key is outside the checksum_seed: prefix");
assert(
  !JOCKEY_TRAINER_STATS_PREV_KEY.startsWith("checksum_seed:"),
  "previous stats key is outside the checksum_seed: prefix"
);
assert(JOCKEY_TRAINER_STATS_MAX_BYTES === 256 * 1024, "body limit is 256KB");

{
  const denied = await call("/stats/jockey-trainer", envOf(new MemorySeedKv()));
  assert(denied.status === 401, `GET without credentials is 401, got ${denied.status}`);
  const emptyObject = await postJson(new MemorySeedKv(), {});
  assert(emptyObject.status === 400, `empty object is 400, got ${emptyObject.status}`);
  const barePost = await call("/stats/jockey-trainer", envOf(new MemorySeedKv()), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert(barePost.status === 401, `POST without credentials is 401, got ${barePost.status}`);
  const wrong = await call("/stats/jockey-trainer", envOf(new MemorySeedKv()), {
    headers: { Authorization: "Bearer wrong-secret" },
  });
  assert(wrong.status === 401, `wrong bearer is 401, got ${wrong.status}`);
}

{
  const noKv = await call("/stats/jockey-trainer", { PREDICT_SECRET: secret }, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert(noKv.status === 503, `GET without KV is 503, got ${noKv.status}`);
  const noKvPost = await call("/stats/jockey-trainer", { PREDICT_SECRET: secret }, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify(buildPayload()),
  });
  assert(noKvPost.status === 503, `valid POST without KV is 503, got ${noKvPost.status} ${noKvPost.text}`);
}

{
  const kv = new MemorySeedKv();
  await kv.put(
    "checksum_seed:06:2026:04",
    JSON.stringify({
      seed: 0x4b,
      formulaVersion: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      venueCode: "06",
      year: 2026,
      kai: 4,
    })
  );
  await kv.put("dify_concurrency", JSON.stringify({ concurrency: 4 }));

  const missing = await call("/stats/jockey-trainer", envOf(kv), authed());
  assert(missing.status === 404, `empty KV is 404, got ${missing.status}`);
  assert(missing.text === '{"error":"not_found"}', `404 body ${missing.text}`);
  assert(missing.headers.get("content-type") === "application/json; charset=utf-8", "404 is JSON");
  assert(!missing.headers.has("x-stats-updated-at"), "404 has no X-Stats-Updated-At");
  assert(missing.headers.get("x-robots-tag")?.includes("noindex"), "404 is noindex");

  const headMissing = await call("/stats/jockey-trainer", envOf(kv), authed({ method: "HEAD" }));
  assert(headMissing.status === 404, `HEAD empty is 404, got ${headMissing.status}`);
  assert(headMissing.text === "", "HEAD 404 has an empty body");
  assert(headMissing.headers.get("content-type") === "application/json; charset=utf-8", "HEAD 404 keeps JSON content type");

  const base = Date.now() - 10 * 24 * 60 * 60 * 1000;
  const iso = (offsetMs) => new Date(base + offsetMs).toISOString();
  const ymd = (offsetMs) => new Date(base + offsetMs).toISOString().slice(0, 10);
  const plus9 = (isoUtc) =>
    new Date(Date.parse(isoUtc) + 9 * 60 * 60 * 1000).toISOString().replace("Z", "+09:00");
  const day = 24 * 60 * 60 * 1000;

  const firstBody = buildPayload({
    updated_at: iso(0),
    data_through: ymd(0),
    extra: { note: "keep" },
  });
  const firstRaw = JSON.stringify(firstBody);
  const created = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: firstRaw,
  }));
  assert(created.status === 200, `POST create ${created.status} ${created.text}`);
  assert(created.json?.ok === true, "POST ok");
  assert(created.json?.jockeys === 100 && created.json?.trainers === 100, `counts ${created.text}`);
  assert(created.json?.bytes === new TextEncoder().encode(firstRaw).byteLength, `bytes ${created.json?.bytes}`);
  assert(created.json?.updated_at === firstBody.updated_at, "echoes updated_at");
  assert(created.json?.previous_updated_at === null, "first write has no previous");
  assert((await kv.get(JOCKEY_TRAINER_STATS_PREV_KEY)) == null, "no previous key on first write");

  const got = await call("/stats/jockey-trainer", envOf(kv), authed());
  assert(got.status === 200, `GET ${got.status}`);
  assert(got.text === firstRaw, "GET returns the stored JSON unchanged");
  assert(got.json?.note === "keep", "unknown fields are preserved");
  assert(got.headers.get("content-type") === "application/json; charset=utf-8", `content-type ${got.headers.get("content-type")}`);
  assert(got.headers.get("cache-control") === "private, max-age=300", `cache-control ${got.headers.get("cache-control")}`);
  assert(got.headers.get("x-stats-updated-at") === firstBody.updated_at, "X-Stats-Updated-At");
  assert(got.headers.get("x-robots-tag")?.includes("noindex"), "GET is noindex");

  const head = await call("/stats/jockey-trainer/", envOf(kv), authed({ method: "HEAD" }));
  assert(head.status === 200, `HEAD ${head.status}`);
  assert(head.text === "", "HEAD 200 has an empty body");
  assert(head.headers.get("cache-control") === "private, max-age=300", "HEAD cache-control");
  assert(head.headers.get("x-stats-updated-at") === firstBody.updated_at, "HEAD X-Stats-Updated-At");
  assert(head.headers.get("x-robots-tag")?.includes("noindex"), "HEAD is noindex");

  const second = buildPayload({ updated_at: iso(day), data_through: ymd(day) });
  const secondRaw = JSON.stringify(second);
  const updated = await postJson(kv, second);
  assert(updated.status === 200, `newer POST ${updated.status} ${updated.text}`);
  assert(updated.json?.previous_updated_at === firstBody.updated_at, `previous_updated_at ${updated.text}`);
  assert((await kv.get(JOCKEY_TRAINER_STATS_PREV_KEY)) === firstRaw, "previous key keeps the prior document");
  assert((await kv.get(JOCKEY_TRAINER_STATS_KEY)) === secondRaw, "current key is the new document");

  const sameInstant = buildPayload({ updated_at: plus9(iso(day)), data_through: ymd(day) });
  const same = await postJson(kv, sameInstant);
  assert(same.status === 200, `equal instant with a different offset is not a conflict, got ${same.status} ${same.text}`);

  const older = buildPayload({ updated_at: iso(day - 1000), data_through: ymd(0) });
  const conflict = await postJson(kv, older);
  assert(conflict.status === 409, `older updated_at is 409, got ${conflict.status} ${conflict.text}`);
  assert(typeof conflict.json?.message === "string" && conflict.json.message.length > 0, "409 has a Japanese reason");
  assert(conflict.json?.stored_updated_at === sameInstant.updated_at, `stored_updated_at ${conflict.text}`);
  assert((await kv.get(JOCKEY_TRAINER_STATS_KEY)) === JSON.stringify(sameInstant), "409 does not overwrite");

  const forcedWrong = await postJson(kv, older, "?force=true");
  assert(forcedWrong.status === 409, `force=true does not override, got ${forcedWrong.status}`);
  const forced = await postJson(kv, older, "?force=1");
  assert(forced.status === 200, `force=1 overwrites older updated_at, got ${forced.status} ${forced.text}`);
  assert(forced.json?.updated_at === older.updated_at, "forced write echoes the older updated_at");
  assert((await kv.get(JOCKEY_TRAINER_STATS_KEY)) === JSON.stringify(older), "force=1 stores the older document");

  const upper = buildPayload({
    jockeyCount: 400,
    trainerCount: 500,
    updated_at: iso(2 * day),
    data_through: ymd(2 * day),
  });
  const upperRes = await postJson(kv, upper);
  assert(upperRes.status === 200 && upperRes.json?.jockeys === 400 && upperRes.json?.trainers === 500, `upper bounds ${upperRes.status} ${upperRes.text}`);

  const edges = buildPayload({
    prior_place_rate: 0,
    shrinkage_k: 0.5,
    updated_at: iso(3 * day),
    data_through: ymd(3 * day),
    tier_thresholds: { high: 1, low: 0 },
  });
  edges.jockeys.j0.tier = "high";
  edges.jockeys.j1.tier = "low";
  const edgeRes = await postJson(kv, edges);
  assert(edgeRes.status === 200, `boundary rates and tiers ${edgeRes.status} ${edgeRes.text}`);

  const priorOne = buildPayload({
    prior_place_rate: 1,
    updated_at: iso(4 * day),
    data_through: ymd(4 * day),
  });
  assert((await postJson(kv, priorOne)).status === 200, "prior_place_rate 1 is accepted");

  const within = buildPayload({ updated_at: iso(5 * day), data_through: ymd(5 * day) });
  const expected = within.jockeys.j0.shrunk_rate;
  within.jockeys.j0.shrunk_rate = expected + 0.001;
  assert((await postJson(kv, within)).status === 200, "shrunk_rate within 0.001 is accepted");

  const soon = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
  const soonDay = new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const nearFuture = buildPayload({ updated_at: soon, data_through: soonDay });
  assert((await postJson(kv, nearFuture)).status === 200, `timestamp within one day is accepted (${soon})`);

  const leap = buildPayload({ updated_at: "2024-02-29T12:00:00Z", data_through: "2024-02-29" });
  const leapRes = await postJson(kv, leap, "?force=1");
  assert(leapRes.status === 200, `leap day in the past is accepted, got ${leapRes.status} ${leapRes.text}`);

  async function rejects(payload, fragment, query = "") {
    const before = await kv.get(JOCKEY_TRAINER_STATS_KEY);
    const res = await postJson(kv, payload, query);
    const after = await kv.get(JOCKEY_TRAINER_STATS_KEY);
    assert(res.status === 400, `${fragment} → 400, got ${res.status} ${res.text}`);
    assert(typeof res.json?.message === "string" && res.json.message.includes(fragment), `${fragment} message ${res.text}`);
    assert(after === before, `${fragment} does not write`);
  }

  await rejects(buildPayload({ schema_version: 2 }), "schema_version");
  await rejects(buildPayload({ schema_version: "1" }), "schema_version");
  await rejects(buildPayload({ updated_at: "2026-12-01" }), "updated_at");
  await rejects(buildPayload({ updated_at: "2026-02-31T00:00:00Z" }), "updated_at");
  await rejects(buildPayload({ updated_at: "2026-12-01T00:00:00" }), "updated_at");
  const tooLate = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
  await rejects(buildPayload({ updated_at: tooLate }), "updated_at");
  await rejects(buildPayload({ data_through: "2026/11/30" }), "data_through");
  await rejects(buildPayload({ data_through: "2026-02-31" }), "data_through");
  await rejects(buildPayload({ data_through: "2026-02-29" }), "data_through");
  const farDay = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await rejects(buildPayload({ data_through: farDay }), "data_through");
  await rejects(buildPayload({ source: "" }), "source");
  await rejects(buildPayload({ source: "   " }), "source");
  await rejects(buildPayload({ window: [] }), "window はオブジェクト");
  await rejects(buildPayload({ days: 0 }), "window.days");
  await rejects(buildPayload({ days: -1 }), "window.days");
  await rejects(buildPayload({ days: 1.5 }), "window.days");
  await rejects(buildPayload({ min_starts: 0 }), "window.min_starts");
  await rejects(buildPayload({ scope: "" }), "window.scope");
  await rejects(buildPayload({ shrinkage_k: 0 }), "shrinkage_k");
  await rejects(buildPayload({ shrinkage_k: -1 }), "shrinkage_k");
  await rejects(buildPayload({ prior_place_rate: -0.01 }), "prior_place_rate");
  await rejects(buildPayload({ prior_place_rate: 1.01 }), "prior_place_rate");
  await rejects(buildPayload({ tier_thresholds: { high: 0.2, low: 0.2 } }), "tier_thresholds");
  await rejects(buildPayload({ tier_thresholds: { high: 0.2, low: 0.4 } }), "tier_thresholds");
  await rejects(buildPayload({ tier_thresholds: { high: 1.1, low: 0 } }), "tier_thresholds");
  await rejects(buildPayload({ jockeyCount: 99 }), "jockeys");
  await rejects(buildPayload({ jockeyCount: 401 }), "jockeys");
  await rejects(buildPayload({ trainerCount: 99 }), "trainers");
  await rejects(buildPayload({ trainerCount: 501 }), "trainers");
  await rejects(buildPayload({ jockeys: [] }), "jockeys");

  const emptyKey = buildPayload();
  emptyKey.jockeys[""] = emptyKey.jockeys.j0;
  delete emptyKey.jockeys.j99;
  await rejects(emptyKey, "空のキー");
  const blankKey = buildPayload();
  blankKey.trainers["  "] = blankKey.trainers.t0;
  delete blankKey.trainers.t99;
  await rejects(blankKey, "空のキー");

  const badEntry = buildPayload();
  badEntry.jockeys.j0 = "nope";
  await rejects(badEntry, "jockeys.j0");
  const noName = buildPayload();
  noName.jockeys.j0.name = "";
  await rejects(noName, "name");
  const lowStarts = buildPayload();
  lowStarts.jockeys.j0.starts = 9;
  await rejects(lowStarts, "starts");
  const floatStarts = buildPayload();
  floatStarts.jockeys.j0.starts = 20.5;
  await rejects(floatStarts, "starts");
  const top3High = buildPayload();
  top3High.jockeys.j0.top3 = 21;
  await rejects(top3High, "top3");
  const top3Neg = buildPayload();
  top3Neg.trainers.t0.top3 = -1;
  await rejects(top3Neg, "top3");
  const rate = buildPayload();
  rate.jockeys.j0.place_rate = 1.2;
  await rejects(rate, "place_rate");
  const shrunkRange = buildPayload();
  shrunkRange.jockeys.j0.shrunk_rate = 1.2;
  await rejects(shrunkRange, "shrunk_rate");
  const shrunkOff = buildPayload();
  shrunkOff.jockeys.j0.shrunk_rate = shrunkOff.jockeys.j0.shrunk_rate + 0.0015;
  await rejects(shrunkOff, "ずれています");
  const tier = buildPayload();
  tier.trainers.t3.tier = "HIGH";
  await rejects(tier, "tier");

  const notObject = await postJson(kv, "[]");
  assert(notObject.status === 400 && notObject.json?.message?.includes("オブジェクト"), `array body ${notObject.text}`);
  const broken = await postJson(kv, "{");
  assert(broken.status === 400 && broken.json?.message?.includes("JSON"), `broken JSON ${broken.text}`);

  const exact = "x".repeat(JOCKEY_TRAINER_STATS_MAX_BYTES);
  const atLimit = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: exact,
  }));
  assert(atLimit.status === 400, `exactly 256KB of invalid JSON is 400, got ${atLimit.status}`);
  const tooBig = "x".repeat(JOCKEY_TRAINER_STATS_MAX_BYTES + 1);
  const oversize = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: tooBig,
  }));
  assert(oversize.status === 413, `256KB+1 is 413, got ${oversize.status} ${oversize.text}`);
  const wide = "あ".repeat(JOCKEY_TRAINER_STATS_MAX_BYTES);
  const wideRes = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: wide,
  }));
  assert(wideRes.status === 413, `multibyte body over 256KB is 413, got ${wideRes.status}`);

  const textPlain = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: firstRaw,
  }));
  assert(textPlain.status === 415, `text/plain is 415, got ${textPlain.status}`);
  const noType = await call("/stats/jockey-trainer", envOf(kv), authed({
    method: "POST",
    body: firstRaw,
  }));
  assert(noType.status === 415, `missing Content-Type is 415, got ${noType.status}`);

  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const res = await call("/stats/jockey-trainer", envOf(kv), authed({ method }));
    assert(res.status === 405, `${method} is 405, got ${res.status}`);
    assert(res.headers.get("allow") === "GET, HEAD, POST", `${method} Allow ${res.headers.get("allow")}`);
  }
  const bareDelete = await call("/stats/jockey-trainer", envOf(kv), { method: "DELETE" });
  assert(bareDelete.status === 405, `unauthenticated DELETE is 405, got ${bareDelete.status}`);

  await kv.put(JOCKEY_TRAINER_STATS_KEY, "not-json{");
  const corrupt = await call("/stats/jockey-trainer", envOf(kv), authed());
  assert(corrupt.status === 502, `corrupt JSON is 502, got ${corrupt.status} ${corrupt.text}`);
  assert(corrupt.headers.get("content-type")?.includes("application/json"), "502 is JSON");
  await kv.put(JOCKEY_TRAINER_STATS_KEY, "[]");
  const arrayStored = await call("/stats/jockey-trainer", envOf(kv), authed());
  assert(arrayStored.status === 502, `stored array is 502, got ${arrayStored.status}`);
  await kv.put(JOCKEY_TRAINER_STATS_KEY, "null");
  assert((await call("/stats/jockey-trainer", envOf(kv), authed())).status === 502, "stored null is 502");

  const venues = await listVenueSeedRecords(kv);
  assert(venues.length === 1 && venues[0].venueCode === "06" && venues[0].kai === 4, `venue seed list ignores stats keys, got ${JSON.stringify(venues)}`);
  const prefixed = await kv.list({ prefix: "checksum_seed:" });
  assert(
    prefixed.keys.length === 1 && prefixed.keys[0].name === "checksum_seed:06:2026:04",
    `checksum_seed: list ${prefixed.keys.map((k) => k.name).join(",")}`
  );
  assert((await kv.get("dify_concurrency"))?.includes('"concurrency":4'), "concurrency key is untouched");
  const seedRaw = await kv.get("checksum_seed:06:2026:04");
  assert(seedRaw?.includes('"formulaVersion":2'), "venue seed record is untouched");
}

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log("stats tests passed");
