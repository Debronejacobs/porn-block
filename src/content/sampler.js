// PornBlock content script — sampler. Loads 4th of 6. Depends on core.js, occlusion.js, discovery.js.
// Provides: stopSampling, sampleEligible, startSampling, drawFrame, gifFrame, watchCanvas, startCanvasSampling,
// sendSample, pumpSamples, watchPoster, classifyPoster, watchMedia, watchBlobImg.
// Fixed 3s cadence, at most 2 concurrent samples, most-visible first; unclassifiable ⇒ leave visible.
// a video only blocks after 2-of-last-3 samples; degenerate frames are skipped.

function stopSampling(el) {
  if (el.dataset.nsfwSampleTimer) {
    clearInterval(Number(el.dataset.nsfwSampleTimer));
    delete el.dataset.nsfwSampleTimer;
  }
  if (el.dataset.nsfwSampleReq && activeSamples.delete(el.dataset.nsfwSampleReq)) {
    delete el.dataset.nsfwSampleReq;
    pumpSamples();
  }
  const qi = sampleQueue.findIndex((q) => q.el === el);
  if (qi !== -1) sampleQueue.splice(qi, 1);
}

function sampleEligible(el) {
  if (!el.isConnected || !enabled || !contextValid()) return false;
  if (el.dataset.nsfwOccluded) return false;         // already darkened — done
  if (el.dataset.nsfwUnclassifiable) return false;  // tainted / undecodable — leave visible
  if (el.dataset.nsfwSampleReq) return false;       // a sample is in flight
  if (el.dataset.nsfwBlobWatch) return false;       // one-shot blob capture - never cadence-sample
  return true;
}

function startSampling(el) {
  if (!sampleEligible(el)) return;
  if (el.dataset.nsfwSampleTimer) return;
  const r = el.getBoundingClientRect();
  if (Math.max(r.width, r.height) < MIN_W) return;
  // Gate the paused one-shot with viewport proximity: only run when near.
  // If not near: skip one-shot, let the interval tick handle it when near.
  const near = r.top < innerHeight + PROXIMITY && r.bottom > -PROXIMITY &&
               r.left < innerWidth + PROXIMITY && r.right > -PROXIMITY;
  if (el.tagName === "VIDEO" && el.paused && el.readyState >= 2) {
    if (!near) { /* fall through: arm the interval so the first real frame is sampled when it plays */ }
    else if (el.dataset.nsfwPosterReq) { /* fall through: poster check pending, retry later */ }
    else if (el.dataset.nsfwPausedFrame) { /* fall through: already sampled, interval will re-check */ }
    else if (el.poster && isClassifiableUrl(el.poster)) { /* fall through: poster owns the unplayed signal, leave visible */ }
    else {
      try {
        const dataUrl = drawFrame(el);
        if (!dataUrl) { /* fall through: degenerate frame, interval re-checks once it plays */ }
        else {
          const reqId = "f" + ++reqCounter;
          el.dataset.nsfwSampleReq = reqId;
          el.dataset.nsfwPausedFrame = "1";
          sendSample({
            type: "CLASSIFY_FRAME",
            reqId,
            videoId: el.id || reqId,
            kind: "video",
            dataUrl,
            ts: Math.round(performance.now()),
          }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
          return;
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === "SecurityError") {
          el.dataset.nsfwUnclassifiable = "1"; // cross-origin tainted
          console.warn("[pb-debug] SECURITY-ERROR on frame capture: video marked unclassifiable, sampling STOPPED (cross-origin / tainted source)");
          revealMedia(el);
          stopSampling(el);
          return;
        } else {
          console.warn("[pornblock] frame capture failed:", e?.message || e);
          revealMedia(el);
          // fall through: retry on a later tick
        }
      }
    }
  }
  console.log("[pb-debug] sampling ARMED for", el.tagName, el.id || el.className || "(no id)", "src=", (el.currentSrc || el.src || "(none)").slice(0, 80));
  el.dataset.nsfwSampleTimer = String(setInterval(() => {
    if (!el.isConnected) { console.log("[pb-debug] tick skip: element detached"); stopSampling(el); return; } // removed from the page
    if (el.dataset.nsfwOccluded) { console.log("[pb-debug] tick stop: already occluded"); stopSampling(el); return; }
    if (!sampleEligible(el)) { console.log("[pb-debug] tick skip: ineligible", { unclassifiable: el.dataset.nsfwUnclassifiable, inFlight: el.dataset.nsfwSampleReq, blobWatch: el.dataset.nsfwBlobWatch }); return; }
    if (el.tagName === "VIDEO" && (el.paused || el.readyState < 2)) { console.log("[pb-debug] tick skip: paused=" + el.paused + " readyState=" + el.readyState + " (no decodable frame yet)"); return; }
    const kind = el.tagName === "VIDEO" ? "video" : "gif";
    const ts = kind === "gif"
      ? GIF_TIMESTAMPS_MS[(Number(el.dataset.nsfwGifTick) || 0) % GIF_TIMESTAMPS_MS.length]
      : Math.round(performance.now());
    const finish = (dataUrl) => {
      if (!dataUrl) { console.log("[pb-debug] sample skipped: degenerate/empty frame"); return; }
      if (!sampleEligible(el)) return;
      const reqId = "f" + ++reqCounter;
      el.dataset.nsfwSampleReq = reqId;
      sendSample({
        type: "CLASSIFY_FRAME",
        reqId,
        videoId: el.id || reqId,
        kind,
        dataUrl,
        ts,
      }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
    };
    if (kind === "video") {
      try {
        finish(drawFrame(el)); // throws SecurityError on a cross-origin tainted canvas
      } catch (e) {
        if (e instanceof DOMException && e.name === "SecurityError") {
          el.dataset.nsfwUnclassifiable = "1"; // leave visible, never retry this source
          console.warn("[pb-debug] SECURITY-ERROR on frame capture: video marked unclassifiable, sampling STOPPED (cross-origin / tainted source)");
          revealMedia(el);
          stopSampling(el);
        } else {
          console.warn("[pornblock] frame capture failed:", e?.message || e);
          revealMedia(el);
        }
      }
    } else {
      // Animated media: sample frames at t=0/1/3s via ImageDecoder; the pending
      // blur keeps the element covered until a verdict lands.
      gifFrame(el, ts).then(({ dataUrl, frames }) => {
        finish(dataUrl);
        if (frames === 1 && el.dataset.nsfwSampleTimer) {
          // Static (single-frame webp/apng/gif): one sample is enough - stop
          // re-sampling the same frame. The in-flight sample still resolves.
          clearInterval(Number(el.dataset.nsfwSampleTimer));
          delete el.dataset.nsfwSampleTimer;
        }
      }, (e) => {
        if (e && e.pbFetchBlocked) {
          // Cross-origin: the in-page fetch is origin-bound (CORS). Fall back to
          // the offscreen URL path (host permissions, no CORS), which decodes +
          // classifies frame 1. consider() owns the verdict + the pending class.
          stopSampling(el);
          consider(el);
        } else {
          // Tainted canvas (SecurityError) or undecodable source:
          // unclassifiable => leave visible (reveal), stop.
          el.dataset.nsfwUnclassifiable = "1";
          console.debug("[pornblock] unclassifiable media, leaving visible:", e?.message || e);
          revealMedia(el);
          stopSampling(el);
        }
      });
      el.dataset.nsfwGifTick = String((Number(el.dataset.nsfwGifTick) || 0) + 1);
    }
  }, FRAME_CADENCE_MS));
}
// Sliding-window persistence: push this sample's verdict for el and report
// whether the video should block now.
function mediaConfirmed(el, isHit) {
  let w = mediaWindows.get(el) || [];
  w.push(isHit ? 1 : 0);
  if (w.length > PERSIST_WINDOW) w = w.slice(-PERSIST_WINDOW);
  mediaWindows.set(el, w);
  return w.reduce((a, b) => a + b, 0) >= PERSIST_REQUIRED;
}

// True when the frame is degenerate (near-black or low-contrast: buffering,
// fades, flat fills) and must not reach the model. getImageData throws
// SecurityError on a tainted canvas — propagates to the caller's existing
// catch, same as toDataURL did before.
function isDegenerateFrame(ctx) {
  const p = document.createElement("canvas");
  p.width = DEGEN_PROBE; p.height = DEGEN_PROBE;
  const pc = p.getContext("2d");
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
  const degen = mean < DEGEN_MAX_MEAN || variance < DEGEN_MIN_VAR;
  if (degen) console.log("[pb-debug] frame deemed degenerate: mean=" + mean.toFixed(1) + " var=" + variance.toFixed(1));
  return degen;
}

function drawFrame(video) {
  const c = document.createElement("canvas");
  c.width = video.videoWidth || video.clientWidth || MIN_W;
  c.height = video.videoHeight || video.clientHeight || MIN_H;
  const ctx = c.getContext("2d");
  ctx.drawImage(video, 0, 0, c.width, c.height);
  if (isDegenerateFrame(ctx)) return null; // blank / buffering / fade — skip
  return c.toDataURL("image/jpeg", 0.8); // throws SecurityError on a tainted canvas
}

async function gifFrame(img, tMs) {
  const url = img.currentSrc || img.src;
  if (!url || url.startsWith("data:")) throw new Error("no media source to decode");
  let buf;
  try {
    buf = await (await fetch(url)).arrayBuffer();
  } catch (e) {
    // CORS / network: an in-page fetch is origin-bound. The <img> itself still
    // loads cross-origin, so this is a sampler limit, not a bad source - tag it
    // so the caller falls back to the offscreen URL path.
    const err = new Error("media fetch blocked (CORS/network): " + (e?.message || e));
    err.pbFetchBlocked = true;
    throw err;
  }
  const decoder = new ImageDecoder({ data: buf });
  try {
    const track = decoder.tracks()[0];
    if (!track || !track.canDecodeFrame(0)) throw new Error("undecodable media source");
    const frames = track.length;
    let d = null;
    for (let i = 0; i < frames; i++) {
      d = await track.decode(i);
      if (d.timestamp >= tMs) break;
    }
    if (!d) d = await track.decode(0);
    const c = document.createElement("canvas");
    c.width = d.image.width;
    c.height = d.image.height;
    c.getContext("2d").drawImage(d.image, 0, 0);
    return { dataUrl: c.toDataURL("image/jpeg", 0.8), frames };
  } finally {
    decoder.close();
  }
}

// ---- Canvas sampling -----------------------------------------------------
// Media rendered into <canvas> (charts, canvas-rendered photos, WebGL) is
// never seen by the URL/img scans; the element already HOLDS its pixels, so
// toDataURL("image/jpeg") reads them in-page. A 2D canvas is untainted
// unless the page drew cross-origin content without CORS (then toDataURL
// throws SecurityError -> unclassifiable, leave visible, never retry). A
// WebGL canvas without preserveDrawingBuffer may read back a CLEARED buffer
// from outside the page's frame: a blank frame classifies SFW - best-effort,
// no false blocks, may miss. Like video-without-poster: no pending
// pre-blur; detection without blur, same cadence + static-dedup.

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
    if (!el.isConnected) { stopSampling(el); return; } // removed from the page
    if (el.dataset.nsfwOccluded) { stopSampling(el); return; } // already darkened - done
    if (!sampleEligible(el)) return; // unclassifiable / in flight - tick skipped
    // Tainted 2D canvas -> SecurityError; a WebGL canvas without
    // preserveDrawingBuffer may hand back a CLEARED buffer (blank frame
    // classifies SFW - best-effort, no false block, may miss).
    let dataUrl;
    try {
      dataUrl = el.toDataURL("image/jpeg", 0.85);
    } catch (e) {
      if (e instanceof DOMException && e.name === "SecurityError") {
        el.dataset.nsfwUnclassifiable = "1"; // leave visible, never retry
        console.debug("[pornblock] unclassifiable: tainted <canvas>, leaving visible");
        revealMedia(el);
        stopSampling(el);
      } else {
        console.warn("[pornblock] canvas capture failed:", e?.message || e);
      }
      return;
    }
    // Static-dedup: an unchanged canvas must not spam inference every tick.
    if (el.dataset.nsfwCanvasLast === dataUrl) return;
    el.dataset.nsfwCanvasLast = dataUrl;
    const reqId = "f" + ++reqCounter;
    el.dataset.nsfwSampleReq = reqId;
    sendSample({
      type: "CLASSIFY_FRAME",
      reqId,
      videoId: el.id || reqId,
      kind: "canvas",
      dataUrl,
      ts: Math.round(performance.now()),
    }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
  }, FRAME_CADENCE_MS));
}

function sendSample(msg, el, reqId, onDone) {
  // Most-visible first: rank = intersection ratio x on-screen area.
  let ratio = 1; // not observed yet — assume visible; mediaIo corrects it next entry
  try { ratio = mediaRatios.get(el)?.ratio || ratio; } catch {}
  const r = el.getBoundingClientRect();
  const rank = ratio * (r.width * r.height);

  const job = {
    reqId, el, rank,
    complete() {
      if (activeSamples.delete(reqId)) pumpSamples();
      onDone?.();
    },
    send() {
      if (el.dataset.nsfwSampleReq !== reqId) { job.complete(); return; } // superseded / stopped
      try {
        chrome.runtime.sendMessage(msg).then((res) => {
          if (res?.ok) {
            const [nsfl, nsfw] = res.probs; // order: [NSFL, NSFW, SFW]
            const verdict = verdictFromProbs(res.probs);
            console.log("[pornblock]", verdict || "SFW", res.ms + "ms",
              { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: res.probs[2].toFixed(3) },
              "frame", el.tagName, msg.kind);
            if (verdict) {
              if (enabled && el.tagName === "VIDEO") {
                // Persistence: one spiked / degenerate frame must not stop a playing
                // video. Require PERSIST_REQUIRED of the last PERSIST_WINDOW samples.
                if (mediaConfirmed(el, true)) { blockMedia(el, verdict); stopSampling(el); }
                // not confirmed yet: keep sampling — the 3s tick confirms or dilutes
              } else if (enabled) {
                occlude(el, verdict); stopSampling(el); // img/gif/canvas: single sample
              } else {
                stopSampling(el); // extension disabled: stop re-classifying
              }
            } else {
              if (el.tagName === "VIDEO") mediaConfirmed(el, false); // dilute the window
              el.classList.remove("nsfw-pending"); // SFW — stay visible, keep sampling
            }
          } else if (res?.unclassifiable) {
            // Undecodable on the offscreen side: leave visible, never retry.
            el.dataset.nsfwUnclassifiable = "1";
            revealMedia(el);
            console.debug("[pornblock] unclassifiable frame, leaving visible");
            stopSampling(el);
          } else {
            console.warn("[pornblock] frame classify failed:", res?.error || "no response");
            revealMedia(el); // no evidence, no meter - keep the element visible
            // transient failure — keep the element tracked; the 3s interval retries
          }
          job.complete();
        }, (e) => {
          if (String(e?.message || e).includes("Extension context invalidated")) {
            contextValid();
          } else {
            console.warn("[pornblock] frame classify failed:", e?.message || e);
            revealMedia(el); // no verdict - don't leave it blurred
            // transient failure — keep the element tracked; the 3s interval retries
          }
          job.complete();
        });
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
    if (!job.el.isConnected || job.el.dataset.nsfwOccluded || job.el.dataset.nsfwUnclassifiable) continue;
    activeSamples.add(job.reqId);
    job.send();
  }
}

// A <video>'s poster is often an NSFW preview shown while the video hasn't
// played — and cross-origin <video> sources taint the canvas, so frame
// sampling can't classify them at all. The poster is a plain image URL:
// classify it through the offscreen fetch path (no canvas, cross-origin OK).
// NSFW poster => block the video immediately, without waiting for it to
// play. Posters are often set AFTER the element is inserted (lazy players),
// so if there isn't one yet we wait for it rather than giving up.
function watchPoster(video) {
  console.log("[pb-debug] video poster:", video.poster || "(none)");
  const url = video.poster;
  if (isClassifiableUrl(url)) {
    classifyPoster(video, url);
    return;
  }
  if (video.dataset.nsfwPosterWait) return; // already waiting for a poster
  video.dataset.nsfwPosterWait = "1";
  const posterMo = new MutationObserver(() => {
    if (video.dataset.nsfwPosterWait !== "1") return;
    const u = video.poster;
    if (isClassifiableUrl(u)) {
      delete video.dataset.nsfwPosterWait;
      posterMo.disconnect();
      classifyPoster(video, u);
    }
  });
  posterMo.observe(video, { attributeFilter: ["poster", "src"] });
}

// Classify a concrete poster URL (offscreen fetch path) and block the video
// on a NSFW/NSFL verdict.
function classifyPoster(video, url) {
  if (video.dataset.nsfwPosterReq) return;
  video.classList.add("nsfw-pending"); // fail-closed: blur until verdict
  const reqId = "p" + ++reqCounter;
  video.dataset.nsfwPosterReq = reqId;
  try {
    chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
      .then((res) => {
        delete video.dataset.nsfwPosterReq;
        if (!res || !res.ok) {
          if (res?.unclassifiable)
            console.debug("[pornblock] poster unclassifiable, leaving visible:", url);
          revealMedia(video);
          return;
        }
        const verdict = verdictFromProbs(res.probs);
        console.log("[pornblock]", verdict || "SFW", res.ms + "ms", "poster", url);
        if (verdict && enabled) blockMedia(video, verdict);
        else revealMedia(video); // SFW poster — reveal
      })
      .catch((e) => {
        console.warn("[pornblock] poster classify failed:", e?.message || e);
        delete video.dataset.nsfwPosterReq;
        revealMedia(video);
      });
  } catch (e) {
    contextValid();
    delete video.dataset.nsfwPosterReq;
    revealMedia(video);
  }
}

function watchMedia(el) {
  if (el.dataset.nsfwWatchMedia) return;
  el.dataset.nsfwWatchMedia = "1";
  mediaWatchers.add(el);
  if (el.tagName === "IMG") {
    // Animated media (gif/webp/apng) - everything else goes through the URL path.
    const url = el.currentSrc || el.src;
    if (!url || url.startsWith("data:") || !ANIMATED_RE.test(url)) {
      mediaWatchers.delete(el);
      return;
    }
    el.classList.add("nsfw-pending"); // blur while undetermined, like images
  }
  console.log("[pb-debug] watch media:", el.tagName, "src=", (el.currentSrc || el.src || "(none)").slice(0, 80), "paused=", el.paused, "readyState=", el.readyState);
  el.addEventListener("play", () => startSampling(el));
  el.addEventListener("pause", () => stopSampling(el));
  el.addEventListener("ended", () => stopSampling(el));
  mediaIo.observe(el);
  if (el.tagName === "VIDEO") watchPoster(el); // NSFW posters block even unplayed
  startSampling(el); // already playing + visible: start on the 3s cadence now
}

// One-shot in-page capture for <img src="blob:...">. Offscreen can't fetch
// page-scoped blob: URLs, so the image itself is the decoder: wait for
// decode(), draw to a canvas, ship the JPEG as CLASSIFY_FRAME. The in-page
// canvas is untainted for same-origin content; cross-origin content baked
// into a blob taints it -> toDataURL throws SecurityError -> unclassifiable,
// leave visible. No timers, no re-sampling: a blob animated-GIF is captured
// as ONE frame (acceptable) - that's why there is no nsfwSampleTimer.
// mediaWatchers keeps revealAll()/rearmMedia() consistent with other media;
// stopSampling on a no-timer element is a safe no-op here.
async function watchBlobImg(img) {
  if (img.dataset.nsfwBlobWatch) return;
  img.dataset.nsfwBlobWatch = "1";
  mediaWatchers.add(img);
  img.classList.add("nsfw-pending"); // fail-closed until the verdict lands

  let w = img.naturalWidth, h = img.naturalHeight;
  try { await img.decode?.(); } catch {}
  w = img.naturalWidth; h = img.naturalHeight;
  // Undecodable or decorative-size: nothing to classify - leave visible.
  if (Math.max(w, h) < MIN_W) {
    revealMedia(img);
    mediaWatchers.delete(img);
    return;
  }

  // Cap the longest side at 2048px - downscale, don't upscale.
  const maxSide = 2048;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const cx = c.getContext("2d");
  let dataUrl;
  try {
    cx.drawImage(img, 0, 0, cw, ch);
    dataUrl = c.toDataURL("image/jpeg", 0.8); // throws SecurityError if tainted
  } catch (e) {
    // ANY capture failure means "no pixels" - a tainted canvas (SecurityError)
    // or a broken canvas API (getContext null, drawImage TypeError, ...).
    // Either way: unclassifiable, leave visible. Never block on it and never
    // reject - watchBlobImg runs fire-and-forget from routeImg.
    img.dataset.nsfwUnclassifiable = "1";
    revealMedia(img); // never block on a capture error - leave it visible
    if (e instanceof DOMException && e.name === "SecurityError") {
      console.debug("[pornblock] unclassifiable blob image (tainted), leaving visible:", img.currentSrc || img.src);
    } else {
      console.warn("[pornblock] blob image capture failed, leaving visible:", e?.message || e);
    }
    stopSampling(img);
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
  }, img, reqId, () => { delete img.dataset.nsfwSampleReq; });
  // Verdict handling lives in sendSample(): verdict -> occlude(img, verdict)
  // (IMG branch), SFW -> pending removed, unclassifiable/failed ->
  // revealMedia + stopSampling.
}
