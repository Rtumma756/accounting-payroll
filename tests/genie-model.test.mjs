// Genie model regression (batch B, Dec 12 2026): gemini-4-live primary,
// gemini-3.8-live seamless fallback, then TTS/browser voice. Static
// source invariants — real voice quality is a phone test, never claimed
// here. Run: node tests/genie-model.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
let n = 0;
const check = (name, ok) => { assert.ok(ok, name); n++; console.log(`ok - ${name}`); };
const ENGINES = ["lib/genie-live.ts"];
const ROUTES = ["app/api/genie-live-token/route.ts"];
const CLIENTS = ["components/Genie.tsx"];
for (const f of ENGINES) {
  const t = read(f);
  check(`${f}: primary gemini-4-live`, t.includes('LIVE_MODEL = "gemini-4-live"'));
  check(`${f}: fallback gemini-3.8-live`, t.includes('LIVE_FALLBACK_MODEL = "gemini-3.8-live"'));
  check(`${f}: consistent voice Kore`, t.includes('LIVE_VOICE = "Kore"') && t.includes("prebuiltVoiceConfig"));
  check(`${f}: thinking MINIMAL primary-only`, t.includes("ThinkingLevel.MINIMAL") && t.includes("model === LIVE_MODEL"));
  check(`${f}: seamless fallback wiring`, t.includes("connectWithFallback") && t.includes("tryFallbackModel"));
  check(`${f}: token requested per-model`, t.includes("fetchToken: (model: string)"));
}
for (const f of ROUTES) {
  const t = read(f);
  check(`${f}: server allowlist lock`, t.includes("LIVE_MODELS") && t.includes("model_not_allowed"));
  check(`${f}: token locked to requested model`, t.includes("models/${model}"));
  check(`${f}: returns locked model`, /model \}/.test(t) || t.includes(", model }"));
}
for (const f of CLIENTS) {
  const t = read(f);
  check(`${f}: client sends + verifies locked model`, (t.includes("JSON.stringify({ model })") && (t.includes("data.model !== model") || t.includes("lockedModel === model"))) || t.includes("fetchLiveToken(propsRef.current.tokenRoute, model)") || t.includes('fetchLiveToken("/api/live-token", model)'));
}
check("free-tier disclosure", read("lib/genie.ts").includes("free tier")); check("TTS fallback voice Kore", read("app/api/genie-tts/route.ts").includes('"Kore"'));
console.log(`genie-model: ${n} checks passed`);
