'use strict';

const M_PER_UNIT = 4.5;
const KF_SNAP = 0.35;

const state = {
  buffer: null,
  fileName: '',
  duration: 0,
  srcPos: { x: 0.45, y: 0.35 },
  listenerPos: { x: 0, y: 0 },
  keyframes: [],
  selectedKf: -1,
  playing: false,
  offset: 0,
  volume: 0.9,
  echo: 30,
  drive: 25,
  quality: 100,
};

let audioCtx = null;
let current = null;
let rafId = 0;
let peaks = null;
let playheadTime = 0;

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const sourceDot = $('sourceDot');
const listenerDot = $('listenerDot');
const linkLine = $('linkLine');
const timeline = $('timeline');
const waveCanvas = $('waveCanvas');
const playhead = $('playhead');
const statusEl = $('status');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = (t) => {
  const s = Math.max(0, Math.floor(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const setStatus = (msg, isError) => {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', !!isError);
};
const baseName = () => (state.fileName.replace(/\.[^.]+$/, '') || 'audio') + '-spatial';
const tick = () => new Promise((r) => setTimeout(r, 0));

function posAt(t) {
  const kfs = state.keyframes;
  if (!kfs.length) return { ...state.srcPos };
  if (t <= kfs[0].t) return { x: kfs[0].x, y: kfs[0].y };
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return { x: last.x, y: last.y };
  for (let i = 1; i < kfs.length; i++) {
    if (t <= kfs[i].t) {
      const a = kfs[i - 1], b = kfs[i];
      const f = (t - a.t) / Math.max(b.t - a.t, 1e-6);
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
  }
  return { x: last.x, y: last.y };
}

const metersBetween = (p, l) => Math.hypot(p.x - l.x, p.y - l.y) * M_PER_UNIT;

function distEffects(d) {
  return {
    gain: 1 / (1 + (d / 3) ** 2),
    cutoff: Math.min(20000, 350 + 20650 * Math.exp(-d / 4)),
    echo: Math.min(d / 8, 1) ** 1.5 * 0.9,
    drive: 1 + (state.drive / 100) * 9 * clamp(1 - d / 1.8, 0, 1) ** 2.5,
  };
}

function softClipCurve() {
  const n = 2048, curve = new Float32Array(n);
  const k = Math.tanh(2);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(2 * x) / k;
  }
  return curve;
}

function quantCurve(q) {
  const bits = 4 + 12 * (q / 100);
  const steps = 2 ** (bits - 1);
  const n = 2048, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x * steps) / steps;
  }
  return curve;
}

function buildChain(ctx) {
  const drive = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.curve = softClipCurve();
  shaper.oversample = '2x';
  const makeup = ctx.createGain();
  const quant = ctx.createWaveShaper();
  quant.curve = quantCurve(state.quality);
  const lofiLP = ctx.createBiquadFilter();
  lofiLP.type = 'lowpass';
  lofiLP.frequency.value = 400 + (state.quality / 100) ** 1.7 * 19600;
  lofiLP.Q.value = 0.5;
  const distLP = ctx.createBiquadFilter();
  distLP.type = 'lowpass';
  distLP.Q.value = 0.5;
  const distGain = ctx.createGain();
  const panner = ctx.createPanner();
  panner.panningModel = 'HRTF';
  panner.distanceModel = 'linear';
  panner.refDistance = 1;
  panner.maxDistance = 10000;
  panner.rolloffFactor = 0;
  const master = ctx.createGain();
  master.gain.value = state.volume / 100;
  const echoSend = ctx.createGain();
  echoSend.gain.value = 0;
  const delay = ctx.createDelay(1);
  delay.delayTime.value = 0.16;
  const echoLP = ctx.createBiquadFilter();
  echoLP.type = 'lowpass';
  echoLP.frequency.value = 3200;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.45;

  drive.connect(shaper);
  shaper.connect(makeup);
  makeup.connect(quant);
  quant.connect(lofiLP);
  lofiLP.connect(distLP);
  distLP.connect(distGain);
  distGain.connect(panner);
  panner.connect(master);
  distGain.connect(echoSend);
  echoSend.connect(delay);
  delay.connect(echoLP);
  echoLP.connect(feedback);
  feedback.connect(delay);
  delay.connect(master);
  master.connect(ctx.destination);

  return { input: drive, master, distGain, distLP, panner, echoSend, makeup, delay };
}

function applyAutomation(ctx, nodes, baseTime, duration) {
  const n = Math.min(4000, Math.max(2, Math.round(duration / 0.05)));
  const dt = duration / n;
  const hasPos = !!nodes.panner.positionX;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i * dt;
    const p = posAt(t);
    const d = metersBetween(p, state.listenerPos);
    pts.push({ t: baseTime + t, p, d });
  }
  const ramp = (param, values) => {
    param.setValueAtTime(values[0], pts[0].t);
    for (let i = 1; i < pts.length; i++) param.linearRampToValueAtTime(values[i], pts[i].t);
  };
  const fx = pts.map(({ d }) => distEffects(d));
  ramp(nodes.distGain.gain, fx.map((f) => f.gain));
  ramp(nodes.distLP.frequency, fx.map((f) => f.cutoff));
  ramp(nodes.echoSend.gain, fx.map((f) => f.echo * (state.echo / 100)));
  ramp(nodes.drive.gain, fx.map((f) => f.drive));
  ramp(nodes.makeup.gain, fx.map((f) => 1 / f.drive ** 0.6));
  if (hasPos) {
    ramp(nodes.panner.positionX, pts.map(({ p }) => (p.x - state.listenerPos.x) * M_PER_UNIT));
    ramp(nodes.panner.positionZ, pts.map(({ p }) => (p.y - state.listenerPos.y) * M_PER_UNIT));
  } else {
    for (const { p } of pts) nodes.panner.setPosition((p.x - state.listenerPos.x) * M_PER_UNIT, 0, (p.y - state.listenerPos.y) * M_PER_UNIT);
  }
}

async function getCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  return audioCtx;
}

function stopSource() {
  if (current) {
    current.src.onended = null;
    try { current.src.stop(); } catch {}
    current = null;
  }
}

async function buildAndStart(offset) {
  const ctx = await getCtx();
  stopSource();
  if (rafId) cancelAnimationFrame(rafId);
  const nodes = buildChain(ctx);
  applyAutomation(ctx, nodes, ctx.currentTime, state.duration);
  const src = ctx.createBufferSource();
  src.buffer = state.buffer;
  src.connect(nodes.input);
  current = { src, nodes, t0: ctx.currentTime, offset };
  src.onended = () => {
    if (current && current.src === src) {
      current = null;
      state.playing = false;
      state.offset = 0;
      updatePlayhead(0);
      updatePlayBtn();
    }
  };
  src.start(ctx.currentTime, offset);
  state.playing = true;
  state.offset = offset;
  updatePlayBtn();
  const loop = () => {
    if (!current || current.src !== src) return;
    const t = current.offset + (audioCtx.currentTime - current.t0);
    updatePlayhead(clamp(t, 0, state.duration));
    rafId = requestAnimationFrame(loop);
  };
  rafId = requestAnimationFrame(loop);
}

async function togglePlay() {
  if (!state.buffer) return;
  if (state.playing) {
    const t = current ? current.offset + (audioCtx.currentTime - current.t0) : state.offset;
    stopSource();
    if (rafId) cancelAnimationFrame(rafId);
    state.playing = false;
    state.offset = clamp(t, 0, state.duration);
    updatePlayhead(state.offset);
    updatePlayBtn();
  } else {
    await buildAndStart(state.offset >= state.duration - 0.01 ? 0 : state.offset);
  }
}

async function seekTo(t) {
  state.offset = clamp(t, 0, state.duration);
  state.selectedKf = -1;
  renderKeyframes();
  if (state.playing) await buildAndStart(state.offset);
  else updatePlayhead(state.offset);
}

async function rebuildIfPlaying() {
  if (state.playing) {
    const t = current ? current.offset + (audioCtx.currentTime - current.t0) : state.offset;
    await buildAndStart(clamp(t, 0, state.duration));
  }
}

async function loadFile(file) {
  try {
    setStatus('Loading…');
    const ctx = await getCtx();
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    if (!isFinite(buf.duration) || buf.duration <= 0) throw new Error('empty');
    stopSource();
    if (rafId) cancelAnimationFrame(rafId);
    state.playing = false;
    state.buffer = buf;
    state.duration = buf.duration;
    state.offset = 0;
    state.fileName = file.name;
    state.keyframes = [];
    state.selectedKf = -1;
    peaks = computePeaks(buf, 1200);
    $('fileName').textContent = file.name;
    updatePlayhead(0);
    resizeWaveCanvas();
    renderKeyframes();
    updateTransportEnabled();
    setStatus(`${fmt(buf.duration)} loaded. Drag the dots, then play.`);
  } catch (e) {
    setStatus('Could not decode this file. Try an MP3, or an MP4 with standard audio.', true);
  }
}

function computePeaks(buffer, buckets) {
  const ch = buffer.getChannelData(0);
  const step = Math.floor(buffer.length / buckets) || 1;
  const min = new Float32Array(buckets);
  const max = new Float32Array(buckets);
  for (let b = 0; b < buckets; b++) {
    let lo = 0, hi = 0;
    const start = b * step;
    const end = Math.min(start + step, ch.length);
    for (let i = start; i < end; i += 4) {
      const v = ch[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { min, max, buckets };
}

function drawWave(progress) {
  const g = waveCanvas.getContext('2d');
  const w = waveCanvas.width, h = waveCanvas.height;
  g.clearRect(0, 0, w, h);
  if (!peaks) return;
  const mid = h / 2;
  const playedX = progress * w;
  const barW = Math.max(1, Math.floor(w / peaks.buckets));
  for (let b = 0; b < peaks.buckets; b++) {
    const x = (b / peaks.buckets) * w;
    const amp = Math.max(Math.abs(peaks.min[b]), Math.abs(peaks.max[b]));
    const bh = Math.max(1, amp * (h * 0.9));
    g.fillStyle = x <= playedX ? 'rgba(122,167,255,0.85)' : 'rgba(152,160,173,0.35)';
    g.fillRect(x, mid - bh / 2, barW, bh);
  }
}

function resizeWaveCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = timeline.getBoundingClientRect();
  waveCanvas.width = Math.max(1, Math.round(rect.width * dpr));
  waveCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  drawWave(state.duration ? state.offset / state.duration : 0);
}

function updatePlayhead(t) {
  playheadTime = clamp(t, 0, state.duration || 0);
  const frac = state.duration ? playheadTime / state.duration : 0;
  playhead.style.left = `${frac * 100}%`;
  playhead.style.opacity = 1;
  $('timeLabel').textContent = `${fmt(playheadTime)} / ${fmt(state.duration)}`;
  drawWave(frac);
  const p = posAt(playheadTime);
  placeDot(sourceDot, p.x, p.y);
  placeDot(listenerDot, state.listenerPos.x, state.listenerPos.y);
}

function placeDot(el, x, y) {
  el.style.left = `${((x + 1) / 2) * 100}%`;
  el.style.top = `${((y + 1) / 2) * 100}%`;
}

function updateLinkLine() {
  const s = posAt(playheadTime);
  const l = state.listenerPos;
  linkLine.setAttribute('x1', `${((s.x + 1) / 2) * 100}`);
  linkLine.setAttribute('y1', `${((s.y + 1) / 2) * 100}`);
  linkLine.setAttribute('x2', `${((l.x + 1) / 2) * 100}`);
  linkLine.setAttribute('y2', `${((l.y + 1) / 2) * 100}`);
}

function positionDots() {
  const p = posAt(playheadTime);
  placeDot(sourceDot, p.x, p.y);
  placeDot(listenerDot, state.listenerPos.x, state.listenerPos.y);
  updateLinkLine();
}

function makeDraggable(el, isSource) {
  el.addEventListener('pointerdown', (e) => {
    if (!state.buffer && isSource) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const rect = stage.getBoundingClientRect();
    const move = (ev) => {
      const x = clamp(((ev.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
      const y = clamp(((ev.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
      if (isSource) setSourcePos(x, y);
      else { state.listenerPos = { x, y }; placeDot(listenerDot, x, y); }
      updateLinkLine();
    };
    const up = (ev) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      rebuildIfPlaying();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    move(e);
  });
}

function setSourcePos(x, y) {
  if (!state.keyframes.length) {
    state.srcPos = { x, y };
  } else {
    const t = playheadTime;
    const idx = state.keyframes.findIndex((k) => Math.abs(k.t - t) <= KF_SNAP);
    if (idx >= 0) {
      state.keyframes[idx].x = x;
      state.keyframes[idx].y = y;
    } else {
      state.keyframes.push({ t, x, y });
      state.keyframes.sort((a, b) => a.t - b.t);
    }
    renderKeyframes();
  }
  placeDot(sourceDot, x, y);
}

function addKeyframe() {
  if (!state.buffer) return;
  const t = playheadTime;
  const p = state.keyframes.length ? posAt(t) : state.srcPos;
  state.keyframes.push({ t, x: p.x, y: p.y });
  state.keyframes.sort((a, b) => a.t - b.t);
  renderKeyframes();
  rebuildIfPlaying();
}

function renderKeyframes() {
  timeline.querySelectorAll('.kf-diamond').forEach((el) => el.remove());
  state.keyframes.forEach((kf, i) => {
    const el = document.createElement('button');
    el.className = 'kf-diamond' + (i === state.selectedKf ? ' selected' : '');
    el.style.left = `${(kf.t / state.duration) * 100}%`;
    el.title = `Keyframe at ${fmt(kf.t)}`;
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      state.selectedKf = i;
      renderKeyframes();
      await seekTo(kf.t);
    });
    timeline.appendChild(el);
  });
  $('clearKfBtn').disabled = !state.keyframes.length;
  $('delKfBtn').disabled = state.selectedKf < 0;
  $('stageHint').textContent = state.keyframes.length
    ? 'Keyframes active: dragging the sound dot writes a keyframe at the playhead. Playback moves the sound between them.'
    : 'Drag the dots to place yourself and the sound. Farther away gets quieter, duller and more echoed. Very close starts to distort.';
}

function updateTransportEnabled() {
  const has = !!state.buffer;
  $('playBtn').disabled = !has;
  $('addKfBtn').disabled = !has;
  $('exportMp3Btn').disabled = !has;
  $('exportVideoBtn').disabled = !has || !window.MediaRecorder;
}

function updatePlayBtn() {
  $('playBtn').textContent = state.playing ? 'Pause' : 'Play';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

async function saveBlob(blob, name) {
  const cap = window.Capacitor;
  const FS = cap && cap.isNativePlatform && cap.isNativePlatform()
    ? cap.Plugins && cap.Plugins.Filesystem
    : null;
  if (FS) {
    try {
      const data = await blobToBase64(blob);
      await FS.writeFile({ path: name, data, directory: 'DOCUMENTS', recursive: true });
      setStatus(`Saved to the Documents folder as ${name}.`);
      return 'native';
    } catch (e) {
      setStatus('Saving to storage failed: ' + (e.message || e), true);
      return 'native';
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return 'download';
}

async function renderSpatial() {
  const sr = state.buffer.sampleRate;
  const oc = new OfflineAudioContext(2, Math.ceil(state.duration * sr), sr);
  const nodes = buildChain(oc);
  applyAutomation(oc, nodes, 0, state.duration);
  const src = oc.createBufferSource();
  src.buffer = state.buffer;
  src.connect(nodes.input);
  src.start(0);
  return oc.startRendering();
}

async function exportMp3() {
  if (!state.buffer || typeof lamejs === 'undefined') {
    setStatus('MP3 encoder not available.', true);
    return;
  }
  try {
    $('exportMp3Btn').disabled = true;
    setStatus('Rendering audio…');
    const rendered = await renderSpatial();
    const enc = new lamejs.Mp3Encoder(rendered.numberOfChannels, rendered.sampleRate, 192);
    const n = rendered.length;
    const l = rendered.getChannelData(0);
    const r = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : null;
    const blockSize = 1152;
    const li = new Int16Array(blockSize);
    const ri = new Int16Array(blockSize);
    const chunks = [];
    const to16 = (x) => clamp(Math.round(x * 32767), -32768, 32767);
    for (let i = 0; i < n; i += blockSize) {
      const m = Math.min(blockSize, n - i);
      for (let j = 0; j < m; j++) {
        li[j] = to16(l[i + j]);
        if (r) ri[j] = to16(r[i + j]);
      }
      const out = enc.encodeBuffer(li.subarray(0, m), r ? ri.subarray(0, m) : li.subarray(0, m));
      if (out.length) chunks.push(new Uint8Array(out));
      if ((i / blockSize) % 64 === 0) {
        setStatus(`Encoding MP3… ${Math.round((i / n) * 100)}%`);
        await tick();
      }
    }
    const end = enc.flush();
    if (end.length) chunks.push(new Uint8Array(end));
    const saved = await saveBlob(new Blob(chunks, { type: 'audio/mpeg' }), `${baseName()}.mp3`);
    if (saved === 'download') setStatus('MP3 saved to your downloads.');
  } catch (e) {
    setStatus('MP3 export failed: ' + e.message, true);
  } finally {
    updateTransportEnabled();
  }
}

function pickVideoMime() {
  const candidates = [
    'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const m of candidates) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

function drawExportFrame(g, t, dur) {
  const w = 1280, h = 720;
  g.fillStyle = '#101216';
  g.fillRect(0, 0, w, h);
  const stageSize = 560;
  const sx = (w - stageSize) / 2, sy = 40;
  g.strokeStyle = '#262c37';
  g.lineWidth = 1;
  for (let i = 1; i < 8; i++) {
    g.beginPath();
    g.moveTo(sx + (i / 8) * stageSize, sy);
    g.lineTo(sx + (i / 8) * stageSize, sy + stageSize);
    g.stroke();
    g.beginPath();
    g.moveTo(sx, sy + (i / 8) * stageSize);
    g.lineTo(sx + stageSize, sy + (i / 8) * stageSize);
    g.stroke();
  }
  g.strokeRect(sx, sy, stageSize, stageSize);
  const toPx = (x, y) => [sx + ((x + 1) / 2) * stageSize, sy + ((y + 1) / 2) * stageSize];
  const p = posAt(t);
  const [lx, ly] = toPx(state.listenerPos.x, state.listenerPos.y);
  const [px, py] = toPx(p.x, p.y);
  g.strokeStyle = 'rgba(122,167,255,0.25)';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(lx, ly);
  g.lineTo(px, py);
  g.stroke();
  g.strokeStyle = '#7aa7ff';
  g.lineWidth = 3;
  g.beginPath();
  g.arc(lx, ly, 18, 0, Math.PI * 2);
  g.stroke();
  g.fillStyle = '#7aa7ff';
  g.beginPath();
  g.arc(px, py, 16, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#98a0ad';
  g.font = '18px system-ui, sans-serif';
  g.textAlign = 'center';
  g.fillText('You', lx, ly + 44);
  g.fillText('Sound', px, py + 44);
  const waveY = 640, waveH = 50, waveX = 60, waveW = w - 120;
  if (peaks) {
    const barW = Math.max(1, Math.floor(waveW / peaks.buckets));
    for (let b = 0; b < peaks.buckets; b++) {
      const x = waveX + (b / peaks.buckets) * waveW;
      const amp = Math.max(Math.abs(peaks.min[b]), Math.abs(peaks.max[b]));
      const bh = Math.max(1, amp * waveH);
      g.fillStyle = x - waveX <= (t / dur) * waveW ? 'rgba(122,167,255,0.85)' : 'rgba(152,160,173,0.3)';
      g.fillRect(x, waveY + waveH / 2 - bh / 2, barW, bh);
    }
  }
  for (const kf of state.keyframes) {
    const x = waveX + (kf.t / dur) * waveW;
    g.save();
    g.translate(x, waveY + waveH / 2);
    g.rotate(Math.PI / 4);
    g.fillStyle = '#7aa7ff';
    g.fillRect(-5, -5, 10, 10);
    g.restore();
  }
  g.fillStyle = '#e7eaf0';
  g.font = '22px system-ui, sans-serif';
  g.textAlign = 'right';
  g.fillText(`${fmt(t)} / ${fmt(dur)}`, w - 60, 48);
  g.textAlign = 'left';
  g.fillText(baseName(), 60, 48);
}

async function exportVideo() {
  if (!state.buffer) return;
  const mime = pickVideoMime();
  if (!mime) {
    setStatus('This browser cannot record video. Try Chrome or Safari.', true);
    return;
  }
  let rec = null;
  try {
    $('exportVideoBtn').disabled = true;
    setStatus('Rendering audio…');
    const rendered = await renderSpatial();
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext('2d');
    const stream = canvas.captureStream(30);
    const ctx = await getCtx();
    const dest = ctx.createMediaStreamDestination();
    stream.addTrack(dest.stream.getAudioTracks()[0]);
    rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6000000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((res) => { rec.onstop = res; });
    const src = ctx.createBufferSource();
    src.buffer = rendered;
    src.connect(dest);
    src.connect(ctx.destination);
    drawExportFrame(g, 0, rendered.duration);
    rec.start(250);
    src.start();
    const t0 = ctx.currentTime;
    setStatus(`Recording video in real time (${fmt(rendered.duration)}). Keep this tab visible.`);
    await new Promise((res) => {
      const loop = () => {
        const t = ctx.currentTime - t0;
        drawExportFrame(g, Math.min(t, rendered.duration), rendered.duration);
        if (t < rendered.duration + 0.1 && src.buffer) requestAnimationFrame(loop);
        else res();
      };
      requestAnimationFrame(loop);
    });
    await new Promise((r) => setTimeout(r, 350));
    rec.stop();
    await stopped;
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const saved = await saveBlob(new Blob(chunks, { type: mime.split(';')[0] }), `${baseName()}.${ext}`);
    if (saved === 'download') {
      setStatus(ext === 'mp4' ? 'MP4 video saved.' : 'Video saved as WebM (this browser cannot record MP4).');
    }
  } catch (e) {
    if (rec && rec.state !== 'inactive') rec.stop();
    setStatus('Video export failed: ' + e.message, true);
  } finally {
    updateTransportEnabled();
  }
}

const presets = {
  clean: { echo: 0, drive: 0, quality: 100 },
  radio: { echo: 10, drive: 15, quality: 30, near: true },
  hall: { echo: 80, drive: 0, quality: 100, far: true },
  passing: { echo: 30, drive: 8, quality: 100, sweep: true },
};

function applyPreset(name) {
  const p = presets[name];
  if (!p) return;
  state.echo = p.echo;
  state.drive = p.drive;
  state.quality = p.quality;
  $('echoSlider').value = p.echo;
  $('driveSlider').value = p.drive;
  $('qualitySlider').value = p.quality;
  $('echoVal').textContent = p.echo;
  $('driveVal').textContent = p.drive;
  $('qualityVal').textContent = p.quality;
  if (p.near) {
    state.srcPos = {
      x: clamp(state.listenerPos.x + 0.12, -1, 1),
      y: clamp(state.listenerPos.y + 0.1, -1, 1),
    };
    state.keyframes = [];
  }
  if (p.far) {
    state.srcPos = { x: 0.85, y: -0.85 };
    state.keyframes = [];
  }
  if (p.sweep && state.buffer) {
    state.keyframes = [
      { t: 0, x: -0.9, y: -0.3 },
      { t: state.duration, x: 0.9, y: -0.3 },
    ];
    state.srcPos = { x: -0.9, y: -0.3 };
  }
  positionDots();
  renderKeyframes();
  rebuildIfPlaying();
}

function bindSlider(id, valId, key, applyLive) {
  const slider = $(id);
  slider.addEventListener('input', () => {
    state[key] = Number(slider.value);
    $(valId).textContent = slider.value;
    if (applyLive && current) applyLive();
  });
  slider.addEventListener('change', () => rebuildIfPlaying());
}

timeline.addEventListener('pointerdown', (e) => {
  if (!state.buffer || e.target.closest('.kf-diamond')) return;
  e.preventDefault();
  timeline.setPointerCapture(e.pointerId);
  const rect = timeline.getBoundingClientRect();
  const seekFromEvent = (ev) => {
    const t = clamp(((ev.clientX - rect.left) / rect.width) * state.duration, 0, state.duration);
    state.offset = t;
    updatePlayhead(t);
  };
  const up = async () => {
    timeline.removeEventListener('pointermove', seekFromEvent);
    timeline.removeEventListener('pointerup', up);
    timeline.removeEventListener('pointercancel', up);
    state.selectedKf = -1;
    renderKeyframes();
    if (state.playing) await buildAndStart(state.offset);
  };
  timeline.addEventListener('pointermove', seekFromEvent);
  timeline.addEventListener('pointerup', up);
  timeline.addEventListener('pointercancel', up);
  seekFromEvent(e);
});

$('playBtn').addEventListener('click', togglePlay);
$('addKfBtn').addEventListener('click', addKeyframe);
$('delKfBtn').addEventListener('click', () => {
  if (state.selectedKf < 0) return;
  state.keyframes.splice(state.selectedKf, 1);
  state.selectedKf = -1;
  renderKeyframes();
  positionDots();
  rebuildIfPlaying();
});
$('clearKfBtn').addEventListener('click', () => {
  state.keyframes = [];
  state.selectedKf = -1;
  renderKeyframes();
  positionDots();
  rebuildIfPlaying();
});
$('exportMp3Btn').addEventListener('click', exportMp3);
$('exportVideoBtn').addEventListener('click', exportVideo);
$('openBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  if (e.target.files[0]) loadFile(e.target.files[0]);
  e.target.value = '';
});

document.querySelectorAll('.preset').forEach((btn) => {
  btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
});

bindSlider('volumeSlider', 'volumeVal', 'volume', () => {
  if (current) current.nodes.master.gain.value = state.volume / 100;
});
bindSlider('echoSlider', 'echoVal', 'echo');
bindSlider('driveSlider', 'driveVal', 'drive');
bindSlider('qualitySlider', 'qualityVal', 'quality');

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
  if (e.code === 'Space' && state.buffer) {
    e.preventDefault();
    togglePlay();
  }
  if (e.code === 'ArrowRight' && state.buffer) seekTo(state.offset + 5);
  if (e.code === 'ArrowLeft' && state.buffer) seekTo(state.offset - 5);
});

window.addEventListener('resize', resizeWaveCanvas);

makeDraggable(sourceDot, true);
makeDraggable(listenerDot, false);
positionDots();
resizeWaveCanvas();
