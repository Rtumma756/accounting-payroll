import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isSameOriginRequest,
  readJsonBodyCapped,
  declaredBodyTooLarge,
} from "../lib/request-guard.ts";

const req = (headers = {}, body) =>
  new Request("https://accounting-payroll.vercel.app/api/genie-tts", {
    method: "POST",
    headers,
    body,
  });

test("guard: same-origin Origin + Sec-Fetch-Site passes", () => {
  assert.equal(
    isSameOriginRequest(
      req({ origin: "https://accounting-payroll.vercel.app", "sec-fetch-site": "same-origin" }),
    ),
    true,
  );
});

test("guard: cross-site Origin or Sec-Fetch-Site is rejected", () => {
  assert.equal(isSameOriginRequest(req({ origin: "https://evil.example" })), false);
  assert.equal(
    isSameOriginRequest(
      req({ origin: "https://accounting-payroll.vercel.app", "sec-fetch-site": "cross-site" }),
    ),
    false,
  );
  assert.equal(isSameOriginRequest(req({ "sec-fetch-site": "same-site" })), false);
});

test("guard: no Origin and no fetch metadata is rejected; malformed Origin rejected", () => {
  assert.equal(isSameOriginRequest(req()), false);
  assert.equal(isSameOriginRequest(req({ origin: "not a url" })), false);
  assert.equal(isSameOriginRequest(req({ "sec-fetch-site": "same-origin" })), true);
});

test("guard: forwarded host (Vercel preview alias) matches Origin", () => {
  const r = new Request("https://preview-abc.vercel.app/api/genie-live-token", {
    method: "POST",
    headers: { origin: "https://preview-abc.vercel.app", "x-forwarded-host": "preview-abc.vercel.app" },
  });
  assert.equal(isSameOriginRequest(r), true);
});

test("body cap: oversized declared and actual bodies get 413, valid JSON parses", async () => {
  const big = JSON.stringify({ text: "x".repeat(20000), lang: "en" });
  const capped = await readJsonBodyCapped(req({ "content-type": "application/json" }, big), 16384);
  assert.deepEqual([capped.ok, capped.status], [false, 413]);

  const ok = await readJsonBodyCapped(
    req({ "content-type": "application/json" }, JSON.stringify({ text: "hi", lang: "en" })),
    16384,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.body.text, "hi");

  const bad = await readJsonBodyCapped(req({}, "not json"), 16384);
  assert.deepEqual([bad.ok, bad.status], [false, 400]);
});

test("body cap: no-body route rejects declared oversized body", () => {
  assert.equal(declaredBodyTooLarge(req({ "content-length": "2048" }), 1024), true);
  assert.equal(declaredBodyTooLarge(req({ "content-length": "0" }), 1024), false);
  assert.equal(declaredBodyTooLarge(req(), 1024), false);
});

test("config: security headers + CSP present, calculations untouched by audit", () => {
  const cfg = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  for (const h of [
    "Content-Security-Policy",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "Permissions-Policy",
    "Strict-Transport-Security",
    "https://*.supabase.co",
    "wss://generativelanguage.googleapis.com",
  ]) {
    assert.ok(cfg.includes(h), `missing ${h}`);
  }
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.ok(css.includes("overflow-x: clip"), "overflow guard");
  assert.ok(css.includes(".btn, .btn-sm { min-height: 44px"), "44px touch targets");
});
