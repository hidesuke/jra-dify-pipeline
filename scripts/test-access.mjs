#!/usr/bin/env node
/**
 * Access の email、Service Token（common_name / Client ID）、Bearer。
 * Usage: node --experimental-strip-types scripts/test-access.mjs
 */

import worker from "../src/index.ts";
import { MemorySeedKv } from "../src/seedStore.ts";
import {
  authorizePredict,
  configuredStatsReadClientIds,
  configuredStatsReadServiceTokens,
} from "../src/access.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed++;
  } else {
    console.log("OK:", msg);
  }
}

const TEAM = "https://team.cloudflareaccess.com";
const AUD = "aud-run";
const KID = "test-kid";
const CLIENT_ID = "client-allowed.access";

const pair = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256"
  },
  true,
  ["sign", "verify"]
);
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
jwk.kid = KID;
jwk.alg = "RS256";
jwk.use = "sig";

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function b64urlJson(value) {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signJwt(payload, { alg = "RS256", kid = KID } = {}) {
  const header = b64urlJson({ alg, kid });
  const body = b64urlJson(payload);
  const signed = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(`${header}.${body}`)
  );
  return `${header}.${body}.${b64url(new Uint8Array(signed))}`;
}

function corruptSignature(token) {
  const parts = token.split(".");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const sig = parts[2];
  const i = 8;
  const next = alphabet[(alphabet.indexOf(sig[i]) + 1) % alphabet.length];
  parts[2] = sig.slice(0, i) + next + sig.slice(i + 1);
  return parts.join(".");
}

function basePayload(over = {}) {
  return {
    aud: AUD,
    iss: TEAM,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...over
  };
}

function accessEnv(over = {}) {
  return {
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    CF_ACCESS_ALLOWED_EMAIL: "owner@example.com",
    ...over
  };
}

function request(headers) {
  return new Request("https://jra-dify-pipeline.hdsk.workers.dev/run", { headers });
}

async function decide(headers, env = accessEnv(), ctx = {}) {
  const res = await authorizePredict(request(headers), env, ctx);
  return res === null ? null : res.status;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url) === `${TEAM}/cdn-cgi/access/certs`) {
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }
  return new Response("not found", { status: 404 });
};

try {
  {
    const jwt = await signJwt(basePayload({ email: "owner@example.com" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === null, "allowed email passes");
  }

  {
    const jwt = await signJwt(basePayload({ email: "other@example.com" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "email outside the allowlist is 401");
  }

  {
    const jwt = await signJwt(basePayload({ email: "anyone@example.com" }));
    const env = accessEnv({ CF_ACCESS_ALLOWED_EMAIL: undefined });
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "unset email allowlist accepts any Access email");
  }

  {
    const jwt = await signJwt(basePayload({ email: "Owner@Example.com" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === null, "email compare stays case-insensitive");
  }

  {
    const jwt = await signJwt(basePayload({ email: "owner@example.com", common_name: "not-allowed" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === null, "allowed email still passes when common_name is unrelated");
  }

  {
    const jwt = await signJwt(basePayload({ email: "other@example.com", common_name: "grok-bot-api" }));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401,
      "disallowed email stays 401 even if common_name is the service token"
    );
  }

  {
    const ctx = { access: { getIdentity: async () => ({ email: "owner@example.com" }) } };
    assert((await decide({}, accessEnv(), ctx)) === null, "runtime identity email passes without a JWT");
  }

  {
    const ctx = { access: { getIdentity: async () => ({ email: "other@example.com" }) } };
    assert((await decide({}, accessEnv(), ctx)) === 401, "runtime identity outside the allowlist is 401");
  }

  {
    const jwt = await signJwt(basePayload({ email: "owner@example.com" }));
    const ctx = {
      access: {
        getIdentity: async () => {
          throw new Error("access binding missing");
        }
      }
    };
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, accessEnv(), ctx)) === null, "identity API failure falls through to the JWT");
  }

  {
    const jwt = await signJwt(basePayload({ email: "owner@example.com" }));
    assert((await decide({ Cookie: `CF_Authorization=${encodeURIComponent(jwt)}` })) === null, "CF_Authorization cookie with an allowed email passes");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === null, "default service token grok-bot-api passes without email");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "Grok-Bot-API" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === null, "service token name match is case-insensitive");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_SERVICE_TOKENS: "   " });
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "blank service token list keeps the default name");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_SERVICE_TOKENS: "other-bot, muse-bot" });
    const allowed = await signJwt(basePayload({ common_name: "muse-bot" }));
    const replaced = await signJwt(basePayload({ common_name: "grok-bot-api" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": allowed }, env)) === null, "explicit service token list allows a listed name");
    assert((await decide({ "Cf-Access-Jwt-Assertion": replaced }, env)) === 401, "explicit service token list replaces the default name");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_CLIENT_IDS: CLIENT_ID });
    const jwt = await signJwt(basePayload({ common_name: CLIENT_ID }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "common_name equal to an allowed client id passes");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_CLIENT_IDS: ` ${CLIENT_ID} , client-other.access ` });
    const jwt = await signJwt(basePayload({ common_name: "client-other.access" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "comma-separated client ids are trimmed");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_CLIENT_IDS: CLIENT_ID });
    const jwt = await signJwt(basePayload({ sub: CLIENT_ID }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "sub matching an allowed client id passes when common_name is absent");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_CLIENT_IDS: CLIENT_ID });
    const jwt = await signJwt(basePayload({}));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt, "CF-Access-Client-Id": CLIENT_ID }, env)) === null,
      "allowed client id header passes when the JWT has no common_name"
    );
  }

  {
    const jwt = await signJwt(basePayload({}));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt, "CF-Access-Client-Id": CLIENT_ID })) === 401,
      "client id header is ignored until CF_ACCESS_ALLOWED_CLIENT_IDS is set"
    );
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "not-allowed" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "unauthorized common_name is 401");
  }

  {
    const env = accessEnv({ CF_ACCESS_ALLOWED_CLIENT_IDS: CLIENT_ID });
    const jwt = await signJwt(basePayload({ common_name: "not-allowed", sub: CLIENT_ID }));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt, "CF-Access-Client-Id": CLIENT_ID }, env)) === 401,
      "unauthorized common_name stays 401 even with an allowed client id"
    );
  }

  {
    const ctx = { access: { getIdentity: async () => ({ common_name: "grok-bot-api" }) } };
    assert((await decide({}, accessEnv(), ctx)) === null, "runtime identity service token name passes");
  }

  {
    const ctx = { access: { getIdentity: async () => ({ common_name: "not-allowed" }) } };
    assert((await decide({}, accessEnv(), ctx)) === 401, "runtime identity unauthorized common_name is 401");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api", aud: "other-aud" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "AUD mismatch is 401");
  }

  {
    const env = accessEnv({ CF_ACCESS_AUD: "aud-run, aud-seed" });
    const jwt = await signJwt(basePayload({ email: "owner@example.com", aud: "aud-seed" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === null, "comma-separated AUD still accepts a listed audience");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": corruptSignature(jwt) })) === 401, "bad signature is 401");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api" }), { kid: "other-kid" });
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "unknown signing key is 401");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api", exp: Math.floor(Date.now() / 1000) - 60 }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "expired JWT is 401");
  }

  {
    const jwt = await signJwt(basePayload({ common_name: "grok-bot-api", iss: "https://evil.cloudflareaccess.com" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": jwt })) === 401, "issuer mismatch is 401");
  }

  {
    const header = b64urlJson({ alg: "none", kid: KID });
    const body = b64urlJson(basePayload({ common_name: "grok-bot-api" }));
    assert((await decide({ "Cf-Access-Jwt-Assertion": `${header}.${body}.` })) === 401, "non-RS256 JWT is 401");
  }

  {
    const env = accessEnv({ PREDICT_SECRET: "local-dev-secret" });
    assert((await decide({ Authorization: "Bearer local-dev-secret" }, env)) === null, "bearer secret passes");
    assert((await decide({ Authorization: "Bearer wrong-secret" }, env)) === 401, "wrong bearer secret is 401");
    const jwt = await signJwt(basePayload({ common_name: "not-allowed" }));
    assert(
      (await decide({ Authorization: "Bearer local-dev-secret", "Cf-Access-Jwt-Assertion": jwt }, env)) === null,
      "bearer still passes when the service token is not allowed"
    );
  }

  {
    assert(
      (await decide({ Authorization: "Bearer local-dev-secret" }, { PREDICT_SECRET: "local-dev-secret" })) === null,
      "bearer alone passes without Access config"
    );
  }

  {
    assert((await decide({}, {})) === 503, "missing Access and PREDICT_SECRET is 503");
  }

  {
    assert((await decide({})) === 401, "configured Access with no credentials is 401");
  }

  assert(configuredStatsReadServiceTokens({}).length === 0, "read-only service token list defaults to empty");
  assert(
    configuredStatsReadServiceTokens({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: "   " }).length === 0,
    "blank read-only service token list does not fall back to grok-bot-api"
  );
  assert(
    configuredStatsReadClientIds({ CF_ACCESS_STATS_READ_CLIENT_IDS: " read-a.access , read-b.access " }).join(",") ===
      "read-a.access,read-b.access",
    "read-only client ids are trimmed"
  );
  assert(configuredStatsReadClientIds({}).length === 0, "read-only client id list defaults to empty");

  const READ_NAME = "stats-reader";
  const READ_CLIENT = "read-client.access";

  function workerEnv(over = {}) {
    return {
      DIFY_API_KEY: "test-key",
      DIFY_API_URL: "https://dify.example/v1/workflows/run",
      CHECKSUM_SEED: new MemorySeedKv(),
      ...accessEnv(over),
    };
  }

  async function callWorker(path, env, init = {}, ctx = {}) {
    const res = await worker.fetch(new Request(`https://jra-dify-pipeline.hdsk.workers.dev${path}`, init), env, ctx);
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

  function jwtHeaders(token, extra = {}) {
    return { "Cf-Access-Jwt-Assertion": token, ...extra };
  }

  async function expectReadOnlyRejected(env, headers, label) {
    for (const path of ["/kick", "/run", "/seed", "/verify", "/concurrency"]) {
      const res = await callWorker(path, env, { headers });
      assert(res.status === 401, `${label} ${path} is 401, got ${res.status}`);
    }
    const post = await callWorker("/stats/jockey-trainer", env, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
    });
    assert(post.status === 403, `${label} POST /stats/jockey-trainer is 403, got ${post.status} ${post.text}`);
    const get = await callWorker("/stats/jockey-trainer", env, { headers });
    assert(get.status === 404 && get.json?.error === "not_found", `${label} GET stats is allowed, got ${get.status} ${get.text}`);
    const head = await callWorker("/stats/jockey-trainer", env, { method: "HEAD", headers });
    assert(head.status === 404 && head.text === "", `${label} HEAD stats is allowed, got ${head.status}`);
  }

  {
    const env = accessEnv({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME });
    const jwt = await signJwt(basePayload({ common_name: READ_NAME }));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === 401,
      "read-only service token does not pass authorizePredict"
    );
  }

  {
    const env = accessEnv({ CF_ACCESS_STATS_READ_CLIENT_IDS: READ_CLIENT });
    const jwt = await signJwt(basePayload({ common_name: READ_CLIENT }));
    assert(
      (await decide({ "Cf-Access-Jwt-Assertion": jwt }, env)) === 401,
      "read-only client id does not pass authorizePredict"
    );
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME });
    const jwt = await signJwt(basePayload({ common_name: READ_NAME }));
    await expectReadOnlyRejected(env, jwtHeaders(jwt), "read-only name");
    const mixedCase = await signJwt(basePayload({ common_name: "Stats-Reader" }));
    const cased = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(mixedCase) });
    assert(cased.status === 404, `read-only service token name is case-insensitive, got ${cased.status}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_CLIENT_IDS: READ_CLIENT });
    const jwt = await signJwt(basePayload({ common_name: READ_CLIENT }));
    await expectReadOnlyRejected(env, jwtHeaders(jwt), "read-only client id");
    const wrongCase = await signJwt(basePayload({ common_name: "Read-Client.access" }));
    const rejected = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(wrongCase) });
    assert(rejected.status === 401, `read-only client id compare is case-sensitive, got ${rejected.status}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_CLIENT_IDS: READ_CLIENT });
    const jwt = await signJwt(basePayload({}));
    const headers = jwtHeaders(jwt, { "CF-Access-Client-Id": READ_CLIENT });
    const got = await callWorker("/stats/jockey-trainer", env, { headers });
    assert(got.status === 404, `read-only client id header passes GET when common_name is absent, got ${got.status}`);
    const post = await callWorker("/stats/jockey-trainer", env, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
    });
    assert(post.status === 403, `read-only client id header cannot POST, got ${post.status}`);
    const named = await signJwt(basePayload({ common_name: "not-allowed" }));
    const blocked = await callWorker("/stats/jockey-trainer", env, {
      headers: jwtHeaders(named, { "CF-Access-Client-Id": READ_CLIENT }),
    });
    assert(blocked.status === 401, `unauthorized common_name is not rescued by a read-only client id header, got ${blocked.status}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_CLIENT_IDS: READ_CLIENT });
    const jwt = await signJwt(basePayload({ sub: READ_CLIENT }));
    const got = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(jwt) });
    assert(got.status === 404, `sub matching a read-only client id can GET, got ${got.status}`);
    const kick = await callWorker("/kick", env, { headers: jwtHeaders(jwt) });
    assert(kick.status === 401, `sub matching a read-only client id cannot open /kick, got ${kick.status}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME });
    const jwt = await signJwt(basePayload({ email: "other@example.com", common_name: READ_NAME }));
    const got = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(jwt) });
    assert(got.status === 401, `disallowed email is not accepted as a read-only service token, got ${got.status}`);
  }

  {
    const env = workerEnv();
    const jwt = await signJwt(basePayload({ common_name: READ_NAME }));
    const got = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(jwt) });
    assert(got.status === 401, `read-only name is ignored until the read-only list is set, got ${got.status}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME });
    const jwt = await signJwt(basePayload({ email: "owner@example.com" }));
    const got = await callWorker("/stats/jockey-trainer", env, { headers: jwtHeaders(jwt) });
    assert(got.status === 404, `allowed email can GET stats without being on the read-only list, got ${got.status}`);
    const post = await callWorker("/stats/jockey-trainer", env, {
      method: "POST",
      headers: { ...jwtHeaders(jwt), "Content-Type": "application/json" },
      body: "{}",
    });
    assert(post.status === 400, `allowed email can POST stats, got ${post.status} ${post.text}`);
  }

  {
    const env = workerEnv({
      CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME,
      PREDICT_SECRET: "local-dev-secret",
    });
    const jwt = await signJwt(basePayload({ common_name: READ_NAME }));
    const post = await callWorker("/stats/jockey-trainer", env, {
      method: "POST",
      headers: {
        ...jwtHeaders(jwt),
        Authorization: "Bearer local-dev-secret",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert(post.status === 400, `bearer still posts when a read-only JWT is also present, got ${post.status} ${post.text}`);
    const kick = await callWorker("/kick", env, { headers: jwtHeaders(await signJwt(basePayload({ common_name: "grok-bot-api" }))) });
    assert(kick.status === 200, `full service token still opens /kick while a read-only list is set, got ${kick.status}`);
    const fullPost = await callWorker("/stats/jockey-trainer", env, {
      method: "POST",
      headers: {
        ...jwtHeaders(await signJwt(basePayload({ common_name: "grok-bot-api" }))),
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert(fullPost.status === 400, `full service token can POST stats, got ${fullPost.status} ${fullPost.text}`);
  }

  {
    const env = workerEnv({ CF_ACCESS_STATS_READ_SERVICE_TOKENS: READ_NAME });
    const ctx = { access: { getIdentity: async () => ({ common_name: READ_NAME }) } };
    const got = await callWorker("/stats/jockey-trainer", env, {}, ctx);
    assert(got.status === 404, `runtime read-only identity can GET, got ${got.status} ${got.text}`);
    const post = await callWorker(
      "/stats/jockey-trainer",
      env,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      ctx
    );
    assert(post.status === 403, `runtime read-only identity cannot POST, got ${post.status}`);
    const run = await callWorker("/run", env, {}, ctx);
    assert(run.status === 401, `runtime read-only identity cannot open /run, got ${run.status}`);
    assert((await decide({}, env, ctx)) === 401, "runtime read-only identity does not pass authorizePredict");
  }

  {
    // Access を通ったあとの Worker が見るのは JWT。Client Secret は Worker に届かない。
    const sent = [];
    const posts = [];
    const certFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target === `${TEAM}/cdn-cgi/access/certs`) return certFetch(url);
      if (target === "https://hooks.example/notify") {
        posts.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      }
      if (target.includes("accessD.html")) {
        return new Response('<html><div class="race_title"></div></html>', { status: 200 });
      }
      return new Response("<html></html>", { status: 200 });
    };
    try {
      const jwt = await signJwt(basePayload({ common_name: "grok-bot-api" }));
      const headers = jwtHeaders(jwt, { "CF-Access-Client-Id": "client-from-access" });
      const env = workerEnv({
        PREDICT_SECRET: "predict-secret",
        NOTIFY_WEBHOOK_URL: "https://hooks.example/notify",
        NOTIFY_WEBHOOK_KEY: "test-key",
        RACE_QUEUE: {
          async sendBatch(messages) {
            sent.push(messages);
          },
        },
      });

      const missingRace = await callWorker("/run?date=2026-09-12&venue=06&race=8", env);
      assert(missingRace.status === 401, `single race without credentials is 401, got ${missingRace.status}`);
      const missingDay = await callWorker("/run?date=2026-09-12", env);
      assert(missingDay.status === 401, `date-only without credentials is 401, got ${missingDay.status}`);

      const rawToken = await callWorker("/run?date=1999-01-01&venue=06&race=1", env, {
        headers: {
          "CF-Access-Client-Id": "client-from-access",
          "CF-Access-Client-Secret": "not-checked-here",
        },
      });
      assert(rawToken.status === 401, `client id and secret without a JWT are 401, got ${rawToken.status}`);

      const noSchedule = await callWorker("/run?date=1999-01-01&venue=06&race=1", env, { headers });
      assert(noSchedule.status === 404, `service token passes auth for one race, got ${noSchedule.status} ${noSchedule.text}`);
      assert(noSchedule.text.includes("No schedule found"), "unknown date stops before enqueue");
      const noScheduleDay = await callWorker("/run?date=1999-01-01", env, { headers });
      assert(noScheduleDay.status === 404, `service token passes auth for date-only, got ${noScheduleDay.status}`);
      assert(sent.length === 0 && posts.length === 0, "a date with no meeting does not enqueue or notify");

      const one = await callWorker("/run?date=2026-09-12&venue=06&race=8", env, { headers });
      assert(one.status === 200 && one.text.includes("Enqueued 1 races"), `one race body: ${one.text}`);
      assert(sent.length === 1 && sent[0].length === 1, "one queue message");
      assert(sent[0][0].body.venueCode === "06" && sent[0][0].body.raceNo === 8, "message is the requested race");
      assert(sent[0][0].body.targetDate === "2026-09-12", "message keeps the date");
      assert(sent[0][0].body.priorAttempts === undefined, "a fresh /run does not carry prior attempts");
      const batch = posts.filter((item) => item.type === "batch_completed");
      assert(batch.length === 1, `one batch notification, got ${posts.length}`);
      assert(batch[0].source === "run" && batch[0].enqueued === 1, `batch payload ${JSON.stringify(batch[0])}`);
      assert(Array.isArray(batch[0].skipped_venues) && batch[0].skipped_venues.length === 0, "successful race skips no venue");

      const again = await callWorker("/run?date=2026-09-12&venue=06&race=8", env, { headers });
      assert(again.status === 200 && sent.length === 2, "the same race can be enqueued again");
      assert(sent[1][0].body.raceNo === 8 && sent[1][0].body.priorAttempts === undefined, "the second message is also a fresh race");

      const bearer = await callWorker("/run?date=2026-09-12&venue=06&race=7", env, {
        headers: { Authorization: "Bearer predict-secret" },
      });
      assert(bearer.status === 200 && sent.length === 3 && sent[2][0].body.raceNo === 7, "PREDICT_SECRET still enqueues one race");

      const day = await callWorker("/run?date=2026-09-12", env, { headers });
      assert(day.status === 200 && sent.length === 4 && sent[3].length === 24, `date-only enqueues the day, got ${sent[3]?.length}`);
      assert(posts.filter((item) => item.type === "batch_completed").at(-1)?.enqueued === 24, "date-only batch counts every race");
    } finally {
      globalThis.fetch = certFetch;
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log("access tests passed");
