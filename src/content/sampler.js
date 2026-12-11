// PornBlock content script — sampler. Loads 4th of 6. Depends on core.js, occlusion.js, discovery.js.
// Provides: stopSampling, sampleEligible, startSampling, drawFrame, watchCanvas, startCanvasSampling,
// sendSample, pumpSamples, watchPoster, classifyPoster, watchMedia, watchBlobImg.
// Fixed 3s cadence, at most 2 concurrent samples, most-visible first; unclassifiable => leave visible.
// A playing video only blocks after 2-of-last-3 samples; degenerate frames are skipped.
// A paused video is multi-sampled (2-of-3 frames at small currentTime offsets)
// before it blocks — a single frame never blocks.
// A poster hit applies a PROVISIONAL block (blur only, source intact): real
// frames re-verify it during playback/seeking and auto-reveal if they're safe.

// ---- Tunables (new in this version) ---------------------------------------
const SAMPLER_DEBUG = false;          // verbose per-sample logging; never logs URLs
const SAMPLER_MAX_SIDE = 1024;        // downscale video/canvas frames to this longest side
const SAMPLER_BLOB_MAX_SIDE = 2048;   // blob images keep a higher cap (one-shot, no cadence cost)
const CANVAS_REQUIRE_PERSIST = false; // true: canvas needs 2-of-3 like video (adds ~3s before a block)
const PAUSE_SAMPLE_COUNT = 3;         // paused-video one-shot: frames sampled per verification pass
const PAUSE_SAMPLE_STEP = 0.5;        // seconds between paused-sample offsets
const POSTER_VERIFY_SAMPLES = 3;      // provisional poster block: safe real frames needed to auto-reveal

// Per-canvas state kept out of the DOM (was a full data URL in a data- attribute).
const canvasLastHash = new WeakMap(); // el -> hash of last classified frame
const canvasForce = new WeakSet();    // el -> bypass static-dedup once (persistence recheck)

function dbg(...args) {
  if (SAMPLER_DEBUG) console.debug("[pornblock]", ...args);
}

function isSecurityError(e) {
  return e instanceof DOMException && e.name === "SecurityError";
}

function markUnclassifiable(el, what) {
  el.dataset.nsfwUnclassifiable = "1"; // leave visible, never retry this source
  dbg("unclassifiable:", what, "- leaving visible");
  stopSampling(el);
}

// FNV-1a over the whole string + length. Cheap, and avoids keeping a
// multi-hundred-KB data URL alive just to detect "canvas didn't change".
function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) + ":" + s.length;
}

function stopSampling(el) {
  if (el.dataset.nsfwSampleTimer) {
    clearInterval(Number(el.dataset.nsfwSampleTimer));
    delete el.dataset.nsfwSampleTimer;
  }
  // Always clear the in-flight marker. Previously it was only cleared when the
  // job was already active, so a job removed from the queue below left the
  // element permanently "in flight" (sampleEligible false forever).
  const reqId = el.dataset.nsfwSampleReq;
  if (reqId) {
    delete el.dataset.nsfwSampleReq;
    if (activeSamples.delete(reqId)) pumpSamples();
  }
  const qi = sampleQueue.findIndex((q) => q.el === el);
  if (qi !== -1) sampleQueue.splice(qi, 1);
  // A provisional poster block must keep being verified while paused: the
  // cadence interval skips paused ticks, so (re)arm its multi-sample pass.
  // Runs AFTER the in-flight cleanup above so the new pass can dispatch.
  // (A confirmed/proven block has no nsfwPosterProvisional marker and stops.)
  if (el.tagName === "VIDEO" && el.dataset.nsfwOccluded &&
      el.dataset.nsfwPosterProvisional === "1" && el.isConnected && enabled) {
    startPausePass(el);
  }
}

function sampleEligible(el) {
  if (!el.isConnected || !enabled || !contextValid()) return false;
  if (el.dataset.nsfwOccluded && el.dataset.nsfwPosterProvisional !== "1") return false; // confirmed block — done
  if (el.dataset.nsfwUnclassifiable) return false;  // tainted / undecodable — leave visible
  if (el.dataset.nsfwSampleReq) return false;       // a sample is in flight
  if (el.dataset.nsfwBlobWatch) return false;       // one-shot blob capture - never cadence-sample
  return true;
}

// Capture + send one video frame. Returns true if a sample was dispatched.
// pausedPass: this frame belongs to a paused-video verification pass — its
// verdict goes to the PAUSE window (2-of-3) instead of the playing window,
// and the pass is advanced when the result comes back.
function sampleVideoFrame(el, oneShot, dataUrlArg, pausedPass) {
  let dataUrl = dataUrlArg;
  if (dataUrl === undefined) {
    try {
      dataUrl = drawFrame(el); // throws SecurityError on a cross-origin tainted canvas
    } catch (e) {
      if (isSecurityError(e)) markUnclassifiable(el, "cross-origin tainted <video>");
      else console.warn("[pornblock] frame capture failed:", e?.message || e); // retry on a later tick
      return false;
    }
  }
  if (!dataUrl || !sampleEligible(el)) return false; // degenerate frame - skip
  const reqId = "f" + ++reqCounter;
  el.dataset.nsfwSampleReq = reqId;
  if (oneShot) el.dataset.nsfwPausedFrame = "1";
  sendSample({
    type: "CLASSIFY_FRAME",
    reqId,
    videoId: el.id || reqId,
    kind: "video",
    dataUrl,
    ts: Math.round(performance.now()),
  }, el, reqId, null, { oneShot, pausedPass });
  // The job may have been dropped synchronously (context dead / send throw):
  // release the pass so it doesn't wait on a sample that will never answer.
  if (pausedPass && pausedPass.pending > 0 && el.dataset.nsfwSampleReq !== reqId) {
    pausedPass.pending--;
    pausedPass.settled++;
  }
  return true;
}

// ---- Paused-video multi-sampling (2-of-3) ----------------------------------
// A paused / never-played video used to block on ONE captured frame — often
// visually identical to the poster, so a single model misread blocked it.
// Now a verification pass captures up to PAUSE_SAMPLE_COUNT frames at small
// currentTime offsets and only blocks when PAUSE_REQUIRED of them are hits.
// Frames that can't be decoded (seek stalls, short clips) are skipped rather
// than counted either way; the pass finalizes after a bounded settle time.

const pausePasses = new WeakMap(); // el -> { sent, pending, settled, timer }

function startPausePass(el) {
  if (pausePasses.has(el)) return; // a pass is already running
  if (el.dataset.nsfwUnclassifiable || el.dataset.nsfwOccluded) return;
  if (!el.isConnected || !contextValid()) return;
  const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
  const base = el.currentTime || 0;
  const offsets = [0];
  for (let i = 1; i < PAUSE_SAMPLE_COUNT; i++) {
    const t = base + i * PAUSE_SAMPLE_STEP;
    if (duration && t >= duration) break; // clip too short for more offsets
    offsets.push(t);
  }
  const pass = { sent: 0, pending: 0, settled: 0, timer: 0, el };
  pausePasses.set(el, pass);
  // Mark the paused position as sampled up-front: offsets advance currentTime,
  // so a re-entrant startSampling() must not launch a second concurrent pass.
  // A non-confirming finalize clears it again (fresh pass on next seek/enter).
  el.dataset.nsfwPausedFrame = "1";
  sendNextPauseFrame(pass, offsets, 0);
}

function endPausePass(el) {
  const pass = pausePasses.get(el);
  if (!pass) return;
  if (pass.timer) clearTimeout(pass.timer);
  pausePasses.delete(el);
}

// Arm a bounded settle timer: if no further seeked/pause event follows, close
// the pass with whatever confirmations arrived (a hit-poor pass stays visible).
function armPauseSettle(pass) {
  if (pass.timer) clearTimeout(pass.timer);
  pass.timer = setTimeout(() => finalizePausePass(pass.el), PAUSE_SAMPLE_COUNT * FRAME_CADENCE_MS);
}

function finalizePausePass(el) {
  const w = pauseWindows.get(el) || [];
  pauseWindows.set(el, []); // a later seek starts a fresh pass/window
  endPausePass(el);
  if (w.reduce((a, b) => a + b, 0) >= PAUSE_REQUIRED) {
    if (enabled && el.isConnected && !el.dataset.nsfwOccluded) {
      blockMedia(el, "NSFW");
      addVerdict(el.currentSrc || el.src);
    }
  } else if (el.dataset.nsfwPosterProvisional !== "1") {
    // Not confirmed: leave visible; re-arm so play/seek can start a new pass.
    delete el.dataset.nsfwPausedFrame;
  }
}

function sendNextPauseFrame(pass, offsets, idx) {
  const el = pass.el;
  if (pass.settled || !el.isConnected || el.dataset.nsfwOccluded ||
      el.dataset.nsfwUnclassifiable || !enabled) {
    endPausePass(el);
    return;
  }
  if (idx >= offsets.length) {
    if (pass.pending === 0) finalizePausePass(el); // all sent frames answered
    else armPauseSettle(pass);                      // wait for in-flight results
    return;
  }
  if (el.dataset.nsfwSampleReq) { armPauseSettle(pass); return; } // another sample in flight

  const t = offsets[idx];
  const advance = () => sendNextPauseFrame(pass, offsets, idx + 1);
  if (t === (el.currentTime || 0)) {
    pass.sent++; pass.pending++;
    const ok = sampleVideoFrame(el, true, undefined, pass);
    pass.pending--;
    if (!ok) {
      pass.sent--;
      if (el.dataset.nsfwUnclassifiable) { endPausePass(el); return; }
      // transient capture failure: count as a settled non-hit
      pass.settled++;
      const w = pauseWindows.get(el) || []; w.push(0);
      pauseWindows.set(el, w.slice(-PAUSE_WINDOW));
    }
    advance();
    return;
  }
  // Seek to the next offset; draw + send from the seeked handler.
  let seekTimer = setTimeout(() => {
    el.removeEventListener("seeked", onSeeked);
    pass.settled++; // undecodable offset: skip, don't count either way
    advance();
  }, 4000);
  const onSeeked = () => {
    clearTimeout(seekTimer);
    el.removeEventListener("seeked", onSeeked);
    if (pass.settled || el.dataset.nsfwOccluded || el.dataset.nsfwUnclassifiable) return;
    let dataUrl;
    try {
      dataUrl = drawFrame(el);
    } catch (e) {
      if (isSecurityError(e)) markUnclassifiable(el, "cross-origin tainted <video>");
      pass.settled++;
      advance();
      return;
    }
    if (!dataUrl) { pass.settled++; advance(); return; } // degenerate frame: skip
    pass.sent++; pass.pending++;
    sampleVideoFrame(el, true, dataUrl, pass);
    advance();
  };
  el.addEventListener("seeked", onSeeked);
  try { el.currentTime = t; } catch {
    clearTimeout(seekTimer);
    el.removeEventListener("seeked", onSeeked);
    pass.settled++;
    advance();
  }
}

// Called by sendSample when a paused-pass frame's verdict arrives.
function pausePassResult(pass, isHit) {
  pass.pending--;
  pass.settled++;
  const el = pass.el;
  const w = pauseWindows.get(el) || [];
  w.push(isHit ? 1 : 0);
  pauseWindows.set(el, w.slice(-PAUSE_WINDOW));
  const hits = w.reduce((a, b) => a + b, 0);
  if (hits >= PAUSE_REQUIRED) {
    finalizePausePass(el); // blocks via the shared confirmation path
    return;
  }
  // Early release for a provisional poster block: enough safe real samples
  // have now disproved the poster verdict.
  if (el.dataset.nsfwPosterProvisional === "1" &&
      w.filter(Boolean).length === 0 && w.length >= POSTER_VERIFY_SAMPLES) {
    revealProvisional(el);
  }
}

function startSampling(el) {
  if (!sampleEligible(el)) return;
  if (el.dataset.nsfwSampleTimer) return;
  const r = el.getBoundingClientRect();
  if (Math.max(r.width, r.height) < MIN_W) return;

  // Paused multi-sample pass, gated by viewport proximity. Otherwise fall
  // through and arm the interval so the first real frame is sampled once it
  // plays. Skipped when: a poster check is pending, or this paused position
  // was already sampled (a provisional poster block still gets verified here).
  const near = r.top < innerHeight + PROXIMITY && r.bottom > -PROXIMITY &&
               r.left < innerWidth + PROXIMITY && r.right > -PROXIMITY;
  const wantsPass =
    el.tagName === "VIDEO" && el.paused && el.readyState >= 2 && near &&
    !el.dataset.nsfwPosterReq &&
    (!el.dataset.nsfwOccluded || el.dataset.nsfwPosterProvisional === "1") &&
    (!el.dataset.nsfwPausedFrame || el.dataset.nsfwPosterProvisional === "1");
  if (wantsPass) {
    startPausePass(el);
    if (el.dataset.nsfwUnclassifiable ||
        (el.dataset.nsfwOccluded && el.dataset.nsfwPosterProvisional !== "1")) return;
    // If a pass couldn't run (defensive), fall through and arm the interval.
    if (pausePasses.has(el) || el.dataset.nsfwPausedFrame) return;
  }

  el.dataset.nsfwSampleTimer = String(setInterval(() => {
    if (!el.isConnected || (el.dataset.nsfwOccluded && el.dataset.nsfwPosterProvisional !== "1")) {
      stopSampling(el); return;
    }
    if (!sampleEligible(el)) return; // unclassifiable / in flight — tick skipped
    if (el.tagName === "VIDEO" && (el.paused || el.readyState < 2)) return; // paused: tick skipped
    sampleVideoFrame(el, false);
  }, FRAME_CADENCE_MS));
}

// Sliding-window persistence: push this sample's verdict for el and report
// whether it should block now.
function mediaConfirmed(el, isHit, windowSize = PERSIST_WINDOW, required = PERSIST_REQUIRED) {
  let w = mediaWindows.get(el) || [];
  w.push(isHit ? 1 : 0);
  if (w.length > windowSize) w = w.slice(-windowSize);
  mediaWindows.set(el, w);
  return w.reduce((a, b) => a + b, 0) >= required;
}

// True when the frame is degenerate (near-black or low-contrast: buffering,
// fades, flat fills) and must not reach the model. getImageData throws
// SecurityError on a tainted canvas — propagates to the caller's catch.
// NOTE: the probe canvas is deliberately created per call. Drawing a
// cross-origin source taints a canvas permanently, so a shared probe would
// poison every later (same-origin) frame.
function isDegenerateFrame(ctx) {
  const p = document.createElement("canvas");
  p.width = DEGEN_PROBE; p.height = DEGEN_PROBE;
  const pc = p.getContext("2d", { willReadFrequently: true });
  pc.drawImage(ctx.canvas, 0, 0, DEGEN_PROBE, DEGEN_PROBE); // taints the probe too
  const d = pc.getImageData(0, 0, DEGEN_PROBE, DEGEN_PROBE).data;
  let sum = 0, sumsq = 0;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    sum += lum; sumsq += lum * lum;
  }
  const n = d.length / 4;
  const mean = sum / n;
  const variance = sumsq / n - mean * mean;
  return mean < DEGEN_MAX_MEAN || variance < DEGEN_MIN_VAR;
}

// Shared capture: draw `source` onto a canvas downscaled so the longest side
// is <= maxSide (never upscales), optionally reject degenerate frames, and
// return a JPEG data URL. Returns null for a degenerate frame. Throws
// SecurityError on a tainted canvas.
function captureJpeg(source, w, h, maxSide, quality, skipDegenerateCheck = false) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");
  ctx.drawImage(source, 0, 0, cw, ch);
  if (!skipDegenerateCheck && isDegenerateFrame(ctx)) return null;
  return c.toDataURL("image/jpeg", quality);
}

function drawFrame(video) {
  const w = video.videoWidth || video.clientWidth || MIN_W;
  const h = video.videoHeight || video.clientHeight || MIN_H;
  return captureJpeg(video, w, h, SAMPLER_MAX_SIDE, 0.8); // null = blank / buffering / fade
}

// ---- Canvas sampling -----------------------------------------------------
// Media rendered into <canvas> (charts, canvas-rendered photos, WebGL) is
// never seen by the URL/img scans; the element already HOLDS its pixels, so
// they can be read in-page. A 2D canvas is untainted unless the page drew
// cross-origin content without CORS (then reads throw SecurityError ->
// unclassifiable, leave visible, never retry). A WebGL canvas without
// preserveDrawingBuffer may read back a CLEARED buffer from outside the
// page's frame: a blank frame is skipped as degenerate - best-effort, no
// false blocks, may miss. Like video-without-poster: no pending pre-blur;
// detection without blur, same cadence + static-dedup.

function watchCanvas(el) {
  if (el.dataset.nsfwCanvasWatch) return;
  // Size gate: small on both axes = decorative canvas - no blur, no watch.
  const r = el.getBoundingClientRect();
  if (r.width < MIN_W && r.height < MIN_H) return;
  el.dataset.nsfwCanvasWatch = "1";
  mediaWatchers.add(el); // revealAll/rearmMedia manage it, like other media
  mediaIo.observe(el);    // visibility ranking, same as other media
  startCanvasSampling(el);
}

function startCanvasSampling(el) {
  if (!sampleEligible(el)) return;
  if (el.dataset.nsfwSampleTimer) return;
  el.dataset.nsfwSampleTimer = String(setInterval(() => {
    if (!el.isConnected || el.dataset.nsfwOccluded) { stopSampling(el); return; }
    if (!sampleEligible(el)) return; // unclassifiable / in flight - tick skipped
    if (!el.width || !el.height) return; // zero-size canvas: nothing to read yet

    let dataUrl;
    try {
      // Downscaled like video frames; blank/flat canvases are skipped here too.
      dataUrl = captureJpeg(el, el.width, el.height, SAMPLER_MAX_SIDE, 0.85);
    } catch (e) {
      if (isSecurityError(e)) markUnclassifiable(el, "tainted <canvas>");
      else console.warn("[pornblock] canvas capture failed:", e?.message || e);
      return;
    }
    if (!dataUrl) return; // degenerate frame - skip this tick

    // Static-dedup: an unchanged canvas must not spam inference every tick,
    // unless a persistence recheck explicitly asked for another look.
    const hash = hashString(dataUrl);
    const forced = canvasForce.delete(el);
    if (!forced && canvasLastHash.get(el) === hash) return;
    canvasLastHash.set(el, hash);

    const reqId = "f" + ++reqCounter;
    el.dataset.nsfwSampleReq = reqId;
    sendSample({
      type: "CLASSIFY_FRAME",
      reqId,
      videoId: el.id || reqId,
      kind: "canvas",
      dataUrl,
      ts: Math.round(performance.now()),
    }, el, reqId);
  }, FRAME_CADENCE_MS));
}

// opts.oneShot: paused-video capture (part of a 2-of-3 multi-sample pass).
// opts.pausedPass: the verification-pass handle; the verdict is routed to it.
// onDone is kept for backward compatibility with other modules.
function sendSample(msg, el, reqId, onDone, opts = {}) {
  // Most-visible first: rank = intersection ratio x on-screen area.
  let ratio = 1; // not observed yet — assume visible; mediaIo corrects it next entry
  try { ratio = mediaRatios.get(el)?.ratio || ratio; } catch {}
  const r = el.getBoundingClientRect();
  const rank = ratio * (r.width * r.height);

  const applyVerdict = (verdict) => {
    const isVideo = el.tagName === "VIDEO";
    const isCanvas = el.tagName === "CANVAS";
    // Paused-pass frames are confirmed by the pass's own 2-of-3 window.
    if (opts.pausedPass) {
      opts.pausedPass.settled++; // count this result as settled regardless of verdict
      pausePassResult(opts.pausedPass, !!verdict);
      return;
    }
    // Persistence guards a *playing* video against one spiked frame. It is
    // opt-in for canvas; a non-provisional paused capture goes through its
    // own multi-sample pass above.
    const persistent = isVideo || (isCanvas && CANVAS_REQUIRE_PERSIST);

    if (!verdict) {
      // Provisional poster block: safe real frames can disprove the poster
      // verdict and auto-reveal the video (own window, not the playing one).
      if (isVideo && el.dataset.nsfwPosterProvisional === "1") {
        if (mediaConfirmed(el, false, PAUSE_WINDOW, PAUSE_REQUIRED)) revealProvisional(el);
        return;
      }
      if (persistent) mediaConfirmed(el, false); // dilute the window; media stays visible
      return;
    }
    if (!enabled) { stopSampling(el); return; } // extension disabled: stop re-classifying
    // A provisional poster block is already occluded — a real hit makes it
    // permanent: keep sampling so playback keeps getting verified, but don't
    // re-block or double-count the tripwire verdict.
    if (isVideo && el.dataset.nsfwPosterProvisional === "1") {
      delete el.dataset.nsfwPosterProvisional;
      addVerdict(el.currentSrc || el.src);
      return;
    }
    if (persistent && !mediaConfirmed(el, true)) {
      if (isCanvas) canvasForce.add(el); // static canvas: force a re-look next tick
      return; // not confirmed yet: keep sampling
    }
    if (isVideo) {
      endPausePass(el);
      blockMedia(el, verdict);
      addVerdict(el.currentSrc || el.src);
    } else {
      occlude(el, verdict); // canvas / blob image
    }
    stopSampling(el);
  };

  const job = {
    reqId, el, rank,
    complete() {
      if (activeSamples.delete(reqId)) pumpSamples();
      if (el.dataset.nsfwSampleReq === reqId) delete el.dataset.nsfwSampleReq;
      onDone?.();
    },
    send() {
      if (el.dataset.nsfwSampleReq !== reqId) { job.complete(); return; } // superseded / stopped

      const onResult = (res) => {
        try {
          // Stopped or superseded while in flight (revealAll, pause, removal):
          // drop the verdict rather than act on a stale request.
          if (el.dataset.nsfwSampleReq !== reqId) return;
          if (res?.ok) {
            const verdict = verdictFromProbs(res.probs);
            if (SAMPLER_DEBUG) {
              const [nsfl, nsfw, sfw] = res.probs; // order: [NSFL, NSFW, SFW]
              dbg(verdict || "SFW", res.ms + "ms",
                { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: sfw.toFixed(3) },
                el.tagName, msg.kind);
            }
            applyVerdict(verdict);
          } else if (res?.unclassifiable) {
            markUnclassifiable(el, "undecodable frame"); // undecodable offscreen: never retry
          } else {
            console.warn("[pornblock] frame classify failed:", res?.error || "no response");
            // transient failure — keep the element tracked; the 3s interval retries
          }
        } finally {
          job.complete(); // always release the slot, even if a handler threw
        }
      };

      const onError = (e) => {
        if (String(e?.message || e).includes("Extension context invalidated")) {
          contextValid();
        } else {
          console.warn("[pornblock] frame classify failed:", e?.message || e);
          // transient failure — keep the element tracked; the 3s interval retries
        }
        job.complete();
      };

      try {
        chrome.runtime.sendMessage(msg).then(onResult, onError);
      } catch (e) {
        // sendMessage throws synchronously when the context is invalidated
        contextValid();
        job.complete();
      }
    },
  };

  if (activeSamples.size < MAX_ACTIVE_SAMPLES) {
    activeSamples.add(reqId);
    job.send();
  } else {
    sampleQueue.push(job);
    sampleQueue.sort((a, b) => b.rank - a.rank); // most-visible first
  }
}

function pumpSamples() {
  while (activeSamples.size < MAX_ACTIVE_SAMPLES && sampleQueue.length > 0) {
    const job = sampleQueue.shift();
    if (!job.el.isConnected || job.el.dataset.nsfwOccluded || job.el.dataset.nsfwUnclassifiable) {
      // Dropped without sending: don't leave the element marked in-flight.
      if (job.el.dataset.nsfwSampleReq === job.reqId) delete job.el.dataset.nsfwSampleReq;
      continue;
    }
    activeSamples.add(job.reqId);
    job.send();
  }
}

// A <video>'s poster is often an NSFW preview shown while the video hasn't
// played — and cross-origin <video> sources taint the canvas, so frame
// sampling can't classify them at all. The poster is a plain image URL:
// classify it through the offscreen fetch path (no canvas, cross-origin OK).
// NSFW poster => PROVISIONAL block (blur only, source intact) without waiting
// for playback: model misreads of stylized thumbnails are common, so real
// frames re-verify the verdict during playback/seeking and auto-reveal the
// video when they're safe. Posters are often set AFTER the element is inserted
// (lazy players), so if there isn't one yet we wait for it rather than giving up.
function watchPoster(video) {
  const url = video.poster;
  if (isClassifiableUrl(url)) {
    classifyPoster(video, url);
    return;
  }
  if (video.dataset.nsfwPosterWait) return; // already waiting for a poster
  video.dataset.nsfwPosterWait = "1";
  const posterMo = new MutationObserver(() => {
    if (video.dataset.nsfwPosterWait !== "1" || !video.isConnected) {
      posterMo.disconnect(); // removed from the page / no longer waiting: don't leak the observer
      return;
    }
    const u = video.poster;
    if (isClassifiableUrl(u)) {
      delete video.dataset.nsfwPosterWait;
      posterMo.disconnect();
      classifyPoster(video, u);
    }
  });
  posterMo.observe(video, { attributeFilter: ["poster", "src"] });
}

// Classify a concrete poster URL (offscreen fetch path). A NSFW/NSFL verdict
// applies a provisional blur (provisionalBlock) — NOT the full source-killing
// block — so playback/seeking frames can still re-verify and auto-reveal.
function classifyPoster(video, url) {
  if (video.dataset.nsfwPosterReq) return;
  const reqId = "p" + ++reqCounter;
  video.dataset.nsfwPosterReq = reqId;
  try {
    chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
      .then((res) => {
        delete video.dataset.nsfwPosterReq;
        if (!res || !res.ok) {
          if (res?.unclassifiable) dbg("poster unclassifiable, leaving visible");
          return;
        }
        const verdict = verdictFromProbs(res.probs);
        dbg(verdict || "SFW", res.ms + "ms", "poster");
        if (verdict && enabled) provisionalBlock(video, verdict);
        // SFW poster — video stays visible
      })
      .catch((e) => {
        console.warn("[pornblock] poster classify failed:", e?.message || e);
        delete video.dataset.nsfwPosterReq;
      });
  } catch (e) {
    contextValid();
    delete video.dataset.nsfwPosterReq;
  }
}

// Provisional poster block: blur + indicator only. The src stays attached and
// play() stays functional so real frames keep flowing to the sampler; each
// safe sample counts toward an auto-reveal, any hit makes the block permanent.
function provisionalBlock(video, verdict) {
  if (video.dataset.nsfwOccluded) return; // already blocked (confirmed or provisional)
  video.dataset.nsfwOccluded = verdict;
  video.dataset.nsfwPosterProvisional = "1";
  video.style.filter = "brightness(0)";
  video.style.transition = "filter 0.2s ease";
  video.style.pointerEvents = "none"; // not clickable while provisional
  attachIndicator(video, verdict);
  // Kick verification now (also runs for paused autoplay previews): the pass
  // captures frames at small offsets and confirms or disproves the poster.
  startSampling(video);
}

// Auto-reveal a provisional poster block that real frames have disproved.
function revealProvisional(el) {
  delete el.dataset.nsfwPosterProvisional;
  delete el.dataset.nsfwOccluded;
  delete el.dataset.nsfwPausedFrame;
  pauseWindows.set(el, []);
  mediaWindows.set(el, []);
  el.style.filter = "";
  el.style.pointerEvents = "";
  document.querySelectorAll(".nsfw-indicator").forEach((n) => {
    if (n.previousSibling === el) n.remove();
  });
  // Re-arm: playing resumes the cadence; paused gets a fresh verification pass
  // on the next seek / visibility tick instead of being frozen out by the
  // stale nsfwPausedFrame marker.
  startSampling(el);
}

// watchMedia now only handles <video> elements. Animated <img> detection
// and multi-frame sampling has moved to the offscreen document (offscreen.js),
// which performs magic-byte detection on the fetched bytes and classifies
// up to 3 frames (t=0/1/3s) for animated formats before returning a verdict.
// <video> elements are sampled in-page via canvas capture (drawFrame).
function watchMedia(el) {
  if (el.dataset.nsfwWatchMedia) return;
  el.dataset.nsfwWatchMedia = "1";
  mediaWatchers.add(el);
  el.addEventListener("play", () => startSampling(el));
  el.addEventListener("pause", () => stopSampling(el));
  el.addEventListener("ended", () => stopSampling(el));
  // A seek while paused shows a new frame: start a fresh multi-sample pass.
  el.addEventListener("seeked", () => {
    if (el.paused) {
      endPausePass(el); // stale pass from the previous position: drop it
      delete el.dataset.nsfwPausedFrame;
      pauseWindows.set(el, []); // new position = new evidence
      startSampling(el);
    }
  });
  mediaIo.observe(el);

  // Structural block: same container as a confirmed NSFW video -> block any
  // replacement <video> (seek / player re-create) immediately, no re-sampling.
  // Container blocks expire after 30s to avoid poisoning YouTube containers
  // that hold multiple videos.
  const container = el.closest?.("[data-pb-container-blocked]");
  if (container) {
    const blockedAt = Number(container.dataset.pbContainerBlockedAt);
    const age = Date.now() - blockedAt;
    if (age > 30000) {
      // Container block expired: remove the stale flag and fall through to normal sampling.
      delete container.dataset.pbContainerBlocked;
      delete container.dataset.pbContainerBlockedAt;
    } else {
      blockMedia(el, "NSFW");
      mediaWatchers.delete(el);
      return; // blocked outright: no poster fetch needed
    }
  }

  if (el.tagName === "VIDEO") watchPoster(el); // NSFW posters block even unplayed
  startSampling(el); // already playing + visible: start on the 3s cadence now
}

// One-shot in-page capture for <img src="blob:...">. Offscreen can't fetch
// page-scoped blob: URLs, so the image itself is the decoder: wait for
// decode(), draw to a canvas, ship the JPEG as CLASSIFY_FRAME. The in-page
// canvas is untainted for same-origin content; cross-origin content baked
// into a blob taints it -> SecurityError -> unclassifiable, leave visible.
// No timers, no re-sampling: a blob animated-GIF is captured as ONE frame
// (acceptable) - that's why there is no nsfwSampleTimer.
// mediaWatchers keeps revealAll()/rearmMedia() consistent with other media;
// stopSampling on a no-timer element is a safe no-op here.
async function watchBlobImg(img) {
  if (img.dataset.nsfwBlobWatch) return;
  img.dataset.nsfwBlobWatch = "1";
  mediaWatchers.add(img);

  try { await img.decode?.(); } catch {}
  const w = img.naturalWidth, h = img.naturalHeight;
  // Removed while decoding, or undecodable / decorative-size: nothing to classify.
  if (!img.isConnected || Math.max(w, h) < MIN_W) {
    mediaWatchers.delete(img);
    return;
  }

  let dataUrl;
  try {
    // No degenerate check here (matches previous behavior for still images).
    dataUrl = captureJpeg(img, w, h, SAMPLER_BLOB_MAX_SIDE, 0.8, true);
  } catch (e) {
    // ANY capture failure means "no pixels" - a tainted canvas (SecurityError)
    // or a broken canvas API (getContext null, drawImage TypeError, ...).
    // Either way: unclassifiable, leave visible. Never block on it and never
    // reject - watchBlobImg runs fire-and-forget from routeImg.
    if (!isSecurityError(e)) console.warn("[pornblock] blob image capture failed, leaving visible:", e?.message || e);
    markUnclassifiable(img, "blob image");
    return;
  }

  const reqId = "b" + ++reqCounter;
  // In-flight marker (frame-sampler convention): sendSample() drops the
  // message unless el.dataset.nsfwSampleReq === reqId; stopSampling()
  // (revealAll / verdict branch) clears it and releases the activeSamples slot.
  img.dataset.nsfwSampleReq = reqId;
  sendSample({
    type: "CLASSIFY_FRAME",
    reqId,
    videoId: img.id || reqId,
    kind: "blobimg",
    dataUrl,
  }, img, reqId);
  // Verdict handling lives in sendSample(): verdict -> occlude(img, verdict)
  // (IMG branch), SFW -> visible, unclassifiable/failed -> stopSampling.
}