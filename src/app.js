'use strict';

const M_PER_UNIT = 4.5;
const KF_SNAP = 0.35;
const MAX_SOURCES = 6;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = (t) => {
  const s = Math.max(0, Math.floor(t || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const $ = (id) => document.getElementById(id);

const EFFECT_DEFS = [
  { id: 'reverb', name: 'Reverb', knobs: [{ k: 'amount', label: 'Amount', min: 0, max: 100, step: 1, def: 30 }] },
  { id: 'echo', name: 'Echo', knobs: [
    { k: 'amount', label: 'Amount', min: 0, max: 100, step: 1, def: 35 },
    { k: 'time', label: 'Time', min: 0.05, max: 0.9, step: 0.05, def: 0.3 },
  ] },
  { id: 'chorus', name: 'Chorus', knobs: [
    { k: 'mix', label: 'Mix', min: 0, max: 100, step: 1, def: 40 },
    { k: 'rate', label: 'Rate', min: 0.1, max: 3, step: 0.1, def: 0.6 },
  ] },
  { id: 'flanger', name: 'Flanger', knobs: [{ k: 'mix', label: 'Mix', min: 0, max: 100, step: 1, def: 50 }] },
  { id: 'phaser', name: 'Phaser', knobs: [{ k: 'rate', label: 'Rate', min: 0.2, max: 4, step: 0.1, def: 1 }] },
  { id: 'tremolo', name: 'Tremolo', knobs: [
    { k: 'rate', label: 'Rate', min: 0.5, max: 12, step: 0.5, def: 5 },
    { k: 'depth', label: 'Depth', min: 0, max: 100, step: 1, def: 50 },
  ] },
  { id: 'distortion', name: 'Distortion', knobs: [{ k: 'drive', label: 'Drive', min: 0, max: 100, step: 1, def: 30 }] },
  { id: 'bitcrush', name: 'Bitcrush', knobs: [{ k: 'bits', label: 'Bits', min: 4, max: 16, step: 1, def: 8 }] },
  { id: 'telephone', name: 'Telephone', knobs: [{ k: 'mix', label: 'Mix', min: 0, max: 100, step: 1, def: 80 }] },
  { id: 'muffle', name: 'Muffle', knobs: [{ k: 'cutoff', label: 'Cutoff', min: 300, max: 8000, step: 50, def: 1200 }] },
  { id: 'bass', name: 'Bass', knobs: [{ k: 'gain', label: 'Gain', min: -12, max: 12, step: 1, def: 6 }] },
  { id: 'treble', name: 'Treble', knobs: [{ k: 'gain', label: 'Gain', min: -12, max: 12, step: 1, def: -4 }] },
  { id: 'compressor', name: 'Compressor', knobs: [] },
  { id: 'hiss', name: 'Hiss', knobs: [{ k: 'level', label: 'Level', min: 0, max: 100, step: 1, def: 30 }] },
  { id: 'rotate', name: 'Rotate 8D', knobs: [{ k: 'rate', label: 'Rate', min: 0.1, max: 2, step: 0.1, def: 0.3 }] },
];

const state = {
  buffer: null,
  fileName: '',
  duration: 0,
  listener: { x: 0, y: 0 },
  sources: [],
  selectedId: null,
  walls: [],
  drawMode: false,
  masterVolume: 90,
  playing: false,
  offset: 0,
  effects: {},
  selectedKf: -1,
};

EFFECT_DEFS.forEach((d) => {
  state.effects[d.id] = { on: false };
  d.knobs.forEach((knob) => { state.effects[d.id][knob.k] = knob.def; });
});

let audioCtx = null;
let current = null;
let rafId = 0;
let peaks = null;
let playheadTime = 0;
let nextSourceId = 1;

const stage = $('stage');
const listenerDot = $('listenerDot');
const statusEl = $('status');
const timeline = $('timeline');
const waveCanvas = $('waveCanvas');
const playhead = $('playhead');
const SVG_NS = 'http://www.w3.org/2000/svg';
const wallLines = $('wallLines');
const linkLines = $('linkLines');
const tempWall = $('tempWall');
const kfPath = $('kfPath');
const sourceDots = new Map();
const sourceLinkLines = new Map();

const setStatus = (msg, isError) => {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', !!isError);
};
const baseName = () => (state.fileName.replace(/\.[^.]+$/, '') || 'audio') + '-spatial';
const selectedSource = () => state.sources.find((s) => s.id === state.selectedId) || null;

function posAt(source, t) {
  const kfs = source.keyframes;
  if (!kfs.length) return { ...source.pos };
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

function wallCrossings(p, l) {
  let count = 0;
  for (const w of state.walls) {
    if (segmentsIntersect(p, l, { x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 })) count++;
  }
  return Math.min(count, 3);
}

function segmentsIntersect(a, b, c, d) {
  const o = (p, q, r) => {
    const v = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    if (Math.abs(v) < 1e-9) return 0;
    return v > 0 ? 1 : 2;
  };
  const onSeg = (p, q, r) =>
    r.x <= Math.max(p.x, q.x) && r.x >= Math.min(p.x, q.x) &&
    r.y <= Math.max(p.y, q.y) && r.y >= Math.min(p.y, q.y);
  const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSeg(a, b, c)) return true;
  if (o2 === 0 && onSeg(a, b, d)) return true;
  if (o3 === 0 && onSeg(c, d, a)) return true;
  if (o4 === 0 && onSeg(c, d, b)) return true;
  return false;
}

function rolloff(d) {
  return 1 / (1 + (d / 3) ** 2);
}
function distanceCutoff(d) {
  return Math.min(20000, 350 + 20650 * Math.exp(-d / 4));
}
function echoSendFor(d, occl) {
  const base = state.effects.echo.on ? (state.effects.echo.amount / 100) : 0;
  const distEcho = base * Math.min(d / 8, 1) ** 1.5 * 0.8;
  const wallEcho = Math.min(occl * 0.15, 0.45);
  return Math.min(distEcho + wallEcho, 0.9);
}

function softClipCurve(drive) {
  const n = 2048, curve = new Float32Array(n);
  const k = 1 + (drive / 100) * 9;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}

function quantCurve(bits) {
  const steps = 2 ** (bits - 1);
  const n = 2048, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x * steps) / steps;
  }
  return curve;
}

function makeReverbIR(ctx, seconds, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const ir = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / len) ** decay;
    }
  }
  return ir;
}

function makeNoiseBuffer(ctx) {
  const rate = ctx.sampleRate;
  const buf = ctx.createBuffer(1, rate * 2, rate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

function buildRack(ctx, t0) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  let prev = input;

  const fx = state.effects;

  if (fx.distortion.on) {
    const ws = ctx.createWaveShaper();
    ws.curve = softClipCurve(fx.distortion.drive);
    ws.oversample = '2x';
    const makeup = ctx.createGain();
    makeup.gain.value = 1 / (1 + (fx.distortion.drive / 100) * 1.5);
    prev.connect(ws);
    ws.connect(makeup);
    makeup.connect(output);
    prev = makeup;
  }

  if (fx.bitcrush.on) {
    const ws = ctx.createWaveShaper();
    ws.curve = quantCurve(fx.bitcrush.bits);
    prev.connect(ws);
    ws.connect(output);
    prev = ws;
  }

  if (fx.telephone.on) {
    const mix = fx.telephone.mix / 100;
    const dry = ctx.createGain();
    dry.gain.value = 1 - mix * 0.7;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 300;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 3400;
    const clip = ctx.createWaveShaper();
    clip.curve = softClipCurve(35);
    const wet = ctx.createGain();
    wet.gain.value = mix;
    prev.connect(dry);
    dry.connect(output);
    prev.connect(hp);
    hp.connect(lp);
    lp.connect(clip);
    clip.connect(wet);
    wet.connect(output);
  }

  if (fx.muffle.on) {
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = fx.muffle.cutoff;
    lp.Q.value = 0.4;
    prev.connect(lp);
    lp.connect(output);
    prev = lp;
  }

  if (fx.bass.on) {
    const sh = ctx.createBiquadFilter();
    sh.type = 'lowshelf';
    sh.frequency.value = 180;
    sh.gain.value = fx.bass.gain;
    prev.connect(sh);
    sh.connect(output);
    prev = sh;
  }

  if (fx.treble.on) {
    const sh = ctx.createBiquadFilter();
    sh.type = 'highshelf';
    sh.frequency.value = 3500;
    sh.gain.value = fx.treble.gain;
    prev.connect(sh);
    sh.connect(output);
    prev = sh;
  }

  if (fx.chorus.on) {
    const mix = fx.chorus.mix / 100;
    const dry = ctx.createGain();
    dry.gain.value = 1 - mix * 0.5;
    const delay = ctx.createDelay(0.1);
    delay.delayTime.value = 0.025;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = fx.chorus.rate;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.008;
    lfo.connect(lfoGain);
    lfoGain.connect(delay.delayTime);
    lfo.start(t0);
    const wet = ctx.createGain();
    wet.gain.value = mix * 0.7;
    prev.connect(dry);
    dry.connect(output);
    prev.connect(delay);
    delay.connect(wet);
    wet.connect(output);
  }

  if (fx.flanger.on) {
    const mix = fx.flanger.mix / 100;
    const delay = ctx.createDelay(0.05);
    delay.delayTime.value = 0.005;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.35;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.003;
    lfo.connect(lfoGain);
    lfoGain.connect(delay.delayTime);
    lfo.start(t0);
    const fb = ctx.createGain();
    fb.gain.value = 0.35;
    delay.connect(fb);
    fb.connect(delay);
    const wet = ctx.createGain();
    wet.gain.value = mix * 0.6;
    prev.connect(delay);
    delay.connect(wet);
    wet.connect(output);
  }

  if (fx.phaser.on) {
    const lfo = ctx.createOscillator();
    lfo.frequency.value = fx.phaser.rate;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 700;
    lfo.connect(lfoGain);
    lfo.start(t0);
    let node = null;
    for (let i = 0; i < 4; i++) {
      const ap = ctx.createBiquadFilter();
      ap.type = 'allpass';
      ap.frequency.value = 400;
      lfoGain.connect(ap.frequency);
      if (node) node.connect(ap);
      else prev.connect(ap);
      node = ap;
    }
    node.connect(output);
    prev = node;
  }

  if (fx.tremolo.on) {
    const depth = fx.tremolo.depth / 100;
    const g = ctx.createGain();
    g.gain.value = 1 - depth / 2;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = fx.tremolo.rate;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = depth / 2;
    lfo.connect(lfoGain);
    lfoGain.connect(g.gain);
    lfo.start(t0);
    prev.connect(g);
    g.connect(output);
    prev = g;
  }

  if (fx.compressor.on) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 20;
    comp.ratio.value = 3;
    comp.attack.value = 0.01;
    comp.release.value = 0.2;
    prev.connect(comp);
    comp.connect(output);
    prev = comp;
  }

  if (fx.reverb.on) {
    const mix = fx.reverb.amount / 100;
    const dry = ctx.createGain();
    dry.gain.value = 1 - mix * 0.4;
    const conv = ctx.createConvolver();
    conv.buffer = makeReverbIR(ctx, 1.8, 2.5);
    const wet = ctx.createGain();
    wet.gain.value = mix * 0.9;
    prev.connect(dry);
    dry.connect(output);
    prev.connect(conv);
    conv.connect(wet);
    wet.connect(output);
  }

  prev.connect(output);
  return { input, output };
}

function buildGraph(ctx, t0) {
  const fx = state.effects;
  const bus = ctx.createGain();

  const echoBus = ctx.createGain();
  const echoDelay = ctx.createDelay(1);
  echoDelay.delayTime.value = fx.echo.time;
  const echoLP = ctx.createBiquadFilter();
  echoLP.type = 'lowpass';
  echoLP.frequency.value = 2800;
  const echoFB = ctx.createGain();
  echoFB.gain.value = 0.45;
  echoBus.connect(echoDelay);
  echoDelay.connect(echoLP);
  echoLP.connect(echoFB);
  echoFB.connect(echoDelay);
  echoDelay.connect(bus);

  const rack = buildRack(ctx, t0);
  bus.connect(rack.input);

  const master = ctx.createGain();
  master.gain.value = state.masterVolume / 100;
  rack.output.connect(master);

  if (fx.rotate.on) {
    const sp = ctx.createStereoPanner();
    const lfo = ctx.createOscillator();
    lfo.frequency.value = fx.rotate.rate;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.9;
    lfo.connect(lfoGain);
    lfoGain.connect(sp.pan);
    lfo.start(t0);
    master.connect(sp);
    sp.connect(ctx.destination);
  } else {
    master.connect(ctx.destination);
  }

  if (fx.hiss.on) {
    const noise = ctx.createBufferSource();
    noise.buffer = makeNoiseBuffer(ctx);
    noise.loop = true;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3000;
    const level = ctx.createGain();
    level.gain.value = (fx.hiss.level / 100) * 0.05;
    noise.connect(hp);
    hp.connect(level);
    level.connect(master);
    noise.start(t0);
  }

  const chains = state.sources.map((source) => {
    const srcGain = ctx.createGain();
    srcGain.gain.value = source.volume / 100;
    const distGain = ctx.createGain();
    const distLP = ctx.createBiquadFilter();
    distLP.type = 'lowpass';
    distLP.Q.value = 0.4;
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'linear';
    panner.refDistance = 1;
    panner.maxDistance = 10000;
    panner.rolloffFactor = 0;
    const echoSend = ctx.createGain();
    echoSend.gain.value = 0;
    srcGain.connect(distGain);
    distGain.connect(distLP);
    distLP.connect(panner);
    panner.connect(bus);
    distGain.connect(echoSend);
    echoSend.connect(echoBus);
    return { srcGain, distGain, distLP, panner, echoSend };
  });

  return { chains, master };
}

function applyAutomation(ctx, graph, baseTime, duration) {
  const n = Math.min(4000, Math.max(2, Math.round(duration / 0.05)));
  const dt = duration / n;
  const hasPos = !!(graph.chains[0] && graph.chains[0].panner.positionX);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i * dt;
    pts.push({
      t: baseTime + t,
      positions: state.sources.map((source) => posAt(source, t)),
    });
  }
  graph.chains.forEach((chain, si) => {
    const ramp = (param, values) => {
      param.setValueAtTime(values[0], pts[0].t);
      for (let i = 1; i < pts.length; i++) param.linearRampToValueAtTime(values[i], pts[i].t);
    };
    const gains = [], cutoffs = [], sends = [], xs = [], zs = [];
    for (const { positions } of pts) {
      const p = positions[si];
      const d = Math.hypot(p.x - state.listener.x, p.y - state.listener.y) * M_PER_UNIT;
      const occl = wallCrossings(p, state.listener);
      gains.push(rolloff(d) * 0.55 ** occl);
      cutoffs.push(clamp(distanceCutoff(d) * 0.55 ** occl, 300, 20000));
      sends.push(echoSendFor(d, occl));
      xs.push((p.x - state.listener.x) * M_PER_UNIT);
      zs.push((p.y - state.listener.y) * M_PER_UNIT);
    }
    ramp(chain.distGain.gain, gains);
    ramp(chain.distLP.frequency, cutoffs);
    ramp(chain.echoSend.gain, sends);
    if (hasPos) {
      ramp(chain.panner.positionX, xs);
      ramp(chain.panner.positionZ, zs);
    } else {
      for (let i = 0; i < pts.length; i++) {
        chain.panner.setPosition(xs[i], 0, zs[i]);
      }
    }
  });
}

async function getCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
  return audioCtx;
}

function stopSources() {
  if (!current) return;
  current.srcs.forEach((src) => {
    src.onended = null;
    try { src.stop(); } catch {}
  });
  current = null;
}

async function buildAndStart(offset) {
  const ctx = await getCtx();
  stopSources();
  if (rafId) cancelAnimationFrame(rafId);
  const t0 = ctx.currentTime;
  const graph = buildGraph(ctx, t0);
  applyAutomation(ctx, graph, t0, state.duration);
  const srcs = graph.chains.map((chain) => {
    const src = ctx.createBufferSource();
    src.buffer = state.buffer;
    src.connect(chain.srcGain);
    src.start(t0, offset);
    return src;
  });
  srcs[0].onended = () => {
    if (current && current.srcs[0] === srcs[0]) {
      current = null;
      state.playing = false;
      state.offset = 0;
      updatePlayhead(0);
      updatePlayBtn();
    }
  };
  current = { graph, srcs, t0, offset };
  state.playing = true;
  state.offset = offset;
  updatePlayBtn();
  const loop = () => {
    if (!current) return;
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
    stopSources();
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
  state.offset = clamp(t, 0, state.duration || 0);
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
    setStatus('Loading');
    const ctx = await getCtx();
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    if (!isFinite(buf.duration) || buf.duration <= 0) throw new Error('empty');
    stopSources();
    if (rafId) cancelAnimationFrame(rafId);
    state.playing = false;
    state.buffer = buf;
    state.duration = buf.duration;
    state.offset = 0;
    state.fileName = file.name;
    state.selectedKf = -1;
    peaks = computePeaks(buf, 1200);
    $('fileName').textContent = file.name;
    updatePlayhead(0);
    resizeWaveCanvas();
    renderKeyframes();
    updateEnabled();
    setStatus('Ready');
  } catch (e) {
    setStatus('Could not decode this file. Try an MP3 or an MP4 with standard audio.', true);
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
  for (let b = 0; b < peaks.buckets; b++) {
    const x = (b / peaks.buckets) * w;
    const amp = Math.max(Math.abs(peaks.min[b]), Math.abs(peaks.max[b]));
    const bh = Math.max(1, amp * (h * 0.86));
    g.fillStyle = x <= playedX ? 'rgba(193,80,46,0.85)' : 'rgba(141,130,113,0.35)';
    g.fillRect(x, mid - bh / 2, 2, bh);
  }
}

function resizeWaveCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = timeline.getBoundingClientRect();
  waveCanvas.width = Math.max(1, Math.round(rect.width * dpr));
  waveCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  drawWave(state.duration ? playheadTime / state.duration : 0);
}

const toPct = (v) => ((v + 1) / 2) * 100;

function svgLine(parent, cls) {
  const line = document.createElementNS(SVG_NS, 'line');
  line.setAttribute('class', cls);
  parent.appendChild(line);
  return line;
}

function renderWalls() {
  while (wallLines.firstChild) wallLines.firstChild.remove();
  for (const w of state.walls) {
    const line = svgLine(wallLines, 'wall-line');
    line.setAttribute('x1', toPct(w.x1));
    line.setAttribute('y1', toPct(w.y1));
    line.setAttribute('x2', toPct(w.x2));
    line.setAttribute('y2', toPct(w.y2));
    line.addEventListener('click', () => {
      if (state.drawMode) return;
      state.walls = state.walls.filter((x) => x !== w);
      renderWalls();
      rebuildIfPlaying();
    });
  }
}

function renderKeyframes() {
  timeline.querySelectorAll('.kf-diamond').forEach((el) => el.remove());
  const src = selectedSource();
  const kfs = src ? src.keyframes : [];
  kfs.forEach((kf, i) => {
    const el = document.createElement('button');
    el.className = 'kf-diamond' + (i === state.selectedKf ? ' selected' : '');
    el.style.left = `${(kf.t / state.duration) * 100}%`;
    el.title = fmt(kf.t);
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      state.selectedKf = i;
      renderKeyframes();
      await seekTo(kf.t);
    });
    timeline.appendChild(el);
  });
  $('clearKfBtn').disabled = !kfs.length;
  $('delKfBtn').disabled = state.selectedKf < 0;
  updateKfPath();
}

function updateKfPath() {
  const src = selectedSource();
  const kfs = src ? src.keyframes : [];
  if (kfs.length >= 2) {
    kfPath.setAttribute('points', kfs.map((k) => `${toPct(k.x)},${toPct(k.y)}`).join(' '));
    kfPath.style.display = '';
  } else {
    kfPath.style.display = 'none';
  }
}

function renderDots() {
  const wanted = new Map(state.sources.map((s) => [s.id, s]));
  for (const [id, el] of sourceDots) {
    if (!wanted.has(id)) {
      el.remove();
      sourceDots.delete(id);
    }
  }
  for (const [id, el] of sourceLinkLines) {
    if (!wanted.has(id)) {
      el.remove();
      sourceLinkLines.delete(id);
    }
  }
  state.sources.forEach((source, i) => {
    let el = sourceDots.get(source.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'dot source';
      el.addEventListener('pointerdown', (e) => makeSourceDrag(e, source.id));
      stage.appendChild(el);
      sourceDots.set(source.id, el);
    }
    el.textContent = String(i + 1);
    el.classList.toggle('selected', source.id === state.selectedId);
    let line = sourceLinkLines.get(source.id);
    if (!line) {
      line = svgLine(linkLines, 'link-line');
      sourceLinkLines.set(source.id, line);
    }
  });
  positionDots();
}

function positionDots() {
  state.sources.forEach((source) => {
    const el = sourceDots.get(source.id);
    if (!el) return;
    const p = posAt(source, playheadTime);
    el.style.left = `${toPct(p.x)}%`;
    el.style.top = `${toPct(p.y)}%`;
    const line = sourceLinkLines.get(source.id);
    if (line) {
      line.setAttribute('x1', toPct(p.x));
      line.setAttribute('y1', toPct(p.y));
      line.setAttribute('x2', toPct(state.listener.x));
      line.setAttribute('y2', toPct(state.listener.y));
    }
  });
  listenerDot.style.left = `${toPct(state.listener.x)}%`;
  listenerDot.style.top = `${toPct(state.listener.y)}%`;
}

function updatePlayhead(t) {
  playheadTime = clamp(t, 0, state.duration || 0);
  const frac = state.duration ? playheadTime / state.duration : 0;
  playhead.style.left = `${frac * 100}%`;
  playhead.style.opacity = 1;
  $('timeLabel').textContent = `${fmt(playheadTime)} / ${fmt(state.duration)}`;
  drawWave(frac);
  positionDots();
}

function addSource() {
  if (state.sources.length >= MAX_SOURCES) return;
  const angle = (state.sources.length / MAX_SOURCES) * Math.PI * 2;
  const source = {
    id: nextSourceId++,
    name: `Source ${nextSourceId - 1}`,
    pos: { x: Math.cos(angle) * 0.5, y: Math.sin(angle) * 0.5 },
    keyframes: [],
    volume: 100,
  };
  state.sources.push(source);
  state.selectedId = source.id;
  renderChips();
  renderDots();
  renderKeyframes();
  renderSourcePanel();
  updateEnabled();
}

function removeSelectedSource() {
  if (state.sources.length <= 1) return;
  state.sources = state.sources.filter((s) => s.id !== state.selectedId);
  state.selectedId = state.sources[0].id;
  state.selectedKf = -1;
  renderChips();
  renderDots();
  renderKeyframes();
  renderSourcePanel();
  rebuildIfPlaying();
}

function renderChips() {
  const box = $('sourceChips');
  box.textContent = '';
  state.sources.forEach((source, i) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (source.id === state.selectedId ? ' active' : '');
    chip.textContent = `${i + 1}. ${source.name}`;
    chip.addEventListener('click', () => {
      state.selectedId = source.id;
      state.selectedKf = -1;
      renderChips();
      renderDots();
      renderKeyframes();
      renderSourcePanel();
    });
    box.appendChild(chip);
  });
  $('addSourceBtn').disabled = state.sources.length >= MAX_SOURCES || !state.buffer;
  $('removeSourceBtn').disabled = state.sources.length <= 1;
}

function renderSourcePanel() {
  const src = selectedSource();
  $('sourcePanel').style.display = src ? '' : 'none';
  if (!src) return;
  $('sourceName').textContent = src.name;
  $('srcVolSlider').value = src.volume;
  $('srcVolVal').textContent = src.volume;
}

function makeSourceDrag(e, id) {
  if (state.drawMode) return;
  e.preventDefault();
  state.selectedId = id;
  state.selectedKf = -1;
  renderChips();
  renderDots();
  renderKeyframes();
  renderSourcePanel();
  const el = sourceDots.get(id);
  el.setPointerCapture(e.pointerId);
  const rect = stage.getBoundingClientRect();
  const move = (ev) => {
    const x = clamp(((ev.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
    const y = clamp(((ev.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
    setSourcePos(id, x, y);
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    rebuildIfPlaying();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  move(e);
}

function setSourcePos(id, x, y) {
  const source = state.sources.find((s) => s.id === id);
  if (!source) return;
  if (!source.keyframes.length) {
    source.pos = { x, y };
  } else {
    const t = playheadTime;
    const idx = source.keyframes.findIndex((k) => Math.abs(k.t - t) <= KF_SNAP);
    if (idx >= 0) {
      source.keyframes[idx].x = x;
      source.keyframes[idx].y = y;
    } else {
      source.keyframes.push({ t, x, y });
      source.keyframes.sort((a, b) => a.t - b.t);
    }
    renderKeyframes();
  }
  positionDots();
}

function makeListenerDrag(e) {
  e.preventDefault();
  listenerDot.setPointerCapture(e.pointerId);
  const rect = stage.getBoundingClientRect();
  const move = (ev) => {
    state.listener = {
      x: clamp(((ev.clientX - rect.left) / rect.width) * 2 - 1, -1, 1),
      y: clamp(((ev.clientY - rect.top) / rect.height) * 2 - 1, -1, 1),
    };
    positionDots();
  };
  const up = () => {
    listenerDot.removeEventListener('pointermove', move);
    listenerDot.removeEventListener('pointerup', up);
    listenerDot.removeEventListener('pointercancel', up);
    rebuildIfPlaying();
  };
  listenerDot.addEventListener('pointermove', move);
  listenerDot.addEventListener('pointerup', up);
  listenerDot.addEventListener('pointercancel', up);
  move(e);
}

listenerDot.addEventListener('pointerdown', makeListenerDrag);

stage.addEventListener('pointerdown', (e) => {
  if (!state.drawMode || e.target.closest('.dot')) return;
  e.preventDefault();
  stage.setPointerCapture(e.pointerId);
  const rect = stage.getBoundingClientRect();
  const norm = (ev) => ({
    x: clamp(((ev.clientX - rect.left) / rect.width) * 2 - 1, -1, 1),
    y: clamp(((ev.clientY - rect.top) / rect.height) * 2 - 1, -1, 1),
  });
  const start = norm(e);
  const move = (ev) => {
    const p = norm(ev);
    tempWall.style.display = '';
    tempWall.setAttribute('x1', toPct(start.x));
    tempWall.setAttribute('y1', toPct(start.y));
    tempWall.setAttribute('x2', toPct(p.x));
    tempWall.setAttribute('y2', toPct(p.y));
  };
  const up = (ev) => {
    stage.removeEventListener('pointermove', move);
    stage.removeEventListener('pointerup', up);
    stage.removeEventListener('pointercancel', up);
    tempWall.style.display = 'none';
    const p = norm(ev);
    if (Math.hypot(p.x - start.x, p.y - start.y) > 0.08) {
      state.walls.push({ x1: start.x, y1: start.y, x2: p.x, y2: p.y });
      renderWalls();
      rebuildIfPlaying();
    }
  };
  stage.addEventListener('pointermove', move);
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
});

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

function updateEnabled() {
  const has = !!state.buffer;
  $('playBtn').disabled = !has;
  $('addKfBtn').disabled = !has;
  $('exportMp3Btn').disabled = !has;
  $('exportVideoBtn').disabled = !has || !window.MediaRecorder;
  $('addSourceBtn').disabled = !has || state.sources.length >= MAX_SOURCES;
  $('removeSourceBtn').disabled = state.sources.length <= 1;
}

function updatePlayBtn() {
  $('playBtn').textContent = state.playing ? 'Pause' : 'Play';
}

function addKeyframe() {
  const src = selectedSource();
  if (!src || !state.buffer) return;
  const p = src.keyframes.length ? posAt(src, playheadTime) : src.pos;
  src.keyframes.push({ t: playheadTime, x: p.x, y: p.y });
  src.keyframes.sort((a, b) => a.t - b.t);
  renderKeyframes();
  rebuildIfPlaying();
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
      setStatus(`Saved to Documents as ${name}`);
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
  const graph = buildGraph(oc, 0);
  applyAutomation(oc, graph, 0, state.duration);
  for (const chain of graph.chains) {
    const src = oc.createBufferSource();
    src.buffer = state.buffer;
    src.connect(chain.srcGain);
    src.start(0);
  }
  return oc.startRendering();
}

async function exportMp3() {
  if (!state.buffer || typeof lamejs === 'undefined') {
    setStatus('MP3 encoder not available', true);
    return;
  }
  try {
    $('exportMp3Btn').disabled = true;
    setStatus('Rendering');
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
        setStatus(`Encoding MP3 ${Math.round((i / n) * 100)}%`);
        await new Promise((res) => setTimeout(res, 0));
      }
    }
    const end = enc.flush();
    if (end.length) chunks.push(new Uint8Array(end));
    const saved = await saveBlob(new Blob(chunks, { type: 'audio/mpeg' }), `${baseName()}.mp3`);
    if (saved === 'download') setStatus('MP3 saved');
  } catch (e) {
    setStatus('MP3 export failed: ' + (e && e.message ? e.message : e), true);
  } finally {
    updateEnabled();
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
  g.fillStyle = '#f3ede1';
  g.fillRect(0, 0, w, h);
  const size = 560;
  const sx = (w - size) / 2, sy = 36;
  g.fillStyle = '#e9dfc9';
  g.fillRect(sx, sy, size, size);
  g.strokeStyle = '#d9cfba';
  g.lineWidth = 2;
  g.strokeRect(sx, sy, size, size);
  const toPx = (x, y) => [sx + toPct(x) / 100 * size, sy + toPct(y) / 100 * size];
  g.strokeStyle = '#4a4034';
  g.lineWidth = 5;
  g.lineCap = 'round';
  for (const wall of state.walls) {
    const [x1, y1] = toPx(wall.x1, wall.y1);
    const [x2, y2] = toPx(wall.x2, wall.y2);
    g.beginPath();
    g.moveTo(x1, y1);
    g.lineTo(x2, y2);
    g.stroke();
  }
  const [lx, ly] = toPx(state.listener.x, state.listener.y);
  g.strokeStyle = '#2b2419';
  g.lineWidth = 3;
  g.beginPath();
  g.arc(lx, ly, 14, 0, Math.PI * 2);
  g.stroke();
  g.fillStyle = '#2b2419';
  g.fillRect(lx - 1.5, ly - 26, 3, 8);
  state.sources.forEach((source, i) => {
    const p = posAt(source, t);
    const [px, py] = toPx(p.x, p.y);
    g.strokeStyle = 'rgba(74,64,52,0.25)';
    g.lineWidth = 1.5;
    g.setLineDash([4, 5]);
    g.beginPath();
    g.moveTo(px, py);
    g.lineTo(lx, ly);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#c1502e';
    g.beginPath();
    g.arc(px, py, 13, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#fffdf8';
    g.font = 'bold 13px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(i + 1), px, py + 1);
  });
  const waveY = 630, waveH = 56, waveX = 60, waveW = w - 120;
  if (peaks) {
    for (let b = 0; b < peaks.buckets; b++) {
      const x = waveX + (b / peaks.buckets) * waveW;
      const amp = Math.max(Math.abs(peaks.min[b]), Math.abs(peaks.max[b]));
      const bh = Math.max(1, amp * waveH);
      g.fillStyle = x - waveX <= (t / dur) * waveW ? 'rgba(193,80,46,0.85)' : 'rgba(141,130,113,0.35)';
      g.fillRect(x, waveY + waveH / 2 - bh / 2, 2, bh);
    }
  }
  g.fillStyle = '#2b2419';
  g.font = '22px system-ui, sans-serif';
  g.textAlign = 'right';
  g.fillText(`${fmt(t)} / ${fmt(dur)}`, w - 60, 52);
  g.textAlign = 'left';
  g.fillText(baseName(), 60, 52);
}

async function exportVideo() {
  if (!state.buffer) return;
  const mime = pickVideoMime();
  if (!mime) {
    setStatus('This browser cannot record video', true);
    return;
  }
  let rec = null;
  try {
    $('exportVideoBtn').disabled = true;
    setStatus('Rendering');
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
    setStatus(`Recording ${fmt(rendered.duration)} of video, keep this tab visible`);
    await new Promise((res) => {
      const loop = () => {
        const t = ctx.currentTime - t0;
        drawExportFrame(g, Math.min(t, rendered.duration), rendered.duration);
        if (t < rendered.duration + 0.1) requestAnimationFrame(loop);
        else res();
      };
      requestAnimationFrame(loop);
    });
    await new Promise((r) => setTimeout(r, 350));
    rec.stop();
    await stopped;
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const saved = await saveBlob(new Blob(chunks, { type: mime.split(';')[0] }), `${baseName()}.${ext}`);
    if (saved === 'download') setStatus(`Video saved as ${ext.toUpperCase()}`);
  } catch (e) {
    if (rec && rec.state !== 'inactive') rec.stop();
    setStatus('Video export failed: ' + (e && e.message ? e.message : e), true);
  } finally {
    updateEnabled();
  }
}

const PRESETS = {
  clean: { label: 'Clean', effects: {} },
  radio: {
    label: 'Game radio',
    effects: {
      telephone: { on: true, mix: 85 },
      bitcrush: { on: true, bits: 8 },
      hiss: { on: true, level: 45 },
      distortion: { on: true, drive: 20 },
    },
  },
  cave: {
    label: 'Cave',
    effects: {
      reverb: { on: true, amount: 70 },
      echo: { on: true, amount: 60, time: 0.4 },
    },
  },
  stadium: {
    label: 'Stadium',
    effects: {
      reverb: { on: true, amount: 85 },
      echo: { on: true, amount: 45, time: 0.5 },
      treble: { on: true, gain: 3 },
    },
  },
  tape: {
    label: 'Old tape',
    effects: {
      hiss: { on: true, level: 60 },
      bitcrush: { on: true, bits: 10 },
      bass: { on: true, gain: 5 },
      treble: { on: true, gain: -5 },
    },
  },
  underwater: {
    label: 'Underwater',
    effects: {
      muffle: { on: true, cutoff: 700 },
      reverb: { on: true, amount: 55 },
      chorus: { on: true, mix: 50, rate: 0.4 },
      bass: { on: true, gain: 6 },
      treble: { on: true, gain: -8 },
    },
  },
  passing: { label: 'Passing by', effects: { echo: { on: true, amount: 30, time: 0.25 } }, sweep: true },
};

function applyPreset(id) {
  const preset = PRESETS[id];
  if (!preset) return;
  EFFECT_DEFS.forEach((def) => {
    state.effects[def.id].on = false;
    def.knobs.forEach((knob) => { state.effects[def.id][knob.k] = knob.def; });
  });
  Object.entries(preset.effects || {}).forEach(([id, vals]) => {
    Object.assign(state.effects[id], vals);
  });
  renderEffects();
  if (preset.sweep && state.buffer) {
    const src = selectedSource();
    if (src) {
      src.keyframes = [
        { t: 0, x: -0.9, y: -0.2 },
        { t: state.duration, x: 0.9, y: -0.2 },
      ];
      src.pos = { x: -0.9, y: -0.2 };
      state.selectedKf = -1;
      renderKeyframes();
      positionDots();
    }
  }
  rebuildIfPlaying();
}

function renderEffects() {
  const list = $('effectList');
  list.textContent = '';
  EFFECT_DEFS.forEach((def) => {
    const fx = state.effects[def.id];
    const row = document.createElement('div');
    row.className = 'effect' + (fx.on ? ' on' : '');
    const head = document.createElement('div');
    head.className = 'effect-head';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'toggle';
    toggle.checked = fx.on;
    toggle.setAttribute('aria-label', def.name);
    toggle.addEventListener('change', async () => {
      fx.on = toggle.checked;
      row.classList.toggle('on', fx.on);
      await rebuildIfPlaying();
    });
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = def.name;
    head.appendChild(toggle);
    head.appendChild(name);
    row.appendChild(head);
    if (def.knobs.length) {
      const knobs = document.createElement('div');
      knobs.className = 'knobs';
      def.knobs.forEach((knob) => {
        const label = document.createElement('label');
        label.className = 'slider-row';
        const span = document.createElement('span');
        span.textContent = knob.label;
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = knob.min;
        slider.max = knob.max;
        slider.step = knob.step;
        slider.value = fx[knob.k];
        const val = document.createElement('span');
        val.className = 'val';
        val.textContent = fx[knob.k];
        slider.addEventListener('input', () => {
          fx[knob.k] = Number(slider.value);
          val.textContent = slider.value;
        });
        slider.addEventListener('change', () => rebuildIfPlaying());
        label.appendChild(span);
        label.appendChild(slider);
        label.appendChild(val);
        knobs.appendChild(label);
      });
      row.appendChild(knobs);
    }
    list.appendChild(row);
  });
}

function bindSlider(id, valId, get, set) {
  const slider = $(id);
  slider.value = get();
  $(valId).textContent = get();
  slider.addEventListener('input', () => {
    set(Number(slider.value));
    $(valId).textContent = slider.value;
  });
}

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
  if (e.code === 'Space' && state.buffer) {
    e.preventDefault();
    togglePlay();
  }
  if (e.code === 'ArrowRight' && state.buffer) seekTo(playheadTime + 5);
  if (e.code === 'ArrowLeft' && state.buffer) seekTo(playheadTime - 5);
});

$('playBtn').addEventListener('click', togglePlay);
$('addKfBtn').addEventListener('click', addKeyframe);
$('delKfBtn').addEventListener('click', () => {
  const src = selectedSource();
  if (!src || state.selectedKf < 0) return;
  src.keyframes.splice(state.selectedKf, 1);
  state.selectedKf = -1;
  renderKeyframes();
  positionDots();
  rebuildIfPlaying();
});
$('clearKfBtn').addEventListener('click', () => {
  const src = selectedSource();
  if (!src) return;
  src.keyframes = [];
  state.selectedKf = -1;
  renderKeyframes();
  positionDots();
  rebuildIfPlaying();
});
$('addSourceBtn').addEventListener('click', addSource);
$('removeSourceBtn').addEventListener('click', removeSelectedSource);
$('wallBtn').addEventListener('click', () => {
  state.drawMode = !state.drawMode;
  $('wallBtn').classList.toggle('active', state.drawMode);
  stage.classList.toggle('drawing', state.drawMode);
  setStatus(state.drawMode ? 'Drag on the stage to draw a wall' : '');
});
$('clearWallsBtn').addEventListener('click', () => {
  state.walls = [];
  renderWalls();
  rebuildIfPlaying();
});
$('exportMp3Btn').addEventListener('click', exportMp3);
$('exportVideoBtn').addEventListener('click', exportVideo);
$('openBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  if (e.target.files[0]) loadFile(e.target.files[0]);
  e.target.value = '';
});
Object.keys(PRESETS).forEach((id) => {
  const chip = document.createElement('button');
  chip.className = 'chip';
  chip.textContent = PRESETS[id].label;
  chip.addEventListener('click', () => applyPreset(id));
  $('presetChips').appendChild(chip);
});
bindSlider('srcVolSlider', 'srcVolVal',
  () => (selectedSource() ? selectedSource().volume : 100),
  (v) => {
    const src = selectedSource();
    if (!src) return;
    src.volume = v;
    if (current) {
      const idx = state.sources.indexOf(src);
      if (current.graph.chains[idx]) current.graph.chains[idx].srcGain.gain.value = v / 100;
    }
  });
bindSlider('masterVolSlider', 'masterVolVal',
  () => state.masterVolume,
  (v) => {
    state.masterVolume = v;
    if (current) current.graph.master.gain.value = v / 100;
  });

window.addEventListener('resize', resizeWaveCanvas);

addSource();
renderEffects();
renderWalls();
updatePlayhead(0);
resizeWaveCanvas();
updateEnabled();
