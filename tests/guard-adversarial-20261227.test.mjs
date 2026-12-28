// Dec 27, 2026 adversarial edges of the Genie request guard — exact
// cap boundary, lying Content-Length, unicode byte counting, origin
// host confusion (originally local test-only, commit 093bc08).
// Dec 28, 2026: landed with the streaming-cap fix for the residual it
// found (undeclared oversized body was buffered by req.text() before
// the 413); streamed-cap tests appended below. No hosted account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameOriginRequest, readJsonBodyCapped, declaredBodyTooLarge } from "../lib/request-guard.ts";

const req = (headers = {}, body) =>
  new Request("https://accounting-payroll.vercel.app/api/genie-tts", { method: "POST", headers, body });

test("cap boundary: exactly at cap parses, one byte over is 413", async () => {
  const atCap = JSON.stringify({ t: "x".repeat(100) });
  const ok = await readJsonBodyCapped(req({}, atCap), atCap.length);
  assert.equal(ok.ok, true);
  const over = await readJsonBodyCapped(req({}, atCap), atCap.length - 1);
  assert.deepEqual([over.ok, over.status], [false, 413]);
});

test("lying Content-Length (small declared, big actual) still 413", async () => {
  const big = JSON.stringify({ t: "x".repeat(5000) });
  const r = await readJsonBodyCapped(req({ "content-length": "10" }, big), 1024);
  assert.deepEqual([r.ok, r.status], [false, 413]);
});

test("cap counts UTF-8 bytes, not characters", async () => {
  const body = JSON.stringify({ t: "é".repeat(100) }); // 2 bytes each
  const chars = body.length, bytes = new TextEncoder().encode(body).byteLength;
  assert.ok(bytes > chars);
  const r = await readJsonBodyCapped(req({}, body), chars); // char-count cap must still refuse
  assert.deepEqual([r.ok, r.status], [false, 413]);
  const ok = await readJsonBodyCapped(req({}, body), bytes);
  assert.equal(ok.ok, true);
});

test("origin host confusion: subdomain, suffix and port mismatches refused", () => {
  for (const origin of [
    "https://evil.accounting-payroll.vercel.app",
    "https://accounting-payroll.vercel.app.evil.example",
    "https://accounting-payroll.vercel.app:8443",
    "https://accounting-payroll.vercel.app@evil.example",
  ]) assert.equal(isSameOriginRequest(req({ origin })), false, origin);
  assert.equal(isSameOriginRequest(req({ origin: "https://accounting-payroll.vercel.app" })), true);
});

test("forwarded-host list: first entry wins, later entries cannot smuggle", () => {
  const good = req({ origin: "https://preview-abc.vercel.app", "x-forwarded-host": "preview-abc.vercel.app, evil.example" });
  assert.equal(isSameOriginRequest(good), true);
  const bad = req({ origin: "https://evil.example", "x-forwarded-host": "preview-abc.vercel.app, evil.example" });
  assert.equal(isSameOriginRequest(bad), false);
});

test("declaredBodyTooLarge: garbage/negative lengths do not crash or pass as large", () => {
  assert.equal(declaredBodyTooLarge(req({ "content-length": "abc" }), 10), false);
  assert.equal(declaredBodyTooLarge(req({ "content-length": "-5" }), 10), false);
  assert.equal(declaredBodyTooLarge(req({ "content-length": "11" }), 10), true);
});

const streamReq = (chunks, onCancel) => {
  let i = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
    cancel() { onCancel?.(); },
  });
  return new Request("https://accounting-payroll.vercel.app/api/genie-tts", {
    method: "POST", body: stream, duplex: "half",
  });
};
const enc = new TextEncoder();

test("streamed cap: undeclared multi-chunk oversize 413s and cancels the stream", async () => {
  let cancelled = false;
  const chunks = Array.from({ length: 20 }, () => enc.encode("x".repeat(1024)));
  const r = await readJsonBodyCapped(streamReq(chunks, () => { cancelled = true; }), 4096);
  assert.deepEqual([r.ok, r.status], [false, 413]);
  assert.equal(cancelled, true, "reader cancelled instead of draining the whole body");
});

test("streamed cap: multi-chunk body under cap parses, split UTF-8 intact", async () => {
  const bytes = enc.encode(JSON.stringify({ t: "café ☕" }));
  // Split inside the multi-byte é / ☕ sequences.
  const chunks = [bytes.slice(0, 9), bytes.slice(9, 13), bytes.slice(13)];
  const r = await readJsonBodyCapped(streamReq(chunks), 1024);
  assert.equal(r.ok, true);
  assert.equal(r.body.t, "café ☕");
});

test("streamed cap: empty/invalid streamed body still 400, not 413", async () => {
  const bad = await readJsonBodyCapped(streamReq([enc.encode("not json")]), 1024);
  assert.deepEqual([bad.ok, bad.status], [false, 400]);
  const empty = await readJsonBodyCapped(streamReq([]), 1024);
  assert.deepEqual([empty.ok, empty.status], [false, 400]);
});
