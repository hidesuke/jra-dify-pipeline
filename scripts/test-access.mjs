#!/usr/bin/env node
/**
 * Access の email、Service Token（common_name / Client ID）、Bearer。
 * Usage: node --experimental-strip-types scripts/test-access.mjs
 */

import { authorizePredict } from "../src/access.ts";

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
} finally {
  globalThis.fetch = originalFetch;
}

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log("access tests passed");
