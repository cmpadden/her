import { Call } from "../call.ts";
import { voices } from "../../agent/lib/protocol.ts";
import { paint } from "./display.js";

const params = new URLSearchParams(location.search);
const mode = params.get("mode") === "live" ? "live" : "duplex";
const voice = voices.find((v) => v === params.get("voice")) ?? voices[0];
const demo = params.get("demo") === "true";
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const button = document.querySelector("#call");
const status = document.querySelector("#status");
const hint = document.querySelector("#enable-hint");

// A silent loop of listening, thinking, and speech. Never opens a mic or socket.
function preview(seconds) {
  const t = seconds % 10;
  const syllable = (0.55 + 0.45 * Math.sin(t * 17)) * (0.65 + 0.35 * Math.sin(t * 7));
  return {
    mic: t > 0.5 && t < 3 ? syllable * 0.18 : 0,
    working: t >= 3 && t < 4.7,
    speaker: t >= 4.7 && t < 9 ? syllable * 0.18 : 0,
  };
}

// Critically damped motion: preserve velocity when a turn changes mid-fold.
// The exact step keeps the same timing across frame rates without overshoot.
function spring(initial) {
  let value = initial,
    velocity = 0;
  return (target, rate, dt) => {
    const offset = value - target;
    const slope = velocity + rate * offset;
    const decay = Math.exp(-rate * dt);
    velocity = (velocity - rate * slope * dt) * decay;
    value = target + (offset + slope * dt) * decay;
    return value;
  };
}

export function connectMonitor(redraw) {
  let call,
    frame,
    started,
    last = 0,
    spokenUntil = 0,
    settleUntil = 0;
  let ready = false,
    ending = false,
    working = false;
  let angle = 0,
    speaker = 0;
  const scale = spring(0.7);
  const fold = spring(0);
  const speed = spring(0.48);
  const idle = demo ? "Replay preview" : "Start voice conversation";
  const notice = document.querySelector("#notice");
  let noticeTimer;
  function clearNotice() {
    clearTimeout(noticeTimer);
    notice.textContent = "";
  }
  function showNotice(message) {
    clearNotice();
    notice.textContent = message;
    for (const animation of notice.getAnimations()) animation.currentTime = 0;
    noticeTimer = setTimeout(clearNotice, 8000);
  }
  const hintTimer = demo
    ? undefined
    : setTimeout(() => {
        hint.hidden = false;
      }, 5000);
  hint.onclick = () => button.click();
  function dismissHint() {
    clearTimeout(hintTimer);
    hint.hidden = true;
  }

  // One continuous timeline for connection, playback, interruptions and hangup.
  function animate(now) {
    frame = requestAnimationFrame(animate);
    const elapsed = now - last;
    if (elapsed < (ready || call || now < settleUntil + 1200 ? 25 : 50)) return;
    last = now;
    const dt = Math.min(elapsed, 80) / 1000;
    const audio = call?.audio;
    const live = ready && !ending && !audio?.paused;
    const levels = live ? (demo ? preview((now - started) / 1000) : audio.levels()) : null;
    const rms = levels?.speaker ?? 0;
    if (rms > 0.009) spokenUntil = now + 420;
    const speaking = live && now < spokenUntil;
    const thinking = live && !speaking && (demo ? levels.working : working);
    const label = ending
      ? "Ending…"
      : !ready
        ? call
          ? "Connecting…"
          : idle
        : audio?.paused
          ? "Click to resume"
          : audio?.muted
            ? "Muted"
            : speaking
              ? "Speaking"
              : thinking
                ? "Thinking…"
                : "Listening";
    const still = reducedMotion.matches;
    if (still && status.textContent === label) return;
    if (status.textContent !== label) status.textContent = label;
    // Keep light responsive to individual syllables, but let the geometry and
    // rotation follow the slower rhythm of the phrase.
    const target = Math.min(1, Math.sqrt(Math.max(0, rms - 0.004) * 9));
    const tau = target > speaker ? 0.04 : 0.145;
    speaker += (target - speaker) * (1 - Math.exp(-dt / tau));
    const turn = live ? 0.64 + 1.45 * speaker + Math.min(0.3, levels.mic * 3) : 0.48;
    const closing = ending || now < settleUntil;
    const size = closing ? 0.7 : ready ? 1 : call ? 0.85 : 0.7;
    if (!still) angle += dt * speed(turn, 7, dt);
    paint({
      listening: label === "Listening",
      angle,
      scale: still ? size : scale(size, 7, dt),
      fold: still ? 0 : fold(thinking || closing ? 1 : 0, speaking ? 6 : 4.6, dt),
      speaker: still ? 0 : speaker,
    });
    redraw();
  }

  function begin() {
    ready = true;
    started = performance.now();
    button.ariaLabel = demo ? "Stop preview" : "End voice conversation";
  }
  function finish(message) {
    if (ready && !ending) settleUntil = performance.now() + 850;
    call = undefined;
    ready = ending = working = false;
    spokenUntil = 0;
    button.ariaLabel = idle;
    if (message) showNotice(message);
  }
  function end() {
    if (demo) return finish();
    if (!call || ending) return;
    if (ready) settleUntil = performance.now() + 850;
    ending = true;
    call.end();
  }
  button.onclick = () => {
    dismissHint();
    clearNotice();
    if (ending) return;
    if (ready && call?.audio?.paused) return call.audio.resume();
    if (call || ready) return end();
    settleUntil = 0;
    if (demo) return begin();
    button.ariaLabel = "Cancel voice conversation";
    call = new Call({
      finish,
      event(event) {
        if (ending) return;
        if (event.type === "agent") {
          working = event.state === "working";
          if (event.state === "failed") showNotice("I couldn’t finish that. Please try again.");
        }
        // Live 1 can answer in writing if it never asks for the agent's reply.
        if (event.type === "utterance.text") showNotice(event.text);
        if (event.type === "ready" && !ready) begin();
      },
    });
    const current = call;
    current.start(mode, voice).catch(() => current.close("Could not connect to voice."));
  };
  window.addEventListener("keydown", (event) => {
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!call && !ready) return;
    if (event.key === "Escape") end();
    if (event.key.toLowerCase() === "m" && ready && !ending) call?.audio.toggleMute();
  });
  const close = () => {
    dismissHint();
    clearNotice();
    call?.close();
    cancelAnimationFrame(frame);
  };
  window.addEventListener("pagehide", close);
  if (import.meta.hot) import.meta.hot.dispose(close);
  if (demo) begin();
  frame = requestAnimationFrame(animate);
}
