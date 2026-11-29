"use client";

/**
 * Accounting & Payroll Genie — floating helper, TWO modes only
 * (IndiaInvest Genie pattern, ported Nov 29, 2026; English only).
 *
 * TYPE mode: text chat only — input + send + suggestion chips, text
 * answers. No mic, no voice toggles. Per-bubble "Hear reply" speaks the
 * answer with the device's English voice, falling back to cloud Gemini
 * TTS (/api/genie-tts) when the device has no English voice.
 *
 * TALK mode: a live call. Gemini Live first (lib/genie-live.ts, free
 * tier, ephemeral token from /api/genie-live-token — the key never
 * reaches the browser), falling back to the Web Speech API when Live
 * is not set up, busy, or fails — and the panel always says which path
 * is active, in plain words ("Live voice (Gemini)" / "Browser voice" /
 * "Text + Hear reply"). Where the browser has no SpeechRecognition
 * (e.g. iOS Safari), Talk mode says so plainly and offers Type mode.
 * Real voice quality can only be confirmed on the user's own phone.
 *
 * Text answers come from lib/genie.ts (client-side only, no API key, no
 * backend, no cost) and read the app's live books — cash, open invoices
 * and bills, employees, pay runs, HST owing, budgets, schedules,
 * statements. Genie never invents a figure: empty books say so.
 *
 * English only — no language toggle, no Telugu/Gujarati anywhere.
 * Chat is stored versioned (ap-genie-chat-v2); the pre-redesign key
 * (ap-genie-chat) is deleted on first load so its stale greeting can
 * never show again.
 *
 * TALK IS EPHEMERAL (standing rule): different people may use Talk
 * (the user may share an app link), so one person's Talk history must
 * never be available to another. Live/Talk transcripts live in memory
 * only while the session runs and are discarded when it ends (End,
 * idle auto-end, or panel close) — they are NEVER written to
 * localStorage or any persisted store. Every Talk session starts
 * fresh with no prior conversation loaded. Type-mode history keeps its
 * normal per-device persistence; this rule is Talk-only. That is why
 * Talk turns go to `talkMessages` (memory only) while Type turns go
 * to `messages` (persisted) — the two lists are never mixed.
 */
import { useEffect, useRef, useState } from "react";
import {
  answerQuestion,
  buildLiveSnapshot,
  buildLiveSystemInstruction,
  executeBooksSnapshot,
  GENIE_TALK,
  GENIE_UI,
  SUGGESTIONS,
  type GenieContext,
} from "../lib/genie";
import { hasVoiceFor, pickVoice, speechLang } from "../lib/voice";
import { toSpeakableChunks } from "../lib/speakable";
import { playPcmAudio } from "../lib/audio-playback";
import {
  GenieLiveSession,
  liveTools,
  type LiveFailureKind,
  type LiveVoiceState,
} from "../lib/genie-live";

const STORAGE_KEY = "ap-genie-chat-v2";
/** Pre-redesign key — its stored greeting says "tap the mic", so it is
 * never loaded again; it is deleted on first load after the upgrade. */
const LEGACY_STORAGE_KEY = "ap-genie-chat";
const MAX_MESSAGES = 50;
/** Silence after speech started that ends the user's turn in Talk mode. */
const SILENCE_MS = 1800;
/** Delay before restarting recognition after it ends on its own. */
const RESTART_MS = 400;
/** Consecutive recognition errors before auto-retry stops (tap the circle to retry). */
const MAX_AUTO_RETRIES = 3;

interface Msg {
  id: number;
  role: "user" | "genie";
  text: string;
}

interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string; isFinal: boolean }>>;
}

type RecognitionCtor = new () => RecognitionLike;

function getRecognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Voices load async — on iOS getVoices() is often empty on the first
 * call, so a reply must not conclude "no voice" until voiceschanged
 * has had a chance to deliver the list.
 */
function getVoicesReady(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !window.speechSynthesis) return Promise.resolve([]);
  const have = window.speechSynthesis.getVoices();
  if (have.length) return Promise.resolve(have);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.speechSynthesis.removeEventListener("voiceschanged", onChange);
      resolve(window.speechSynthesis.getVoices());
    };
    const onChange = () => finish();
    window.speechSynthesis.addEventListener("voiceschanged", onChange);
    setTimeout(finish, 1500);
  });
}

function GenieLamp() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 15c-1.5 0-2.5 1-2.5 2.2 0 .9.6 1.6 1.4 1.9C5.7 19.7 7 20 9 20h7.5c2.8 0 4.5-1.6 4.5-3.6 0-1.9-1.6-3.2-3.6-3.2-.3-2.3-1.6-4.3-3.5-5.4.3-.5.5-1.1.5-1.8 0-1.7-1.3-3-3-3s-3 1.3-3 3c0 .6.2 1.2.5 1.7C7.3 9.4 6.3 12 6 15Z"
        fill="currentColor"
      />
      <path d="M13.5 3.5c.8-.4 1.7-.6 2.5-.4M15.5 5.5c.6.3 1 .9 1.1 1.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function MicIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <path d="M5 10a7 7 0 0 0 14 0M12 17v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

type Mode = "type" | "talk";

/** Which voice path is actually talking right now. Shown in the Talk
 * screen in plain words, so the user always knows what he is talking
 * to: "live" = Gemini Live, "browser" = the device voice, "text" =
 * Type mode / no voice path. */
type VoicePath = "live" | "browser" | "text";

/** Keys for the Talk state messages. */
type TalkNoteKey =
  | "micDenied"
  | "retry"
  | "unsupported"
  | "voiceUnavailable"
  | "cloudVoiceUnavailable"
  | "fallbackNoKey"
  | "fallbackRateLimited"
  | "fallbackFailed";
const TALK_NOTE_TEXT: Record<TalkNoteKey, string> = {
  micDenied: GENIE_TALK.micDenied,
  retry: GENIE_TALK.talkRetry,
  unsupported: GENIE_TALK.talkUnsupported,
  voiceUnavailable: GENIE_TALK.voiceUnavailable,
  cloudVoiceUnavailable: GENIE_TALK.cloudVoiceUnavailable,
  fallbackNoKey: GENIE_TALK.liveFallbackNoKey,
  fallbackRateLimited: GENIE_TALK.liveFallbackRateLimited,
  fallbackFailed: GENIE_TALK.liveFallbackFailed,
};

export default function Genie({ ctx }: { ctx: GenieContext }) {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [mode, setMode] = useState<Mode>("type");
  const [messages, setMessages] = useState<Msg[]>([]);
  /** Talk-mode turns live in memory ONLY — never persisted, discarded
   * when the Talk session ends. Type-mode history (`messages`) keeps
   * its normal per-device persistence. */
  const [talkMessages, setTalkMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [talkUnsupported, setTalkUnsupported] = useState(false);
  const [talkNote, setTalkNote] = useState<TalkNoteKey | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [hearingId, setHearingId] = useState<number | null>(null);
  const [hearNote, setHearNote] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [voicePath, setVoicePath] = useState<VoicePath>("text");
  const [liveFreeExpanded, setLiveFreeExpanded] = useState(false);
  /** Live is configured (server key present), from a lightweight GET
   * on Talk entry that mints no token. The free-tier note shows
   * whenever this is true in Talk — even before mic permission is
   * granted, and even after a fallback to the browser voice. */
  const [liveConfigured, setLiveConfigured] = useState(false);

  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const modeRef = useRef<Mode>("type");
  const liveSessionRef = useRef<GenieLiveSession | null>(null);
  /** Which Talk engine is in use: "live" while a Live session is being
   * attempted or is running, "browser" after a Live fallback. The
   * mic-circle retry follows it — Live retries the Live session,
   * browser restarts recognition. */
  const talkEngineRef = useRef<"live" | "browser" | null>(null);
  /** Stop function for a cloud-TTS (Hear reply) playback in progress. */
  const cloudAudioStopRef = useRef<(() => void) | null>(null);
  /** Accumulated Live transcripts for the current turn — flushed to the
   * chat as messages when the model finishes the turn (or on End). */
  const liveUserTextRef = useRef("");
  const liveModelTextRef = useRef("");
  /** Last snapshot pushed to the Live session, so books refreshes
   * only push when the data actually changed. */
  const lastSnapshotRef = useRef("");
  const recognitionRef = useRef<RecognitionLike | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTokenRef = useRef(0);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const heardRef = useRef(false);
  const finalizingRef = useRef(false);
  const speakingRef = useRef(false);
  const micDeniedRef = useRef(false);
  const errCountRef = useRef(0);
  /** The no-voice note is sticky: it must survive the listening resume
   * that follows a text-only reply, and clear only on the next finished
   * turn, entering Talk, or End. (Without this, startListening cleared
   * it the moment it was set and the user never saw it.) */
  const stickyNoteRef = useRef(false);
  const idRef = useRef(1);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Warm the TTS voice list (client-only; keeps the server prerender
  // and the first client render in agreement).
  useEffect(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.getVoices();
      const onVoices = () => window.speechSynthesis.getVoices();
      window.speechSynthesis.addEventListener("voiceschanged", onVoices);
      return () => window.speechSynthesis.removeEventListener("voiceschanged", onVoices);
    }
    return undefined;
  }, []);

  // Load persisted chat once, after mount. Only the versioned key is
  // read — the pre-redesign key is deleted so its stale greeting
  // ("tap the mic") can never show again.
  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Msg[];
        if (Array.isArray(parsed) && parsed.length) {
          setMessages(parsed.slice(-MAX_MESSAGES));
          idRef.current = parsed.length + 1;
        }
      }
    } catch {
      /* storage unavailable — start fresh */
    }
    setLoaded(true);
  }, []);

  // Persist chat (only after the initial load, so we never blank it).
  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_MESSAGES)));
    } catch {
      /* ignore */
    }
  }, [messages, loaded]);

  // Books data refreshed mid-conversation (Live Talk): push the
  // new snapshot into the session — only when the data actually
  // changed, so a re-render never spams the model.
  useEffect(() => {
    const live = liveSessionRef.current;
    if (!live || modeRef.current !== "talk") return;
    const snapshot = buildLiveSnapshot(ctx);
    if (snapshot !== lastSnapshotRef.current) {
      lastSnapshotRef.current = snapshot;
      live.pushSnapshot(snapshot);
    }
  }, [ctx]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, talkMessages, thinking, liveTranscript]);

  // Stop everything on unmount.
  useEffect(() => () => stopAll(), []); // eslint-disable-line react-hooks/exhaustive-deps

  function setModeBoth(m: Mode) {
    modeRef.current = m;
    setMode(m);
  }

  function pushMsg(role: Msg["role"], text: string) {
    const id = idRef.current++;
    setMessages((prev) => [...prev.slice(-(MAX_MESSAGES - 1)), { id, role, text }]);
    return id;
  }

  /** Talk turns go here — memory only, never persisted (see header). */
  function pushTalkMsg(role: Msg["role"], text: string) {
    const id = idRef.current++;
    setTalkMessages((prev) => [...prev.slice(-(MAX_MESSAGES - 1)), { id, role, text }]);
    return id;
  }

  /** Flush accumulated Live transcripts into the chat as messages
   * (user turn first, then Genie's spoken reply). Talk-only, so they
   * go to the memory-only Talk list — never to persisted history. */
  function flushLiveTurn() {
    const user = liveUserTextRef.current.trim();
    const model = liveModelTextRef.current.trim();
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    if (user) pushTalkMsg("user", user);
    if (model) pushTalkMsg("genie", model);
  }

  /** Cancel speech AND abort recognition, clear every voice timer. One tap ends all voice.
   * Talk is ephemeral: any unflushed Live transcripts are dropped here
   * and the in-memory Talk turns are discarded — nothing from Talk is
   * ever written to localStorage or any persisted store. */
  function stopAll() {
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setTalkMessages([]);
    liveSessionRef.current?.end();
    liveSessionRef.current = null;
    talkEngineRef.current = null;
    setVoicePath("text");
    setLiveFreeExpanded(false);
    cloudAudioStopRef.current?.();
    cloudAudioStopRef.current = null;
    setListening(false);
    setSpeaking(false);
    setMicDenied(false);
    micDeniedRef.current = false;
    setHearingId(null);
    setHearNote("");
    setLiveTranscript("");
    setTalkNote(null);
    stickyNoteRef.current = false;
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    finalizingRef.current = false;
    speakingRef.current = false;
    errCountRef.current = 0;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
    utteranceRef.current = null;
    speakTokenRef.current++; // invalidate any in-flight chunk chain
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    for (const ref of [timerRef, speakTimerRef, silenceTimerRef, restartTimerRef]) {
      if (ref.current) {
        clearTimeout(ref.current);
        ref.current = null;
      }
    }
    setThinking(false);
  }

  function scheduleRestart(ms: number) {
    if (restartTimerRef.current) return;
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, ms);
  }

  /**
   * Cloud voice (Gemini TTS, server-side route /api/genie-tts): the
   * fallback when the device has no English voice. The key never
   * reaches the browser — the route returns audio only. If the cloud
   * voice is also unavailable (no key / 429), say so plainly and tell
   * the user how to add a voice on his phone (iOS Settings >
   * Accessibility > Spoken Content > Voices). When a native voice DOES
   * exist, this is never called.
   */
  function speakViaCloud(text: string, onDone?: () => void, onNoVoice?: () => void) {
    const speakable = toSpeakableChunks(text).join(" ");
    fetch("/api/genie-tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: speakable, lang: "en" }),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`tts-${res.status}`);
        const data = (await res.json()) as { audio?: unknown; sampleRate?: unknown };
        if (typeof data?.audio !== "string" || !data.audio) throw new Error("tts-no-audio");
        setSpeaking(true);
        speakingRef.current = true;
        const stop = playPcmAudio(
          data.audio,
          typeof data.sampleRate === "number" ? data.sampleRate : 24000,
          () => {
            setSpeaking(false);
            speakingRef.current = false;
            cloudAudioStopRef.current = null;
            onDone?.();
          },
        );
        if (!stop) {
          setSpeaking(false);
          speakingRef.current = false;
          onDone?.();
          return;
        }
        cloudAudioStopRef.current = stop;
        if (typeof window !== "undefined") {
          (window as unknown as { __GENIE_CLOUD_TTS__?: unknown }).__GENIE_CLOUD_TTS__ = {
            played: true,
            lang: "en",
          };
        }
      })
      .catch(() => {
        stickyNoteRef.current = true;
        setTalkNote("cloudVoiceUnavailable");
        onNoVoice?.();
        onDone?.();
      });
  }

  /**
   * Speak a reply naturally: the written bubble keeps the full answer,
   * but the spoken version is first made speakable (numbers, %, $ and
   * acronyms expanded into words), then spoken sentence by sentence as
   * separate utterances with a short pause between them, at a slightly
   * slower rate (~0.9). The best English voice is picked per utterance
   * (Natural/Enhanced/Premium first). If the device has no voice at
   * all, the cloud voice is tried first (speakViaCloud — Gemini TTS,
   * server-side); only if that is also unavailable does the panel say
   * so honestly and the reply stays text-only. End/Stop invalidates
   * the chunk token, so the chain stops cleanly mid-reply.
   */
  function speak(text: string, onDone?: () => void, onNoVoice?: () => void) {
    if (typeof window === "undefined" || !window.speechSynthesis) {
      onDone?.();
      return;
    }
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
    cloudAudioStopRef.current?.();
    cloudAudioStopRef.current = null;
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    const chunks = toSpeakableChunks(text);
    const token = ++speakTokenRef.current;
    // Voices may still be loading (on iOS getVoices() is often empty
    // at first) — wait for them before deciding the device has none.
    // If End/Stop lands while waiting, the token is stale and nothing speaks.
    void getVoicesReady().then((voices) => {
      if (token !== speakTokenRef.current) return; // stopped while waiting
      if (!hasVoiceFor(voices)) {
        // No native English voice on this device — fall back to the
        // cloud voice. Never fail silently.
        speakViaCloud(text, onDone, onNoVoice);
        return;
      }
      const rate = 0.9;
      let idx = 0;
      setSpeaking(true);
      speakingRef.current = true;
      const finish = () => {
        if (speakTimerRef.current) {
          clearTimeout(speakTimerRef.current);
          speakTimerRef.current = null;
        }
        setSpeaking(false);
        speakingRef.current = false;
        utteranceRef.current = null;
        onDone?.();
      };
      const speakNext = () => {
        if (token !== speakTokenRef.current) return; // stopped / superseded
        if (idx >= chunks.length) {
          finish();
          return;
        }
        const chunk = chunks[idx++];
        const utter = new SpeechSynthesisUtterance(chunk);
        utter.lang = speechLang();
        const voice = pickVoice(voices);
        if (voice) {
          try {
            utter.voice = voice;
          } catch {
            /* a foreign voice object (e.g. a test stub) is rejected — the
               utterance still speaks without it */
          }
        }
        utter.rate = rate;
        utter.pitch = 1;
        utteranceRef.current = utter;
        const startedAt = Date.now();
        let done = false;
        const next = () => {
          if (done) return;
          done = true;
          if (speakTimerRef.current) {
            clearTimeout(speakTimerRef.current);
            speakTimerRef.current = null;
          }
          // Short pause between sentences, then the next chunk.
          speakTimerRef.current = setTimeout(speakNext, 250);
        };
        // Safety timer: if the browser never fires onend (headless, or no
        // voice installed), move on after an estimated duration instead of
        // hanging the Talk loop. An onend/onerror within half a second of
        // starting is ignored as spurious.
        const estimateMs = Math.min(30000, Math.max(2000, (chunk.length / 12) * 1000));
        speakTimerRef.current = setTimeout(next, estimateMs);
        utter.onend = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        utter.onerror = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        try {
          window.speechSynthesis.speak(utter);
        } catch {
          next();
        }
      };
      speakNext();
    });
  }

  /** Stop a Hear-reply playback (the Stop label on the same button). */
  function stopHearing() {
    speakTokenRef.current++; // invalidate any in-flight chunk chain
    utteranceRef.current = null;
    cloudAudioStopRef.current?.();
    cloudAudioStopRef.current = null;
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    setSpeaking(false);
    speakingRef.current = false;
    setHearingId(null);
  }

  /**
   * Hear reply (Type mode): speak one Genie reply aloud in English —
   * the path for phones that cannot listen, and for anyone who typed
   * but wants to hear the answer. Tapping again stops it. When the
   * device has no voice, the panel says so honestly instead of staying
   * silently text-only.
   */
  function hearReply(m: Msg) {
    if (hearingId === m.id) {
      stopHearing();
      return;
    }
    setHearNote("");
    setHearingId(m.id);
    const clear = () => setHearingId((cur) => (cur === m.id ? null : cur));
    speak(m.text, clear, () => {
      clear();
      setHearNote(GENIE_TALK.cloudVoiceUnavailable);
    });
  }

  function answer(text: string, speakReply: boolean) {
    const currentCtx = ctxRef.current;
    setThinking(true);
    timerRef.current = setTimeout(() => {
      const { text: reply } = answerQuestion(text, currentCtx, "en");
      setThinking(false);
      finalizingRef.current = false;
      setTalkNote(null); // any stale voice note is done once the reply lands
      // Talk replies go to the memory-only Talk list; Type replies to
      // the persisted history. Never the other way round.
      if (modeRef.current === "talk") pushTalkMsg("genie", reply);
      else pushMsg("genie", reply);
      if (speakReply) {
        speak(reply, () => {
          // Talk loop: once the reply finishes, listen for the next turn.
          if (modeRef.current === "talk") startListening();
        });
      }
    }, 450);
  }

  function send(text: string) {
    const q = text.trim();
    if (!q || thinking) return;
    stopHearing();
    setHearNote("");
    pushMsg("user", q);
    setInput("");
    answer(q, false);
  }

  /** Start one listening pass in Talk mode. Recognition is paused while Genie speaks. */
  function startListening() {
    if (modeRef.current !== "talk") return;
    if (recognitionRef.current) return;
    if (micDeniedRef.current) return;
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setTalkUnsupported(true);
      setTalkNote("unsupported");
      return;
    }
    const rec: RecognitionLike = new Ctor();
    rec.lang = speechLang();
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;
    recognitionRef.current = rec;
    setListening(true);
    // A sticky note (no voice for this language) survives the resume;
    // a transient note (e.g. the retry note) clears once listening is
    // live again.
    if (!stickyNoteRef.current) setTalkNote(null);
    rec.onresult = (e) => {
      let newFinal = "";
      let newInterim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const transcript = r[0]?.transcript ?? "";
        if (!transcript) continue;
        if (r[0]?.isFinal) newFinal += transcript;
        else newInterim += transcript;
      }
      if (newFinal) {
        finalRef.current = (finalRef.current + " " + newFinal).trim();
        errCountRef.current = 0;
      }
      if (newInterim) interimRef.current = newInterim;
      if (newFinal || newInterim) {
        heardRef.current = true;
        errCountRef.current = 0;
        setLiveTranscript((finalRef.current + " " + interimRef.current).trim());
        // Reset the silence clock on every bit of speech — the turn ends
        // only after SILENCE_MS with nothing heard.
        if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = setTimeout(finalizeTurn, SILENCE_MS);
      }
    };
    rec.onerror = (e) => {
      recognitionRef.current = null;
      setListening(false);
      if (e.error === "aborted") return; // our own Stop/End — stay silent
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        micDeniedRef.current = true;
        setMicDenied(true);
        // A sticky fallback notice (Live failed, Talk is on the browser
        // voice) must survive: the status line already says the mic is
        // denied, and wiping the note would hide why Talk fell back.
        if (!stickyNoteRef.current) setTalkNote("micDenied");
        return;
      }
      if (e.error === "language-not-supported") {
        // The phone cannot recognise English here — say so plainly and
        // offer Type mode instead of retrying a dead end.
        setTalkUnsupported(true);
        setTalkNote("unsupported");
        return;
      }
      // no-speech / network / audio-capture: keep Talk alive, retry.
      errCountRef.current += 1;
      if (errCountRef.current >= MAX_AUTO_RETRIES) {
        // The browser's recognition keeps failing (e.g. its speech
        // service is unreachable here) — stop the retry loop instead of
        // spinning on "Listening…" forever. Terminal, honest state:
        // Type mode is offered and onend will not restart us.
        setTalkUnsupported(true);
        setTalkNote("voiceUnavailable");
        return;
      }
      setTalkNote("retry");
      if (modeRef.current === "talk") {
        scheduleRestart(1000);
      }
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
      // Chrome ends recognition on its own — restart while Talk is active,
      // unless we are mid-turn (speaking) or finalizing a turn — and
      // never after the error budget is spent (see onerror: restarting
      // there would loop forever on a dead recognition service).
      if (
        modeRef.current === "talk" &&
        !speakingRef.current &&
        !finalizingRef.current &&
        !micDeniedRef.current &&
        errCountRef.current < MAX_AUTO_RETRIES
      ) {
        scheduleRestart(RESTART_MS);
      }
    };
    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      setListening(false);
      errCountRef.current += 1;
      if (errCountRef.current >= MAX_AUTO_RETRIES) {
        setTalkUnsupported(true);
        setTalkNote("voiceUnavailable");
        return;
      }
      setTalkNote("retry");
      if (modeRef.current === "talk") {
        scheduleRestart(1000);
      }
    }
  }

  /** Silence ended the user's turn: send what was heard to Genie. */
  function finalizeTurn() {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    const q = (finalRef.current + " " + interimRef.current).trim();
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    setLiveTranscript("");
    setTalkNote(null); // a finished turn clears any stale voice note
    stickyNoteRef.current = false;
    if (!q) {
      // Silence with no speech: just keep listening.
      if (modeRef.current === "talk" && !speakingRef.current) startListening();
      return;
    }
    if (modeRef.current !== "talk") return;
    finalizingRef.current = true;
    // Stop recognition before Genie speaks — it must not hear its own voice.
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* ignore */
      }
    }
    setListening(false);
    pushTalkMsg("user", q);
    answer(q, true);
  }

  /** Mint a Live token from the server route. The engine maps the
   * machine-readable error to its failure kinds. The key never
   * reaches the browser — the route returns a token only. */
  async function fetchLiveToken(): Promise<{ token?: string; error?: string }> {
    try {
      const res = await fetch("/api/genie-live-token", { method: "POST" });
      if (!res.ok) {
        if (res.status === 503) return { error: "no-key" };
        if (res.status === 429) return { error: "rate-limited" };
        return { error: "unavailable" };
      }
      const data = (await res.json()) as { token?: unknown };
      if (typeof data?.token !== "string" || !data.token) return { error: "unavailable" };
      return { token: data.token };
    } catch {
      return { error: "unavailable" };
    }
  }

  /** Live session failed (or the key isn't set up): say so plainly
   * and fall back to the browser voice — never a silent downgrade. If
   * the browser can't listen either, Talk says that instead and offers
   * Type mode. */
  function handleLiveFailure(kind: LiveFailureKind) {
    liveSessionRef.current = null;
    if (kind === "mic-denied") {
      micDeniedRef.current = true;
      setMicDenied(true);
      // Keep a sticky fallback notice if one is showing — the status
      // line already says the mic is denied.
      if (!stickyNoteRef.current) setTalkNote("micDenied");
      return; // talkEngineRef stays "live" — the circle retries Live
    }
    if (kind === "unsupported") {
      talkEngineRef.current = null;
      setTalkUnsupported(true);
      setTalkNote("unsupported");
      return;
    }
    talkEngineRef.current = "browser";
    setVoicePath("browser");
    const noteKey: TalkNoteKey =
      kind === "no-key"
        ? "fallbackNoKey"
        : kind === "rate-limited"
          ? "fallbackRateLimited"
          : "fallbackFailed";
    // The fallback notice must survive startListening() below (which
    // clears transient notes) — like the no-voice note, it is sticky
    // until the next finished turn. Without this the user never sees
    // why Talk is on the browser voice.
    stickyNoteRef.current = true;
    setTalkNote(noteKey);
    if (getRecognitionCtor()) {
      startListening();
    } else {
      setTalkUnsupported(true);
      setTalkNote("unsupported");
    }
  }

  /** Start a Gemini Live Talk session. Failures surface through
   * onFailure -> handleLiveFailure (plain-language fallback). */
  function startLiveTalk() {
    talkEngineRef.current = "live";
    setVoicePath("live");
    const snapshot = buildLiveSnapshot(ctxRef.current);
    lastSnapshotRef.current = snapshot;
    const session = new GenieLiveSession({
      fetchToken: fetchLiveToken,
      systemInstruction: buildLiveSystemInstruction(snapshot),
      tools: liveTools(),
      onToolCall: async (name, args) => {
        if (name !== "getBooksSnapshot") return { error: "unknown_tool" };
        return executeBooksSnapshot(ctxRef.current, args);
      },
      callbacks: {
        onState: (s: LiveVoiceState) => {
          if (s === "listening") {
            setListening(true);
            setSpeaking(false);
          } else if (s === "speaking") {
            setSpeaking(true);
            setListening(false);
          } else {
            setListening(false);
            setSpeaking(false);
          }
        },
        onUserTranscript: (text) => {
          liveUserTextRef.current = text;
          setLiveTranscript(text);
        },
        onModelTranscript: (text) => {
          liveModelTextRef.current = text;
        },
        onTurnComplete: (userText, modelText) => {
          // The turn is done: the accumulated transcripts become chat
          // messages (user first, then Genie's spoken reply).
          liveUserTextRef.current = userText;
          liveModelTextRef.current = modelText;
          setLiveTranscript("");
          setTalkNote(null);
          flushLiveTurn();
        },
        onFailure: (kind) => {
          if (modeRef.current !== "talk") return;
          handleLiveFailure(kind);
        },
        onIdleEnd: () => {
          // ~60 s of silence: the session ended itself. Return to Type
          // mode — an open mic bills input, so staying in Talk is not
          // an option.
          endTalk();
        },
      },
    });
    liveSessionRef.current = session;
    void session.start();
  }

  function enterTalk() {
    if (mode === "talk") return;
    stopHearing();
    setTalkNote(null);
    stickyNoteRef.current = false;
    setModeBoth("talk");
    // Every Talk session starts fresh: no prior Talk conversation is
    // loaded, and the in-memory list starts with just the greeting.
    setTalkMessages([]);
    pushTalkMsg("genie", GENIE_UI.en.greeting);
    setTalkUnsupported(false);
    micDeniedRef.current = false;
    setMicDenied(false);
    errCountRef.current = 0;
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setLiveTranscript("");
    // Lightweight configured check (GET mints no token): the free-tier
    // note shows whenever Live is configured, even before the mic is
    // granted — a mic-denied browser must still see the Live path.
    setLiveConfigured(false);
    fetch("/api/genie-live-token", { method: "GET" })
      .then((r) => r.json())
      .then((d) => {
        if (modeRef.current === "talk")
          setLiveConfigured((d as { configured?: unknown }).configured === true);
      })
      .catch(() => undefined);
    // Live first (Gemini, free tier). If the key isn't set up, the
    // free tier is busy, or the session fails, Talk falls back to the
    // browser voice and says so plainly — never a silent downgrade.
    startLiveTalk();
  }

  function endTalk() {
    stopAll();
    setModeBoth("type");
  }

  function openPanel() {
    setOpen(true);
    setMinimized(false);
    if (!messages.length) pushMsg("genie", GENIE_UI.en.greeting);
    setTimeout(() => inputRef.current?.focus(), 100);
  }

  function closePanel() {
    stopAll();
    setModeBoth("type");
    setOpen(false);
  }

  const talkNoteText = talkNote ? TALK_NOTE_TEXT[talkNote] : "";
  // Talk shows only the current session's turns (memory only); Type
  // shows the persisted history. The two are never mixed.
  const visibleMessages = mode === "talk" ? talkMessages : messages;
  // When the mic is denied, the status must say so — it used to keep
  // saying "Listening…" while the red banner said otherwise.
  const talkStatus = talkUnsupported
    ? talkNoteText
    : micDenied
      ? GENIE_TALK.micDeniedStatus
      : thinking
        ? GENIE_TALK.thinking
        : speaking
          ? GENIE_TALK.speaking
          : GENIE_TALK.listening;

  return (
    <>
      {!open && (
        <button
          type="button"
          className="genie-fab no-print"
          onClick={openPanel}
          aria-label={GENIE_UI.en.ask}
          data-testid="genie-fab"
        >
          <GenieLamp />
          <span>{GENIE_UI.en.ask}</span>
        </button>
      )}

      {open && (
        <section
          className={`genie-panel no-print ${minimized ? "genie-minimized" : ""}`}
          role="dialog"
          aria-label={GENIE_UI.en.title}
          data-testid="genie-panel"
        >
          <div className="genie-header">
            <span className="genie-header-title">
              <GenieLamp /> {GENIE_UI.en.title}
              {mode === "talk" && <span className="badge bg-danger ms-2">{GENIE_TALK.talk}</span>}
            </span>
            <span className="d-flex align-items-center gap-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => setMinimized((m) => !m)}
                aria-label={GENIE_UI.en.minimize}
                data-testid="genie-minimize"
              >
                {minimized ? "▢" : "—"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={closePanel}
                aria-label={GENIE_UI.en.close}
                data-testid="genie-close"
              >
                ✕
              </button>
            </span>
          </div>

          {!minimized && (
            <>
              <div className="genie-mode-row">
                <div className="btn-group genie-mode-switch" role="group" aria-label={GENIE_UI.en.title}>
                  <button
                    type="button"
                    className={`btn btn-sm ${mode === "type" ? "btn-success active" : "btn-outline-secondary"}`}
                    onClick={() => {
                      if (mode === "talk") endTalk();
                    }}
                    aria-pressed={mode === "type"}
                    data-testid="genie-mode-type"
                  >
                    {GENIE_TALK.type}
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${mode === "talk" ? "btn-success active" : "btn-outline-secondary"}`}
                    onClick={enterTalk}
                    aria-pressed={mode === "talk"}
                    data-testid="genie-mode-talk"
                  >
                    {GENIE_TALK.talk}
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary"
                  onClick={() => {
                    stopHearing();
                    setHearNote("");
                    // Cancel anything in flight so it cannot land after
                    // the clear: a reply still on its 450ms timer, a Talk
                    // turn waiting out its silence window, and un-flushed
                    // Live transcript text (dropped when Talk ends).
                    if (timerRef.current) {
                      clearTimeout(timerRef.current);
                      timerRef.current = null;
                    }
                    if (silenceTimerRef.current) {
                      clearTimeout(silenceTimerRef.current);
                      silenceTimerRef.current = null;
                    }
                    setThinking(false);
                    finalizingRef.current = false;
                    finalRef.current = "";
                    interimRef.current = "";
                    heardRef.current = false;
                    setLiveTranscript("");
                    liveUserTextRef.current = "";
                    liveModelTextRef.current = "";
                    // Clear clears the conversation on screen: in Talk
                    // mode that is only the in-memory Talk turns (the
                    // persisted Type history is untouched); in Type mode
                    // it clears the persisted history too.
                    if (modeRef.current === "talk") {
                      setTalkMessages([]);
                      pushTalkMsg("genie", GENIE_UI.en.greeting);
                    } else {
                      try {
                        localStorage.removeItem(STORAGE_KEY);
                      } catch {
                        /* ignore */
                      }
                      setMessages([]);
                      pushMsg("genie", GENIE_UI.en.greeting);
                    }
                  }}
                  data-testid="genie-clear"
                >
                  {GENIE_UI.en.clear}
                </button>
              </div>

              {mode === "talk" && (
                <div className="genie-talk-status" data-testid="genie-talk-status">
                  <div className="genie-voice-path" data-testid="genie-voice-path">
                    {voicePath === "live"
                      ? GENIE_TALK.voicePathLive
                      : voicePath === "browser"
                        ? GENIE_TALK.voicePathBrowser
                        : GENIE_TALK.voicePathText}
                  </div>
                  {liveConfigured && (
                    <div className="genie-live-note" data-testid="genie-live-free-note">
                      {GENIE_TALK.liveFreeNote}{" "}
                      <button
                        type="button"
                        className="genie-live-more"
                        onClick={() => setLiveFreeExpanded((v) => !v)}
                        aria-expanded={liveFreeExpanded}
                        data-testid="genie-live-free-more"
                      >
                        {GENIE_TALK.liveFreeMore}
                      </button>
                      {liveFreeExpanded && (
                        <div className="genie-live-details">{GENIE_TALK.liveFreeDetails}</div>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    className={`genie-listen-circle ${listening ? "genie-listening-on" : speaking ? "genie-speaking-on" : micDenied ? "genie-mic-denied" : ""}`}
                    onClick={() => {
                      if (speaking) return;
                      if (micDeniedRef.current) {
                        // Tapping the circle retries the mic: clear the
                        // denied flag and start listening again. If the
                        // browser still refuses, onerror fires and the
                        // state comes back with its note. In Live mode
                        // the retry re-starts the Live session; after a
                        // Live fallback it restarts browser recognition.
                        micDeniedRef.current = false;
                        setMicDenied(false);
                        errCountRef.current = 0;
                        if (talkEngineRef.current === "live") {
                          startLiveTalk();
                        } else {
                          startListening();
                        }
                        return;
                      }
                      if (talkEngineRef.current === "live") {
                        if (!liveSessionRef.current) startLiveTalk();
                        return;
                      }
                      if (!listening) startListening();
                    }}
                    aria-label={talkStatus}
                    data-testid="genie-listen-circle"
                  >
                    <MicIcon />
                  </button>
                  <div className="genie-talk-state">{talkStatus}</div>
                  <div className="genie-transcript" data-testid="genie-transcript">
                    {liveTranscript ? `“${liveTranscript}”` : " "}
                  </div>
                  {talkNoteText && !talkUnsupported && (
                    <div className="genie-talk-note" data-testid="genie-talk-note">
                      {talkNoteText}
                    </div>
                  )}
                  {talkUnsupported && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-primary"
                      onClick={() => endTalk()}
                      data-testid="genie-use-type"
                    >
                      {GENIE_TALK.switchToType}
                    </button>
                  )}
                </div>
              )}

              <div className="genie-messages" data-testid="genie-messages">
                {visibleMessages.map((m) => (
                  <div key={m.id} className={`genie-msg ${m.role === "user" ? "genie-msg-user" : "genie-msg-genie"}`}>
                    <div className="genie-msg-text">{m.text}</div>
                    {m.role === "genie" && mode === "type" && (
                      <button
                        type="button"
                        className="genie-hear"
                        onClick={() => hearReply(m)}
                        data-testid="genie-hear"
                        aria-label={hearingId === m.id ? GENIE_TALK.stopHearing : GENIE_TALK.hearReply}
                      >
                        {hearingId === m.id ? `■ ${GENIE_TALK.stopHearing}` : GENIE_TALK.hearReply}
                      </button>
                    )}
                  </div>
                ))}
                {thinking && (
                  <div className="genie-msg genie-msg-genie" data-testid="genie-thinking">
                    <div className="genie-msg-text">
                      <span className="genie-dots">
                        <span>.</span>
                        <span>.</span>
                        <span>.</span>
                      </span>{" "}
                      {GENIE_TALK.thinking}
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {mode === "type" && (
                <>
                  {hearNote && (
                    <div className="genie-talk-note px-2" data-testid="genie-hear-note">
                      {hearNote}
                    </div>
                  )}
                  <div className="genie-chips">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className="btn btn-sm btn-outline-success genie-chip"
                        onClick={() => send(s.q.en)}
                        disabled={thinking}
                        data-testid="genie-chip"
                      >
                        {s.label.en}
                      </button>
                    ))}
                  </div>

                  <form
                    className="genie-input-row d-flex gap-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      send(input);
                    }}
                  >
                    <input
                      ref={inputRef}
                      type="text"
                      className="form-control form-control-sm"
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      placeholder={GENIE_UI.en.placeholder}
                      aria-label={GENIE_UI.en.placeholder}
                      data-testid="genie-input"
                    />
                    <button type="submit" className="btn btn-sm btn-success" disabled={!input.trim() || thinking} data-testid="genie-send">
                      ➤
                    </button>
                  </form>
                </>
              )}

              {mode === "talk" && (
                <button
                  type="button"
                  className="btn btn-danger w-100 genie-end"
                  onClick={endTalk}
                  data-testid="genie-end"
                >
                  ■ {GENIE_TALK.endCall}
                </button>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}
