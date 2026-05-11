"use client";

import { useState, useEffect, useRef, useCallback } from "react";

type Mode = "stopwatch" | "interval" | "countdown";
type TimerStatus = "idle" | "running" | "paused";
type IntervalPhase = "off" | "on";

interface IntervalPreset {
  label: string;
  offMs: number;
  onMs: number;
}

// Stopwatch is independent — runs alongside interval/countdown
interface SwState {
  running: boolean;
  startedAt: number;
  pausedElapsed: number;
}

// Interval + Countdown share this state (only one active at a time)
interface ActiveTimerState {
  mode: "interval" | "countdown";
  status: TimerStatus;
  elapsed: number;
  countdownTarget: number;
  intervalPresetIndex: number;
  intervalPhase: IntervalPhase;
  intervalPhaseStart: number;
  startedAt: number;
  savedAt: number;
}

interface RestState {
  duration: number;
  startedAt: number;
}

const SW_KEY = "sw-state";
const TIMER_KEY = "timer-state";
const REST_KEY = "rest-state";
const SW_MAX_MS = 2 * 60 * 60 * 1000;

const INTERVAL_PRESETS: IntervalPreset[] = [
  { label: "30s / 45s", offMs: 30000, onMs: 45000 },
  { label: "45s / 60s", offMs: 45000, onMs: 60000 },
  { label: "60s / 60s", offMs: 60000, onMs: 60000 },
  { label: "30s / 60s", offMs: 30000, onMs: 60000 },
];

function loadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveJson(key: string, val: unknown) {
  localStorage.setItem(key, JSON.stringify(val));
}

function fmt(ms: number): string {
  const totalSec = Math.floor(Math.abs(ms) / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const sign = ms < 0 ? "+" : "";
  return `${sign}${m}:${s.toString().padStart(2, "0")}`;
}

function fmtHMS(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function vibrate(pattern: number | number[]) {
  if (typeof navigator !== "undefined" && navigator.vibrate) {
    navigator.vibrate(pattern);
  }
}

let audioCtx: AudioContext | null = null;
let audioUnlocked = false;

function getAudioCtx(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function unlockAudio() {
  if (audioUnlocked) return;
  const ctx = getAudioCtx();
  // Play a silent buffer to unlock audio on iOS
  const buffer = ctx.createBuffer(1, 1, 22050);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  source.start(0);
  audioUnlocked = true;
}

function playWorkTone() {
  const ctx = getAudioCtx();
  const now = ctx.currentTime;
  [523.25, 659.25, 783.99].forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.7, now + i * 0.15);
    gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.15 + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now + i * 0.15);
    osc.stop(now + i * 0.15 + 0.25);
  });
}

function playRestTone() {
  const ctx = getAudioCtx();
  const now = ctx.currentTime;
  [659.25, 523.25].forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.6, now + i * 0.3);
    gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.3 + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now + i * 0.3);
    osc.stop(now + i * 0.3 + 0.6);
  });
}

// Compute current interval phase after arbitrary elapsed time (handles app backgrounding)
function computeIntervalPhase(
  totalElapsed: number,
  preset: IntervalPreset
): { phase: IntervalPhase; phaseRemaining: number } {
  const cycleLen = preset.offMs + preset.onMs;
  const inCycle = totalElapsed % cycleLen;
  if (inCycle < preset.offMs) {
    return { phase: "off", phaseRemaining: preset.offMs - inCycle };
  }
  return { phase: "on", phaseRemaining: preset.onMs - (inCycle - preset.offMs) };
}

export default function TimerApp() {
  const [mode, setMode] = useState<Mode>("stopwatch");

  // --- Stopwatch (independent, wall-clock) ---
  const [swRunning, setSwRunning] = useState(false);
  const [swStartedAt, setSwStartedAt] = useState(0);
  const [swPausedElapsed, setSwPausedElapsed] = useState(0);
  const [swDisplay, setSwDisplay] = useState(0);

  // --- Active timer (interval / countdown) ---
  const [activeStatus, setActiveStatus] = useState<TimerStatus>("idle");
  const [activeElapsed, setActiveElapsed] = useState(0);
  const [activeStartedAt, setActiveStartedAt] = useState(0);
  const [countdownTarget, setCountdownTarget] = useState(60000);
  const [customMin, setCustomMin] = useState("");

  // Interval-specific
  const [intervalPresetIndex, setIntervalPresetIndex] = useState(0);
  const [intervalPhase, setIntervalPhase] = useState<IntervalPhase>("off");
  const [intervalTotalElapsed, setIntervalTotalElapsed] = useState(0);
  const [intervalPhaseRemaining, setIntervalPhaseRemaining] = useState(0);
  const intervalStartedAtRef = useRef(0);

  // --- Rest timer ---
  const [restDuration, setRestDuration] = useState(0);
  const [restStartedAt, setRestStartedAt] = useState(0);
  const [restRemaining, setRestRemaining] = useState(0);
  const [restDone, setRestDone] = useState(false);

  // --- Refs ---
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const restIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const restDismissRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const hasVibratedRef = useRef(false);
  const initializedRef = useRef(false);
  const prevIntervalPhaseRef = useRef<IntervalPhase>("off");

  const acquireWakeLock = useCallback(async () => {
    try {
      if ("wakeLock" in navigator && document.visibilityState === "visible") {
        wakeLockRef.current = await navigator.wakeLock.request("screen");
      }
    } catch {}
  }, []);

  const releaseWakeLock = useCallback(() => {
    wakeLockRef.current?.release();
    wakeLockRef.current = null;
  }, []);

  // --- Persistence helpers ---
  const saveSw = useCallback((running: boolean, startedAt: number, pausedElapsed: number) => {
    saveJson(SW_KEY, { running, startedAt, pausedElapsed });
  }, []);

  const saveActiveTimer = useCallback(() => {
    // called from effects that have access to current state
  }, []);

  // --- Init: restore all state from localStorage ---
  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    // Restore stopwatch
    const sw = loadJson<SwState>(SW_KEY);
    if (sw) {
      if (sw.running && sw.startedAt > 0) {
        const total = sw.pausedElapsed + (Date.now() - sw.startedAt);
        if (total >= SW_MAX_MS) {
          saveJson(SW_KEY, { running: false, startedAt: 0, pausedElapsed: 0 });
        } else {
          setSwRunning(true);
          setSwStartedAt(sw.startedAt);
          setSwPausedElapsed(sw.pausedElapsed);
          setSwDisplay(total);
        }
      } else {
        setSwPausedElapsed(sw.pausedElapsed || 0);
        setSwDisplay(sw.pausedElapsed || 0);
      }
    }

    // Restore active timer (interval/countdown)
    const saved = loadJson<ActiveTimerState>(TIMER_KEY);
    if (saved) {
      setMode(saved.mode === "interval" || saved.mode === "countdown" ? saved.mode : "stopwatch");
      setCountdownTarget(saved.countdownTarget);
      setIntervalPresetIndex(saved.intervalPresetIndex ?? 0);

      if (saved.status === "running" && saved.startedAt > 0) {
        const totalElapsed = Date.now() - saved.startedAt;

        if (saved.mode === "countdown") {
          setActiveElapsed(totalElapsed);
          setActiveStartedAt(saved.startedAt);
          setActiveStatus("running");
          hasVibratedRef.current = totalElapsed >= saved.countdownTarget;
          setMode("countdown");
        } else if (saved.mode === "interval") {
          intervalStartedAtRef.current = saved.startedAt;
          setActiveStartedAt(saved.startedAt);
          setIntervalTotalElapsed(totalElapsed);
          const preset = INTERVAL_PRESETS[saved.intervalPresetIndex ?? 0];
          const { phase, phaseRemaining } = computeIntervalPhase(totalElapsed, preset);
          setIntervalPhase(phase);
          prevIntervalPhaseRef.current = phase;
          setIntervalPhaseRemaining(phaseRemaining);
          setActiveStatus("running");
          setMode("interval");
        }
      } else if (saved.status === "paused") {
        setActiveElapsed(saved.elapsed);
        setActiveStatus("paused");
        setMode(saved.mode === "interval" || saved.mode === "countdown" ? saved.mode : "stopwatch");
        if (saved.mode === "interval") {
          setIntervalTotalElapsed(saved.elapsed);
          const preset = INTERVAL_PRESETS[saved.intervalPresetIndex ?? 0];
          const { phase, phaseRemaining } = computeIntervalPhase(saved.elapsed, preset);
          setIntervalPhase(phase);
          prevIntervalPhaseRef.current = phase;
          setIntervalPhaseRemaining(phaseRemaining);
        }
      }
    }

    // Restore rest timer
    const savedRest = loadJson<RestState>(REST_KEY);
    if (savedRest && savedRest.startedAt > 0) {
      const remaining = savedRest.duration - (Date.now() - savedRest.startedAt);
      if (remaining > -10000) {
        setRestDuration(savedRest.duration);
        setRestStartedAt(savedRest.startedAt);
        if (remaining <= 0) {
          setRestDone(true);
          setRestRemaining(0);
        } else {
          setRestRemaining(remaining);
        }
      } else {
        localStorage.removeItem(REST_KEY);
      }
    }
  }, []);

  // --- Main tick: drives stopwatch + active timer display ---
  useEffect(() => {
    const anyRunning = swRunning || activeStatus === "running";
    if (anyRunning) {
      tickRef.current = setInterval(() => {
        const now = Date.now();

        if (swRunning) {
          const total = swPausedElapsed + (now - swStartedAt);
          if (total >= SW_MAX_MS) {
            setSwRunning(false);
            setSwStartedAt(0);
            setSwPausedElapsed(0);
            setSwDisplay(0);
            saveJson(SW_KEY, { running: false, startedAt: 0, pausedElapsed: 0 });
          } else {
            setSwDisplay(total);
          }
        }

        if (activeStatus === "running") {
          if (mode === "countdown") {
            setActiveElapsed(now - activeStartedAt);
          } else if (mode === "interval") {
            const total = now - intervalStartedAtRef.current;
            setIntervalTotalElapsed(total);
            const preset = INTERVAL_PRESETS[intervalPresetIndex];
            const { phase, phaseRemaining } = computeIntervalPhase(total, preset);
            setIntervalPhase(phase);
            setIntervalPhaseRemaining(phaseRemaining);
          }
        }
      }, 50);
      acquireWakeLock();
    } else {
      if (tickRef.current) clearInterval(tickRef.current);
      tickRef.current = null;
      if (!swRunning && activeStatus === "idle" && restStartedAt === 0) {
        releaseWakeLock();
      }
    }
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
    };
  }, [swRunning, activeStatus, mode, swStartedAt, swPausedElapsed, activeStartedAt, intervalPresetIndex, acquireWakeLock, releaseWakeLock, restStartedAt]);

  // --- Interval phase transition sounds ---
  useEffect(() => {
    if (mode !== "interval" || activeStatus !== "running") return;
    if (intervalPhase !== prevIntervalPhaseRef.current) {
      if (intervalPhase === "on") playWorkTone(); else playRestTone();
      vibrate([200, 100, 200]);
      prevIntervalPhaseRef.current = intervalPhase;
    }
  }, [intervalPhase, mode, activeStatus]);

  // --- Countdown vibrate on completion ---
  useEffect(() => {
    if (mode === "countdown" && activeStatus === "running" && activeElapsed >= countdownTarget && !hasVibratedRef.current) {
      hasVibratedRef.current = true;
      vibrate([200, 100, 200, 100, 200]);
    }
  }, [activeElapsed, mode, activeStatus, countdownTarget]);

  // --- Persist active timer state ---
  useEffect(() => {
    if (!initializedRef.current) return;
    if (mode === "stopwatch") return;
    const state: ActiveTimerState = {
      mode: mode as "interval" | "countdown",
      status: activeStatus,
      elapsed: mode === "interval" ? intervalTotalElapsed : activeElapsed,
      countdownTarget,
      intervalPresetIndex,
      intervalPhase,
      intervalPhaseStart: 0,
      startedAt: mode === "interval" ? intervalStartedAtRef.current : activeStartedAt,
      savedAt: Date.now(),
    };
    saveJson(TIMER_KEY, state);
  }, [mode, activeStatus, activeElapsed, countdownTarget, intervalPresetIndex, intervalPhase, intervalTotalElapsed, activeStartedAt]);

  // --- Rest timer tick ---
  useEffect(() => {
    if (restStartedAt > 0 && !restDone) {
      restIntervalRef.current = setInterval(() => {
        const rem = restDuration - (Date.now() - restStartedAt);
        if (rem <= 0) {
          setRestRemaining(0);
          setRestDone(true);
          playWorkTone();
          vibrate([200, 100, 200]);
          if (restIntervalRef.current) clearInterval(restIntervalRef.current);
        } else {
          setRestRemaining(rem);
        }
      }, 50);
      acquireWakeLock();
      return () => {
        if (restIntervalRef.current) clearInterval(restIntervalRef.current);
      };
    }
  }, [restStartedAt, restDone, restDuration, acquireWakeLock]);

  // --- Rest timer auto-dismiss ---
  useEffect(() => {
    if (restDone) {
      restDismissRef.current = setTimeout(() => {
        setRestDone(false);
        setRestStartedAt(0);
        setRestDuration(0);
        localStorage.removeItem(REST_KEY);
        if (!swRunning && activeStatus !== "running") releaseWakeLock();
      }, 10000);
      return () => {
        if (restDismissRef.current) clearTimeout(restDismissRef.current);
      };
    }
  }, [restDone, swRunning, activeStatus, releaseWakeLock]);

  // --- Persist rest timer ---
  useEffect(() => {
    if (restStartedAt > 0 && !restDone) {
      saveJson(REST_KEY, { duration: restDuration, startedAt: restStartedAt });
    }
  }, [restStartedAt, restDuration, restDone]);

  // --- Visibility + beforeunload persistence ---
  useEffect(() => {
    const persist = () => {
      if (swRunning) {
        saveSw(true, swStartedAt, swPausedElapsed);
      }
      if (mode !== "stopwatch" && activeStatus !== "idle") {
        const state: ActiveTimerState = {
          mode: mode as "interval" | "countdown",
          status: activeStatus,
          elapsed: mode === "interval" ? intervalTotalElapsed : activeElapsed,
          countdownTarget,
          intervalPresetIndex,
          intervalPhase,
          intervalPhaseStart: 0,
          startedAt: mode === "interval" ? intervalStartedAtRef.current : activeStartedAt,
          savedAt: Date.now(),
        };
        saveJson(TIMER_KEY, state);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (swRunning || activeStatus === "running" || (restStartedAt > 0 && !restDone)) {
          acquireWakeLock();
        }
      } else {
        persist();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", persist);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", persist);
    };
  }, [swRunning, swStartedAt, swPausedElapsed, mode, activeStatus, activeElapsed, countdownTarget, intervalPresetIndex, intervalPhase, intervalTotalElapsed, activeStartedAt, restStartedAt, restDone, acquireWakeLock, saveSw]);

  // --- Stopwatch actions ---
  const swStart = () => {
    unlockAudio();
    const now = Date.now();
    setSwRunning(true);
    setSwStartedAt(now);
    setSwPausedElapsed(0);
    setSwDisplay(0);
    saveSw(true, now, 0);
  };
  const swPause = () => {
    const total = swPausedElapsed + (Date.now() - swStartedAt);
    setSwRunning(false);
    setSwPausedElapsed(total);
    setSwDisplay(total);
    saveSw(false, 0, total);
  };
  const swResume = () => {
    const now = Date.now();
    setSwRunning(true);
    setSwStartedAt(now);
    saveSw(true, now, swPausedElapsed);
  };
  const swStop = () => {
    setSwRunning(false);
    setSwStartedAt(0);
    setSwPausedElapsed(0);
    setSwDisplay(0);
    saveJson(SW_KEY, { running: false, startedAt: 0, pausedElapsed: 0 });
  };

  // --- Active timer actions (interval / countdown) ---
  const startActiveTimer = () => {
    unlockAudio();
    const now = Date.now();
    if (mode === "interval") {
      playRestTone();
      intervalStartedAtRef.current = now;
      setActiveStartedAt(now);
      setIntervalPhase("off");
      prevIntervalPhaseRef.current = "off";
      setIntervalTotalElapsed(0);
      const preset = INTERVAL_PRESETS[intervalPresetIndex];
      setIntervalPhaseRemaining(preset.offMs);
    } else {
      setActiveStartedAt(now);
      setActiveElapsed(0);
      hasVibratedRef.current = false;
    }
    setActiveStatus("running");
  };

  const pauseActiveTimer = () => {
    if (mode === "interval") {
      setIntervalTotalElapsed(Date.now() - intervalStartedAtRef.current);
    } else {
      setActiveElapsed(Date.now() - activeStartedAt);
    }
    setActiveStatus("paused");
  };

  const resumeActiveTimer = () => {
    const now = Date.now();
    if (mode === "interval") {
      intervalStartedAtRef.current = now - intervalTotalElapsed;
      setActiveStartedAt(now - intervalTotalElapsed);
    } else {
      setActiveStartedAt(now - activeElapsed);
    }
    setActiveStatus("running");
  };

  const stopActiveTimer = () => {
    setActiveStatus("idle");
    setActiveElapsed(0);
    setIntervalTotalElapsed(0);
    setIntervalPhase("off");
    prevIntervalPhaseRef.current = "off";
    intervalStartedAtRef.current = 0;
    setActiveStartedAt(0);
    hasVibratedRef.current = false;
    localStorage.removeItem(TIMER_KEY);
    if (!swRunning && restStartedAt === 0) releaseWakeLock();
  };

  // --- Rest timer actions ---
  const restSyncRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRest = (dur: number) => {
    unlockAudio();
    if (restIntervalRef.current) clearInterval(restIntervalRef.current);
    if (restDismissRef.current) clearTimeout(restDismissRef.current);
    if (restSyncRef.current) clearTimeout(restSyncRef.current);

    const doStart = () => {
      playRestTone();
      const now = Date.now();
      setRestDuration(dur);
      setRestStartedAt(now);
      setRestRemaining(dur);
      setRestDone(false);
      saveJson(REST_KEY, { duration: dur, startedAt: now });
    };

    // Sync to next stopwatch second boundary if stopwatch is running
    if (swRunning && swStartedAt > 0) {
      const swElapsed = Date.now() - swStartedAt + swPausedElapsed;
      const msUntilNextSec = 1000 - (swElapsed % 1000);
      if (msUntilNextSec > 10 && msUntilNextSec < 990) {
        // Show "waiting" state immediately
        setRestDuration(dur);
        setRestRemaining(dur);
        setRestDone(false);
        restSyncRef.current = setTimeout(doStart, msUntilNextSec);
      } else {
        doStart();
      }
    } else {
      doStart();
    }
  };

  const cancelRest = () => {
    if (restIntervalRef.current) clearInterval(restIntervalRef.current);
    if (restDismissRef.current) clearTimeout(restDismissRef.current);
    if (restSyncRef.current) clearTimeout(restSyncRef.current);
    setRestDuration(0);
    setRestStartedAt(0);
    setRestRemaining(0);
    setRestDone(false);
    localStorage.removeItem(REST_KEY);
    if (!swRunning && activeStatus !== "running") releaseWakeLock();
  };

  const setCustomCountdown = () => {
    const m = parseInt(customMin) || 0;
    if (m > 0) {
      setCountdownTarget(m * 60 * 1000);
      setCustomMin("");
    }
  };

  // --- Display logic ---
  const countdownDisplay = countdownTarget - activeElapsed;
  const isOvertime = mode === "countdown" && activeStatus !== "idle" && countdownDisplay < 0;
  const isWarning = mode === "countdown" && activeStatus === "running" && countdownDisplay > 0 && countdownDisplay <= 10000;
  const intervalOnWarning = mode === "interval" && activeStatus === "running" && intervalPhase === "on" && intervalPhaseRemaining <= 10000;

  const getCardBg = () => {
    if (mode === "interval" && activeStatus !== "idle") {
      return intervalPhase === "off" ? "bg-blue-100" : "bg-white";
    }
    if (mode === "countdown") {
      if (activeStatus === "idle") return "bg-white";
      if (isOvertime) return "bg-red-100";
      if (isWarning) return "bg-amber-100";
      return "bg-lime-100";
    }
    if (mode === "stopwatch") {
      if (!swRunning && swPausedElapsed === 0) return "bg-white";
      return swRunning ? "bg-lime-100" : "bg-white";
    }
    return "bg-white";
  };

  const getTimerColor = () => {
    if (mode === "interval") {
      if (intervalOnWarning) return "text-red-600";
      if (activeStatus === "paused") return "text-amber-600";
      return "text-gray-900";
    }
    if (mode === "countdown") {
      if (isOvertime) return "text-red-600";
      if (activeStatus === "paused") return "text-amber-600";
      return "text-gray-900";
    }
    if (mode === "stopwatch") {
      if (!swRunning && swPausedElapsed > 0) return "text-amber-600";
      return "text-gray-900";
    }
    return "text-gray-900";
  };

  // Can switch tabs freely unless interval or countdown is actively running/paused
  const tabsLocked = activeStatus !== "idle";

  const presets = [
    { label: "8m", ms: 480000 },
    { label: "10m", ms: 600000 },
    { label: "12m", ms: 720000 },
    { label: "15m", ms: 900000 },
  ];

  const restPresets = [
    { label: "30s", ms: 30000 },
    { label: "45s", ms: 45000 },
    { label: "60s", ms: 60000 },
    { label: "75s", ms: 75000 },
    { label: "90s", ms: 90000 },
  ];

  return (
    <div className="flex flex-col items-center min-h-full bg-gray-50 px-4 py-6">
      <div className="w-full max-w-[420px] flex flex-col gap-4">
        {/* Header */}
        <h1 className="text-2xl font-bold">Timer</h1>

        {/* Stopwatch running indicator (shown on other tabs) */}
        {mode !== "stopwatch" && (swRunning || swPausedElapsed > 0) && (
          <button
            onClick={() => !tabsLocked && setMode("stopwatch")}
            className={`flex items-center justify-between rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors ${
              tabsLocked ? "bg-lime-50 text-lime-700" : "bg-lime-50 text-lime-700 hover:bg-lime-100 active:bg-lime-200"
            }`}
          >
            <span>{swRunning ? "Stopwatch running" : "Stopwatch paused"}</span>
            <span className="font-mono tabular-nums">{fmtHMS(swDisplay)}</span>
          </button>
        )}

        {/* Mode Tabs */}
        <div className="flex rounded-xl bg-gray-200 p-1">
          {(["stopwatch", "interval", "countdown"] as Mode[]).map((m) => (
            <button
              key={m}
              disabled={tabsLocked && mode !== m}
              onClick={() => setMode(m)}
              className={`flex-1 py-2.5 rounded-lg text-sm font-semibold capitalize transition-colors ${
                mode === m ? "bg-white text-gray-900 shadow-sm" : "text-gray-500"
              } ${tabsLocked && mode !== m ? "opacity-50 cursor-not-allowed" : ""}`}
            >
              {m}
            </button>
          ))}
        </div>

        {/* === STOPWATCH TAB === */}
        {mode === "stopwatch" && (
          <>
            <div className={`rounded-2xl ${getCardBg()} p-8 flex flex-col items-center transition-colors duration-300 shadow-sm`}>
              <div className={`text-7xl font-black tabular-nums ${getTimerColor()} transition-colors`}>
                {fmtHMS(swDisplay)}
              </div>
            </div>
            <div className="flex gap-3">
              {!swRunning && swPausedElapsed === 0 && (
                <button onClick={swStart} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                  Start
                </button>
              )}
              {swRunning && (
                <>
                  <button onClick={swPause} className="flex-1 py-4 rounded-2xl bg-amber-500 text-white font-bold text-lg hover:bg-amber-600 active:bg-amber-700 transition-colors">
                    Pause
                  </button>
                  <button onClick={swStop} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
              {!swRunning && swPausedElapsed > 0 && (
                <>
                  <button onClick={swResume} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                    Resume
                  </button>
                  <button onClick={swStop} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
            </div>
          </>
        )}

        {/* === INTERVAL TAB === */}
        {mode === "interval" && (
          <>
            {activeStatus === "idle" && (
              <div className="grid grid-cols-2 gap-3">
                {INTERVAL_PRESETS.map((p, i) => {
                  const selected = intervalPresetIndex === i;
                  const total = p.offMs + p.onMs;
                  const offPct = Math.round((p.offMs / total) * 100);
                  const onPct = 100 - offPct;
                  return (
                    <button
                      key={i}
                      onClick={() => setIntervalPresetIndex(i)}
                      className={`rounded-2xl p-4 text-left transition-all ${
                        selected
                          ? "bg-blue-600 text-white ring-2 ring-blue-600 ring-offset-2"
                          : "bg-white text-gray-700 hover:bg-gray-50 shadow-sm"
                      }`}
                    >
                      <div className="flex items-baseline gap-1.5 mb-1">
                        <span className="text-2xl font-black tabular-nums">{p.offMs / 1000}</span>
                        <span className={`text-xs font-semibold ${selected ? "text-blue-200" : "text-blue-400"}`}>REST</span>
                      </div>
                      <div className="flex items-baseline gap-1.5 mb-3">
                        <span className="text-2xl font-black tabular-nums">{p.onMs / 1000}</span>
                        <span className={`text-xs font-semibold ${selected ? "text-blue-200" : "text-gray-400"}`}>WORK</span>
                      </div>
                      <div className="flex h-2 rounded-full overflow-hidden gap-0.5">
                        <div className={`rounded-full ${selected ? "bg-blue-300" : "bg-blue-200"}`} style={{ width: `${offPct}%` }} />
                        <div className={`rounded-full ${selected ? "bg-white/40" : "bg-gray-200"}`} style={{ width: `${onPct}%` }} />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className={`rounded-2xl ${getCardBg()} p-8 flex flex-col items-center transition-colors duration-300 shadow-sm`}>
              {activeStatus !== "idle" && (
                <div className={`text-sm font-semibold uppercase tracking-wide mb-2 ${
                  intervalPhase === "off" ? "text-blue-500" : "text-gray-400"
                }`}>
                  {intervalPhase === "off" ? "Rest" : "Work"}
                </div>
              )}
              <div className={`text-7xl font-black tabular-nums ${getTimerColor()} transition-colors`}>
                {activeStatus === "idle" ? "0:00" : fmt(intervalPhaseRemaining)}
              </div>
            </div>

            <div className="flex gap-3">
              {activeStatus === "idle" && (
                <button onClick={startActiveTimer} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                  Start
                </button>
              )}
              {activeStatus === "running" && (
                <>
                  <button onClick={pauseActiveTimer} className="flex-1 py-4 rounded-2xl bg-amber-500 text-white font-bold text-lg hover:bg-amber-600 active:bg-amber-700 transition-colors">
                    Pause
                  </button>
                  <button onClick={stopActiveTimer} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
              {activeStatus === "paused" && (
                <>
                  <button onClick={resumeActiveTimer} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                    Resume
                  </button>
                  <button onClick={stopActiveTimer} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
            </div>
          </>
        )}

        {/* === COUNTDOWN TAB === */}
        {mode === "countdown" && (
          <>
            {activeStatus === "idle" && (
              <div className="flex flex-col gap-3">
                <div className="grid grid-cols-4 gap-2">
                  {presets.map((p) => (
                    <button
                      key={p.label}
                      onClick={() => setCountdownTarget(p.ms)}
                      className={`py-3 rounded-xl text-sm font-semibold transition-colors ${
                        countdownTarget === p.ms
                          ? "bg-blue-600 text-white"
                          : "bg-white text-gray-700 hover:bg-gray-100 shadow-sm"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <input
                    type="number"
                    placeholder="min"
                    value={customMin}
                    onChange={(e) => setCustomMin(e.target.value)}
                    className="flex-1 rounded-xl bg-white px-3 py-3 text-sm text-center shadow-sm outline-none focus:ring-2 focus:ring-blue-300"
                    min="1"
                  />
                  <button
                    onClick={setCustomCountdown}
                    className="rounded-xl bg-gray-800 text-white px-5 py-3 text-sm font-semibold hover:bg-gray-700"
                  >
                    Set
                  </button>
                </div>
              </div>
            )}

            <div className={`rounded-2xl ${getCardBg()} p-8 flex flex-col items-center transition-colors duration-300 shadow-sm`}>
              <div className={`text-7xl font-black tabular-nums ${getTimerColor()} transition-colors`}>
                {fmt(countdownDisplay)}
              </div>
              {activeStatus === "idle" && (
                <div className="text-sm text-gray-400 mt-2">Target: {fmt(countdownTarget)}</div>
              )}
            </div>

            <div className="flex gap-3">
              {activeStatus === "idle" && (
                <button onClick={startActiveTimer} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                  Start
                </button>
              )}
              {activeStatus === "running" && (
                <>
                  <button onClick={pauseActiveTimer} className="flex-1 py-4 rounded-2xl bg-amber-500 text-white font-bold text-lg hover:bg-amber-600 active:bg-amber-700 transition-colors">
                    Pause
                  </button>
                  <button onClick={stopActiveTimer} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
              {activeStatus === "paused" && (
                <>
                  <button onClick={resumeActiveTimer} className="flex-1 py-4 rounded-2xl bg-green-500 text-white font-bold text-lg hover:bg-green-600 active:bg-green-700 transition-colors">
                    Resume
                  </button>
                  <button onClick={stopActiveTimer} className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-bold text-lg hover:bg-red-600 active:bg-red-700 transition-colors">
                    Stop
                  </button>
                </>
              )}
            </div>
          </>
        )}

        {/* Rest Timer (stopwatch tab only) */}
        {mode === "stopwatch" && <div className="bg-white rounded-2xl shadow-sm p-5 flex flex-col gap-4">
          <div className="text-sm font-semibold text-gray-400 uppercase tracking-wide">Rest Timer</div>

          {restDone ? (
            <div className="text-center py-8">
              <span className="text-6xl font-black text-green-500">Go!</span>
            </div>
          ) : restStartedAt > 0 ? (
            <div className="flex items-center justify-between py-4">
              <span className="text-6xl font-black tabular-nums text-blue-600">{fmt(restRemaining)}</span>
              <button
                onClick={cancelRest}
                className="text-3xl text-gray-400 hover:text-gray-600 px-4 py-2"
              >
                &times;
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {restPresets.map((r) => (
                <button
                  key={r.label}
                  onClick={() => startRest(r.ms)}
                  className="py-5 rounded-xl bg-blue-50 text-blue-600 font-bold text-lg hover:bg-blue-100 active:bg-blue-200 transition-colors"
                >
                  {r.label}
                </button>
              ))}
            </div>
          )}
        </div>}
      </div>
    </div>
  );
}
