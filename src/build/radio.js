// src/vendor/dbusk-radio/0.2.0/js/radio-client.mjs
function radioEndpoint(workerUrl) {
  return `${String(workerUrl || "").replace(/\/+$/, "")}/api/radio`;
}
function radioMediaUrl(radioUrl, cid, { validate = true } = {}) {
  if (validate && !/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/.test(String(cid || ""))) return null;
  return `${radioUrl}/media?cid=${encodeURIComponent(cid)}`;
}
async function readRadioState({ radioUrl, fetchImpl = fetch, signal }) {
  const response = await fetchImpl(radioUrl, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const state = await response.json();
  if (!state || typeof state !== "object" || !Object.hasOwn(state, "nowPlaying")) {
    throw new Error("Invalid radio state");
  }
  return state;
}
async function readRadioMediaBlob({
  url,
  fetchImpl = fetch,
  signal,
  mime = "",
  maxBytes = 80 * 1024 * 1024,
  onProgress = () => {
  }
}) {
  const response = await fetchImpl(url, { signal, mode: "cors" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const declared = Number(response.headers?.get?.("content-length"));
  if (declared > maxBytes) {
    await response.body?.cancel?.();
    throw new Error("file is over the preload limit");
  }
  const chunks = [];
  let bytes = 0;
  const reader = response.body?.getReader?.();
  if (reader) {
    try {
      for (; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error("file is over the preload limit");
        onProgress(bytes);
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel();
      throw error;
    } finally {
      reader.releaseLock?.();
    }
  } else {
    const buffer = await response.arrayBuffer();
    bytes = buffer.byteLength;
    if (bytes > maxBytes) throw new Error("file is over the preload limit");
    onProgress(bytes);
    chunks.push(buffer);
  }
  if (!bytes) throw new Error("empty radio recording");
  const type = mime || response.headers?.get?.("content-type") || "";
  return new Blob(chunks, type ? { type } : {});
}
async function sendRadioVote({ radioUrl, playId, voterId, vote, fetchImpl = fetch, signal }) {
  const response = await fetchImpl(`${radioUrl}/vote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playId, voterId, vote }),
    signal: signal || AbortSignal.timeout(1e4)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Voting failed (${response.status})`);
  return result;
}
function radioListenerId(storage, cryptoImpl = globalThis.crypto) {
  let id;
  try {
    id = storage?.getItem("decentbusking:listener:v1");
  } catch {
  }
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(id || "")) {
    id = cryptoImpl.randomUUID();
    try {
      storage?.setItem("decentbusking:listener:v1", id);
    } catch {
    }
  }
  return id;
}
function readRadioVotes(storage, radioUrl) {
  try {
    const entries = JSON.parse(storage?.getItem(`decentbusking:votes:v1:${radioUrl}`) || "[]");
    return new Map(Array.isArray(entries) ? entries.slice(-100).filter((entry) => Array.isArray(entry) && typeof entry[0] === "string" && (entry[1] === 1 || entry[1] === -1)) : []);
  } catch {
    return /* @__PURE__ */ new Map();
  }
}
function saveRadioVotes(storage, radioUrl, votes) {
  while (votes.size > 100) votes.delete(votes.keys().next().value);
  try {
    storage?.setItem(`decentbusking:votes:v1:${radioUrl}`, JSON.stringify([...votes]));
  } catch {
  }
}
async function readRadioNet({ radioUrl, track, fetchImpl = fetch, signal }) {
  if (track?.isDevert) {
    const tally = track.adVotes;
    return Number.isSafeInteger(tally?.up) && tally.up >= 0 && Number.isSafeInteger(tally?.down) && tally.down >= 0 && tally.net === tally.up - tally.down ? tally.net : null;
  }
  if (!track?.trackId) return null;
  const response = await fetchImpl(`${radioUrl}/history?weeks=1&calendar=new-york`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const history = await response.json();
  const tracks = history.weeks?.find((entry) => entry.current)?.tracks;
  if (!Array.isArray(tracks)) throw new Error("Weekly vote totals unavailable");
  const net = tracks.find((entry) => entry.trackId === track.trackId)?.votes ?? 0;
  if (!Number.isSafeInteger(net)) throw new Error("Invalid net vote total");
  return net;
}
function radioShowLabel(state) {
  return state?.activeShow?.title || state?.activeShow?.label || state?.activeShow?.name || (state?.activeShow?.id === "top10" ? "Top 10" : state?.activeShow?.id === "new" ? "Songs Awaiting Your Vote" : state?.activeShow?.id ? String(state.activeShow.id) : "Regular rotation");
}

// src/vendor/dbusk-radio/0.2.0/js/radio-broadcast.mjs
function broadcastProgramAt(history, at) {
  if (!Number.isFinite(at)) return null;
  return history?.findLast((entry) => Number.isFinite(entry.at) && entry.at <= at) || null;
}
function catchUpAtBroadcastGap({ hls, audio, program, history, at, latencyLimitSeconds = 8 }) {
  if (!hls || !audio || !String(program?.playId || "").startsWith("gap:")) return false;
  const end = history?.find((entry) => Number.isFinite(entry.at) && entry.at > program.at)?.at;
  if (!Number.isFinite(at) || !Number.isFinite(end) || at < program.at + 250 || at >= end) return false;
  const latency = Number(hls.latency);
  const livePosition = Number(hls.liveSyncPosition);
  if (!Number.isFinite(latency) || !Number.isFinite(livePosition) || latency <= latencyLimitSeconds || !Number.isFinite(audio.currentTime) || livePosition <= audio.currentTime) return false;
  const target = Math.min(livePosition, audio.currentTime + (end - at - 250) / 1e3);
  if (target <= audio.currentTime + 0.25) return false;
  audio.currentTime = target;
  return true;
}
var sdkLoads = /* @__PURE__ */ new WeakMap();
function loadRadioHls(serviceUrl, window) {
  if (window.Hls) return Promise.resolve(window.Hls);
  const url = `${serviceUrl}/api/radio/hls-client.js`;
  let loads = sdkLoads.get(window);
  if (!loads) {
    loads = /* @__PURE__ */ new Map();
    sdkLoads.set(window, loads);
  }
  if (!loads.has(url)) {
    loads.set(url, new Promise((resolve, reject) => {
      const script = window.document.createElement("script");
      const timeout = setTimeout(failed, 15e3);
      function failed() {
        clearTimeout(timeout);
        script.remove();
        loads.delete(url);
        reject(new Error("Broadcast player could not load"));
      }
      script.src = url;
      script.onload = () => {
        if (!window.Hls) {
          failed();
          return;
        }
        clearTimeout(timeout);
        resolve(window.Hls);
      };
      script.onerror = failed;
      window.document.head.append(script);
    }));
  }
  return loads.get(url);
}
function createRadioBroadcast({
  audio,
  serviceUrl,
  window = audio.ownerDocument.defaultView,
  onStatus,
  onProgram,
  sdkLoader = () => loadRadioHls(serviceUrl, window),
  now = Date.now
}) {
  let state, hls, url = null, generation = 0, timer, stateAt = 0, currentProgram = null;
  let opening = false, stopped = true, failed = false, recoveryAttempts = 0;
  let lastMediaTime = -1, lastProgressAt = now();
  const report = (reason) => onStatus?.({
    failed,
    reason,
    playing: !audio.paused && audio.readyState >= 2 && !failed
  });
  function stop() {
    generation++;
    opening = false;
    stopped = true;
    clearInterval(timer);
    timer = null;
    failed = false;
    recoveryAttempts = 0;
    hls?.destroy();
    hls = null;
    url = null;
    currentProgram = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  function fail(reason) {
    stop();
    failed = true;
    report(reason);
  }
  function tick() {
    if (stopped) return;
    if (now() - stateAt > 6e4) {
      fail("Radio control connection lost; press Play to retry");
      return;
    }
    if (audio.paused || audio.currentTime !== lastMediaTime) {
      lastMediaTime = audio.currentTime;
      lastProgressAt = now();
    }
    if (!audio.paused && now() - lastProgressAt > 12e3) {
      if (now() - lastProgressAt > 12e4) fail("Broadcast stalled; press Play to retry");
      else report("Broadcast stalled; waiting without skipping music");
      return;
    }
    const at = hls?.playingDate?.getTime?.() ?? (typeof audio.getStartDate === "function" ? audio.getStartDate().getTime() + audio.currentTime * 1e3 : NaN);
    const program = broadcastProgramAt(state?.programHistory, at);
    if (program && catchUpAtBroadcastGap({ hls, audio, program, history: state.programHistory, at })) {
      currentProgram = null;
      onProgram?.(null);
      return;
    }
    if (currentProgram?.playId !== program?.playId) {
      currentProgram = program;
      onProgram?.(program);
    }
    report("");
  }
  async function connect() {
    if (opening || url || state?.status !== "ready" || failed) return;
    opening = true;
    stopped = false;
    const current = ++generation, nextUrl = state.url;
    try {
      const parsed = new URL(nextUrl);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash || !/^\/hls\/[a-f0-9]{32}\/index\.m3u8$/.test(parsed.pathname)) throw new Error("Invalid public broadcast address");
      if (audio.canPlayType?.("application/vnd.apple.mpegurl") && typeof audio.getStartDate === "function") {
        audio.src = nextUrl;
      } else {
        const Hls = await sdkLoader();
        if (current !== generation) return;
        if (!Hls.isSupported()) throw new Error("This browser does not support the broadcast player");
        hls = new Hls({
          liveSyncDurationCount: 5,
          liveMaxLatencyDurationCount: Infinity,
          maxLiveSyncPlaybackRate: 1,
          maxBufferLength: 30,
          backBufferLength: 10
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (current !== generation) return;
          if (!data.fatal) {
            report("Broadcast interrupted; reconnecting without skipping music");
            return;
          }
          if (data.details === "bufferAddCodecError") {
            fail("This browser cannot decode the broadcast; try current Safari or Chrome");
            return;
          }
          if (++recoveryAttempts > 3) {
            fail("Broadcast unavailable; press Play to retry");
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else fail("Broadcast playback failed; press Play to retry");
        });
        hls.loadSource(nextUrl);
        hls.attachMedia(audio);
      }
      if (current !== generation) return;
      url = nextUrl;
      timer = setInterval(tick, 1e3);
      timer.unref?.();
      lastMediaTime = -1;
      lastProgressAt = now();
      await audio.play();
      if (current === generation) tick();
    } catch (error) {
      if (current === generation) fail(error.name === "NotAllowedError" ? "Autoplay blocked; press Play to listen" : error.message);
    } finally {
      if (current === generation) opening = false;
    }
  }
  return {
    update(next) {
      const changed = state?.url !== next?.url;
      state = next;
      stateAt = now();
      if (changed) {
        if (!stopped) stop();
        failed = false;
        recoveryAttempts = 0;
      }
      if (!next?.selected) {
        if (!stopped) stop();
        return;
      }
      if (next.status === "unavailable") {
        if (!failed) fail("Public broadcast unavailable; press Play to retry");
        return;
      }
      if (!url && !failed) void connect();
      if (next.status !== "ready") report("The public broadcast is buffering");
      else if (!stopped) tick();
    },
    stop
  };
}

// src/vendor/dbusk-radio/0.2.0/widget/radio-widget.js?v=20261213-broadcast
var mounted = /* @__PURE__ */ new WeakMap();
var DEFAULT_WORKER = "https://decentbusking.onrender.com";
var HANDOFF_WINDOW_MS = 5 * 6e4;
var CONTINUOUS_START_MAX_S = 45;
var CSS = `
:host{display:block;color:var(--dbusk-color,#eee);font:13px/1.4 system-ui,sans-serif}
.radio{background:var(--dbusk-background,#172321);border:var(--dbusk-border-width,1px) solid var(--dbusk-border,#638579);border-radius:var(--dbusk-radius,12px);padding:var(--dbusk-padding,12px);max-width:var(--dbusk-max-width,560px);box-sizing:border-box}
.radio[data-theme=light]{color:var(--dbusk-color,#172321);background:var(--dbusk-background,#f2f7f3)}
.controls,.settings{display:flex;align-items:center;flex-wrap:wrap;gap:var(--dbusk-gap,6px)}
button,select,input{font:inherit;accent-color:var(--dbusk-accent,#8acdb3)}
button,select{color:inherit;background:transparent;border:1px solid #78968a;border-radius:6px;padding:4px 7px}
button:disabled{opacity:.5}button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--dbusk-accent,#8acdb3);outline-offset:2px}
input{width:70px}.brand{font-size:11px}.now{overflow:auto;white-space:nowrap;max-width:100%;scrollbar-width:thin;padding:6px 0}
.status{font-size:11px;min-height:1.4em}.settings{font-size:11px;margin-top:6px}.radio[data-compact=true]{padding:var(--dbusk-padding,6px)}.radio[data-compact=true] .brand{display:none}
@media(prefers-reduced-motion:no-preference){.now:focus-within{scroll-behavior:smooth}}
@media(prefers-color-scheme:light){.radio[data-theme=auto]{color:var(--dbusk-color,#172321);background:var(--dbusk-background,#f2f7f3)}}
`;
function mount(element, options = {}) {
  if (!element?.ownerDocument || typeof element.attachShadow !== "function") throw new TypeError("A DOM element is required");
  mounted.get(element)?.destroy();
  const document = element.ownerDocument;
  const window = document.defaultView;
  const customRender = typeof options.render === "function";
  const root = customRender ? element : element.shadowRoot || element.attachShadow({ mode: "open" });
  const node = (tag, text, attrs = {}) => {
    const value = document.createElement(tag);
    if (text) value.textContent = text;
    for (const [key, entry] of Object.entries(attrs)) value.setAttribute(key, String(entry));
    return value;
  };
  const style = node("style", CSS);
  if (customRender && element.shadowRoot) element.shadowRoot.replaceChildren(node("slot"));
  const panel = node("section", "", { class: "radio", "aria-label": "DBusk radio" });
  panel.dataset.theme = ["dark", "light", "auto"].includes(options.theme) ? options.theme : "auto";
  panel.dataset.compact = String(Boolean(options.compact));
  const brand = node("div", "DBusk.decentagency.eth", { class: "brand" });
  const controls = node("div", "", { class: "controls" });
  const play = node("button", "\u25B6", { type: "button", "aria-label": "Play radio", "aria-pressed": "false" });
  const stations = [{ id: "dbusk", label: "DBusk", type: "dbusk" }, ...(options.stations || []).filter((station2) => station2?.id && station2.id !== "dbusk" && /^https:\/\//.test(station2.url || ""))];
  const stationInput = node("select", "", { "aria-label": "Radio station" });
  stations.forEach((station2) => {
    const option = node("option", station2.label || station2.id, { value: station2.id });
    stationInput.append(option);
  });
  let station = stations.find((entry) => entry.id === options.initialStation) || stations[0];
  stationInput.value = station.id;
  const volume = node("input", "", { type: "range", min: 0, max: 1, step: 0.01, "aria-label": "Radio volume" });
  const up = node("button", "\u{1F44D}", { type: "button", "aria-label": "Upvote current track", "aria-pressed": "false" });
  const down = node("button", "\u{1F44E}", { type: "button", "aria-label": "Downvote current track", "aria-pressed": "false" });
  const netLabel = node("output", "\u2014", { "aria-label": "Net votes unavailable" });
  const now = node("div", "Radio paused", { class: "now", role: "status", "aria-live": "polite", tabindex: 0 });
  const status = node("div", "", { class: "status", role: "status", "aria-live": "polite" });
  const settings = node("div", "", { class: "settings" });
  const theme = node("select", "", { "aria-label": "Radio theme" });
  ["auto", "dark", "light"].forEach((value) => theme.append(node("option", value, { value })));
  theme.value = panel.dataset.theme;
  const compact = node("button", "Compact", { type: "button", "aria-pressed": panel.dataset.compact });
  const session = node("span", "Guest listener");
  const audio = node("audio", "", { preload: "none" });
  audio.crossOrigin = "anonymous";
  audio.volume = Number.isFinite(options.volume) ? Math.max(0, Math.min(1, options.volume)) : 0.5;
  volume.value = String(audio.volume);
  controls.append(play, stationInput, volume, up, down, netLabel);
  settings.append(theme, compact, session);
  panel.append(brand, controls, now, status, settings, audio);
  const parts = { panel, brand, controls, play, station: stationInput, volume, up, down, net: netLabel, now, status, settings, theme, compact, session, audio };
  for (const [name, control] of Object.entries(parts)) control.setAttribute("part", name);
  if (!customRender) root.replaceChildren(style, panel);
  const radioUrl = radioEndpoint(options.workerUrl || DEFAULT_WORKER);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let storage = options.storage;
  if (!storage) {
    try {
      storage = window.localStorage;
    } catch {
    }
  }
  let listener;
  const votes = readRadioVotes(storage, radioUrl);
  let destroyed = false, listening = false, reachable = false, playable = false;
  let state = null, track = null, loaded = null, net = null, pending = false, optimistic = null;
  let generation = 0, mediaGeneration = 0, timer = null, metadata = null, offWallet = null, head = null, polling = false;
  let preload = null, activeBlob = null, endedPlayId = null, endedAt = 0;
  let broadcastMode = false;
  const objectUrls = window.URL || globalThis.URL;
  const requests = /* @__PURE__ */ new Set(), cleanups = [];
  let view = null;
  const broadcast = createRadioBroadcast({
    audio,
    serviceUrl: radioUrl.slice(0, -"/api/radio".length),
    window,
    ...options.hlsLoader ? { sdkLoader: options.hlsLoader } : {},
    onStatus(result) {
      if (destroyed || !broadcastMode) return;
      playable = result.playing;
      if (reachable || result.reason) status.textContent = result.reason || "";
      if (result.failed) {
        listening = false;
        playable = false;
      }
      render();
    },
    onProgram(program) {
      if (destroyed || !broadcastMode) return;
      const previous = track?.playId;
      track = program && !String(program.playId || "").startsWith("gap:") ? {
        ...state?.nowPlaying?.playId === program.playId ? state.nowPlaying : {},
        ...program
      } : null;
      if (previous !== track?.playId) net = null;
      now.textContent = track ? `${track.title || "Untitled"}${track.artist ? ` \u2014 ${track.artist}` : ""}` : "DBusk \xB7 gong / between tracks";
      render();
    }
  });
  const on = (target, event, handler) => {
    target.addEventListener(event, handler);
    cleanups.push(() => target.removeEventListener(event, handler));
  };
  const request = async (work) => {
    const controller2 = new AbortController();
    requests.add(controller2);
    const timeout = setTimeout(() => controller2.abort(), 15e3);
    try {
      return await work(controller2.signal);
    } finally {
      clearTimeout(timeout);
      requests.delete(controller2);
    }
  };
  function render() {
    if (destroyed) return;
    for (const [id, value] of readRadioVotes(storage, radioUrl)) votes.set(id, value);
    const choice = votes.get(track?.playId);
    play.textContent = listening ? "\u2161" : "\u25B6";
    play.setAttribute("aria-pressed", String(listening));
    play.setAttribute("aria-label", `${listening ? "Pause" : "Play"} ${station.label || station.id} radio`);
    for (const [button, vote2] of [[up, 1], [down, -1]]) {
      button.disabled = station.id !== "dbusk" || !listening || !reachable || !playable || !track?.playId || broadcastMode && track.playId !== state?.nowPlaying?.playId || pending || choice !== void 0;
      button.setAttribute("aria-pressed", String((optimistic ?? choice) === vote2));
    }
    netLabel.textContent = net === null ? "\u2014" : net > 0 ? `+${net}` : String(net);
    netLabel.setAttribute("aria-label", net === null ? "Net votes unavailable" : `${net} net votes ${track?.isDevert ? "this advert play" : "this week"}`);
    view?.update?.({ station, listening, now: now.textContent, status: status.textContent });
  }
  function clearAudio() {
    broadcast.stop();
    broadcastMode = false;
    mediaGeneration++;
    metadata = null;
    loaded = null;
    playable = false;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (activeBlob) objectUrls.revokeObjectURL(activeBlob);
    activeBlob = null;
  }
  function discardPreload() {
    if (!preload) return;
    preload.controller.abort();
    if (preload.blobUrl) objectUrls.revokeObjectURL(preload.blobUrl);
    preload = null;
  }
  function warmNext(target) {
    const connection = window.navigator?.connection;
    const cid = target?.ipfsCid;
    if (!listening || station.id !== "dbusk" || connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType || "") || !objectUrls?.createObjectURL || !radioMediaUrl(radioUrl, cid)) {
      discardPreload();
      return;
    }
    if (preload?.cid === cid) return;
    discardPreload();
    const entry = { cid, controller: new AbortController(), blobUrl: null };
    preload = entry;
    const timeout = setTimeout(() => entry.controller.abort(), 3e4);
    entry.done = readRadioMediaBlob({
      url: radioMediaUrl(radioUrl, cid),
      fetchImpl,
      signal: entry.controller.signal,
      mime: target.mediaType || ""
    }).then((blob) => {
      if (preload === entry) entry.blobUrl = objectUrls.createObjectURL(blob);
    }).catch((error) => {
      if (preload === entry) console.warn("[radio-widget] Next recording preload unavailable:", error.message);
    }).finally(() => clearTimeout(timeout));
  }
  function cancel() {
    generation++;
    clearTimeout(timer);
    timer = null;
    for (const controller2 of requests) controller2.abort();
    polling = false;
    pending = false;
    optimistic = null;
    discardPreload();
  }
  function failure(error, current) {
    if (destroyed || current !== generation) return;
    listening = false;
    discardPreload();
    clearAudio();
    status.textContent = error?.name === "NotAllowedError" ? "Autoplay blocked \xB7 press Play to listen" : "Media unavailable \xB7 press Play to retry";
    render();
  }
  async function startAudio(current) {
    const media = mediaGeneration;
    try {
      await audio.play();
      if (destroyed || current !== generation || media !== mediaGeneration) return;
      playable = !audio.paused;
      render();
    } catch (error) {
      if (media === mediaGeneration) failure(error, current);
    }
  }
  function schedule(current, delay = 8e3) {
    clearTimeout(timer);
    if (!destroyed && current === generation && station.id === "dbusk") timer = setTimeout(() => void poll(current), delay);
  }
  async function poll(current) {
    if (destroyed || current !== generation || station.id !== "dbusk" || polling) return;
    polling = true;
    try {
      const snapshot = await request((signal) => readRadioState({ radioUrl, fetchImpl, signal }));
      if (destroyed || current !== generation) return;
      state = snapshot;
      reachable = true;
      if (snapshot.publicBroadcast?.selected) {
        if (!broadcastMode) {
          clearAudio();
          discardPreload();
          track = null;
          net = null;
          now.textContent = "DBusk \xB7 buffered radio broadcast";
          broadcastMode = true;
        }
        if (listening) broadcast.update(snapshot.publicBroadcast);
      }
      if (!snapshot.publicBroadcast?.selected) {
        if (broadcastMode) clearAudio();
        if (listening && loaded && !audio.paused && !audio.ended && snapshot.playback?.status !== "paused" && track?.playId !== snapshot.nowPlaying?.playId) {
          warmNext(snapshot.nowPlaying || snapshot.upNext);
          return;
        }
        const previous = track?.playId;
        track = snapshot.nowPlaying;
        if (previous !== track?.playId) {
          net = null;
          status.textContent = "";
        }
        const media = radioMediaUrl(radioUrl, track?.ipfsCid);
        const show = radioShowLabel(snapshot);
        now.textContent = track ? `${show} \xB7 ${track.title || "Untitled"}${track.artistEns || track.uploaderEns || track.uploader ? ` \u2014 ${track.artistEns || track.uploaderEns || track.uploader}` : ""}` : `${show} \xB7 ${snapshot.playback?.status || snapshot.status || "between tracks"}`;
        if (!track || !media) {
          clearAudio();
          if (track) status.textContent = "Track not available on IPFS yet";
        } else if (listening) {
          const id = `${track.playId || track.trackId || media}:${media}`;
          if (loaded !== id && track.playId !== endedPlayId) {
            const entry = preload?.cid === track.ipfsCid ? preload : null;
            if (entry) await entry.done;
            if (destroyed || current !== generation) return;
            clearAudio();
            activeBlob = entry?.blobUrl || null;
            if (entry) preload = null;
            loaded = id;
            const position = Number(track.positionMs) / 1e3 || 0;
            const continuing = endedPlayId !== null && Date.now() - endedAt <= HANDOFF_WINDOW_MS && position <= CONTINUOUS_START_MAX_S;
            endedPlayId = null;
            metadata = continuing ? null : { current, id, position, received: Date.now() };
            audio.src = activeBlob || media;
            void startAudio(current);
          } else if (audio.ended) status.textContent = "Waiting for the next track";
        }
        warmNext(snapshot.upNext);
      }
      render();
      if (!pending && track?.playId) {
        const playId = track.playId;
        try {
          const total = await request((signal) => readRadioNet({ radioUrl, track, fetchImpl, signal }));
          if (!destroyed && current === generation && track?.playId === playId && !pending) net = total;
        } catch {
          if (!destroyed && current === generation && !pending) net = null;
        }
      }
    } catch (error) {
      if (destroyed || current !== generation) return;
      console.warn("[radio-widget] Radio state unavailable:", error.message);
      reachable = false;
      net = null;
      if (!listening) {
        track = null;
        clearAudio();
      }
      now.textContent = "DBusk radio unavailable \xB7 retrying";
      status.textContent = "Radio state unavailable \xB7 voting paused while reconnecting";
    } finally {
      if (!destroyed && current === generation) {
        polling = false;
        render();
        schedule(current, listening && audio.ended && endedPlayId !== null && Date.now() - endedAt <= HANDOFF_WINDOW_MS ? 750 : 8e3);
      }
    }
  }
  async function vote(value) {
    render();
    if (destroyed || up.disabled || down.disabled || pending || !track?.playId) return;
    const playId = track.playId, current = generation, oldNet = net;
    pending = true;
    optimistic = value;
    if (net !== null) net += value;
    status.textContent = "Recording vote\u2026";
    render();
    try {
      listener ||= radioListenerId(storage);
      const result = await request((signal) => sendRadioVote({ radioUrl, playId, voterId: listener, vote: value, fetchImpl, signal }));
      if (result.playId !== playId || ![1, -1].includes(result.vote)) throw new Error("Invalid vote response");
      if (destroyed || current !== generation) return;
      votes.set(playId, result.vote);
      saveRadioVotes(storage, radioUrl, votes);
      if (track?.playId === playId) status.textContent = "Vote recorded";
      try {
        const total = await request((signal) => readRadioNet({ radioUrl, track, fetchImpl, signal }));
        if (!destroyed && current === generation && track?.playId === playId) net = total;
      } catch {
      }
    } catch (error) {
      if (destroyed || current !== generation) return;
      if (track?.playId === playId) {
        net = oldNet;
        status.textContent = `Vote not recorded: ${error.message}`;
      }
    } finally {
      if (!destroyed && current === generation) {
        pending = false;
        optimistic = null;
        render();
      }
    }
  }
  function tune() {
    cancel();
    clearAudio();
    track = null;
    net = null;
    endedPlayId = null;
    status.textContent = "";
    if (station.id === "dbusk") {
      audio.crossOrigin = "anonymous";
      now.textContent = "Tuning in to DBusk\u2026";
      void poll(generation);
    } else {
      audio.removeAttribute("crossorigin");
      now.textContent = `${station.label || station.id} \xB7 live stream`;
      if (listening) {
        audio.src = station.url;
        void startAudio(generation);
      }
    }
    render();
  }
  function attachHead(value) {
    if (destroyed || !value || value === head) return;
    offWallet?.();
    head = value;
    const walletChanged = () => {
      if (destroyed) return;
      const walletSession = head.getWallet?.();
      const wallet = walletSession?.snapshot?.() || walletSession;
      session.textContent = wallet?.ensName || wallet?.ens || wallet?.address || "Guest listener";
    };
    walletChanged();
    const off = head.on?.("wallet", walletChanged);
    offWallet = typeof off === "function" ? off : () => head.off?.("wallet", walletChanged);
    head.getIpfs?.();
  }
  on(play, "click", () => {
    listening = !listening;
    if (listening) tune();
    else {
      cancel();
      clearAudio();
      status.textContent = "Radio paused";
      render();
      schedule(generation);
    }
  });
  function selectStation(id, { play: start = false } = {}) {
    if (destroyed) return;
    const selected = stations.find((entry) => entry.id === id);
    if (!selected) return;
    station = selected;
    stationInput.value = station.id;
    if (start) listening = true;
    tune();
  }
  on(stationInput, "change", () => selectStation(stationInput.value));
  on(volume, "input", () => {
    audio.volume = Math.max(0, Math.min(1, Number(volume.value)));
  });
  on(theme, "change", () => {
    panel.dataset.theme = theme.value;
  });
  on(compact, "click", () => {
    panel.dataset.compact = String(panel.dataset.compact !== "true");
    compact.setAttribute("aria-pressed", panel.dataset.compact);
  });
  on(up, "click", () => void vote(1));
  on(down, "click", () => void vote(-1));
  on(audio, "error", () => {
    if (listening) failure(audio.error, generation);
  });
  on(audio, "playing", () => {
    if (broadcastMode && listening) {
      playable = true;
      render();
    }
  });
  on(audio, "loadedmetadata", () => {
    if (!metadata || destroyed || metadata.current !== generation || metadata.id !== loaded) return;
    const position = metadata.position + (Date.now() - metadata.received) / 1e3;
    if (Number.isFinite(audio.duration) && position < audio.duration - 2) audio.currentTime = Math.max(0, position);
    metadata = null;
  });
  on(audio, "ended", () => {
    playable = false;
    if (broadcastMode) {
      failure(new Error("Broadcast ended"), generation);
      return;
    }
    endedPlayId = track?.playId ?? null;
    endedAt = Date.now();
    if (station.id === "dbusk") {
      status.textContent = "Waiting for the next track";
      schedule(generation, 750);
      render();
    } else failure(new Error("Live stream ended"), generation);
  });
  on(window, "storage", (event) => {
    if (event.key !== `decentbusking:votes:v1:${radioUrl}`) return;
    for (const [id, value] of readRadioVotes(storage, radioUrl)) votes.set(id, value);
    render();
  });
  on(window, "decenthead:ready", () => attachHead(options.head || window.DecentHead));
  attachHead(options.head || window.DecentHead);
  const controller = {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listening = false;
      cancel();
      offWallet?.();
      for (const cleanup of cleanups) cleanup();
      clearAudio();
      view?.destroy?.();
      root.replaceChildren();
      if (mounted.get(element) === controller) mounted.delete(element);
    }
  };
  mounted.set(element, controller);
  try {
    if (customRender) view = options.render({ element, document, controls: parts, stations: stations.map((entry) => ({ ...entry })), selectStation });
  } catch (error) {
    controller.destroy();
    throw error;
  }
  tune();
  return controller;
}
export {
  mount
};
