class PocketProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samplePos = 0;
    this.perf = {
      chords: [],
      instrument: 0,
      mode: "Chord",
      bpm: 120,
      volume: 0.82,
      attack: 0.22,
      release: 0.36,
      cutoff: 0.78,
      reverbMix: 0.46,
      reverbOn: true,
      chorusMix: 0.42,
      chorusOn: true,
      delayMix: 0,
      delayVariant: 0,
      strumGap: 80,
      arpPattern: "UP",
      arpPerBeat: 2,
      bars: 4,
    };
    this.voices = Array.from({ length: 48 }, () => this.makeVoice());
    this.slots = Array.from({ length: 7 }, () => ({
      gesture: -1,
      start: 0,
      count: 0,
      notes: new Int16Array(8),
      roles: new Int8Array(8),
    }));
    this.desired = Array.from({ length: 7 }, () => new Int16Array(8));
    this.desiredCount = new Int16Array(7);
    this.saw = new Float32Array(2048);
    let peak = 0;
    for (let i = 0; i < 2048; i++) {
      let s = 0;
      for (let h = 1; h <= 32; h++) s += Math.sin((2 * Math.PI * h * i) / 2048) / h;
      this.saw[i] = s;
      peak = Math.max(peak, Math.abs(s));
    }
    for (let i = 0; i < 2048; i++) this.saw[i] *= 0.85 / peak;
    this.rng = 0x1234567;
    this.smoothedVol = 0.82;
    this.smoothedCut = 4000;
    this.dcInL = 0;
    this.dcInR = 0;
    this.dcOutL = 0;
    this.dcOutR = 0;
    this.fx = this.makeFx();
    this.loop = this.makeLooper();
    this.statusTick = 0;
    this.port.onmessage = (event) => this.onMessage(event.data);
  }

  makeVoice() {
    return {
      alive: false,
      stage: 0,
      button: -1,
      midi: 0,
      role: 1,
      legato: false,
      env: 0,
      gain: 0.12,
      freq: 440,
      p: [0, 0, 0, 0],
      mod: 0,
      mod2: 0,
      modEnv: 1,
      bark: 1,
      click: 1,
      lfo: 0,
      vibe: 0,
      lpL: 0,
      lpR: 0,
      ks: new Float32Array(2048),
      ksLen: 32,
      ksPos: 0,
      ksReady: false,
    };
  }

  makeFx() {
    const sr = sampleRate;
    const scale = (n) => Math.max(8, Math.floor(n * (sr / 44100)));
    const comb = (n) => ({ buf: new Float32Array(scale(n)), i: 0, store: 0 });
    const tunings = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
    const ap = (n) => ({ buf: new Float32Array(scale(n)), i: 0 });
    return {
      combL: tunings.map((n) => comb(n)),
      combR: tunings.map((n) => comb(n + 23)),
      allL: [ap(225), ap(556), ap(441)],
      allR: [ap(341), ap(441), ap(613)],
      pre: new Float32Array(Math.max(8, Math.floor(sr * 0.02))),
      prePos: 0,
      chorus: new Float32Array(Math.max(32, Math.floor(sr * 0.05))),
      cw: 0,
      c1: 0,
      c2: 0.3,
      mixR: 0,
      mixC: 0,
      mixD: 0,
      delayL: new Float32Array(Math.floor(sr * 2)),
      delayR: new Float32Array(Math.floor(sr * 2)),
      dw: 0,
      dSamples: 1000,
    };
  }

  makeLooper() {
    const max = Math.floor(sampleRate * 8);
    return {
      max,
      tracks: Array.from({ length: 6 }, () => new Float32Array(max * 2)),
      has: [false, false, false, false, false, false],
      loopFrames: 0,
      pos: 0,
      playing: false,
      framesPerBeat: 0,
      hint: "Center records",
      rec: -1,
      arm: -1,
      recLeft: 0,
      countIn: 0,
      beatLen: 0,
      untilClick: 0,
      beats: 0,
      pendingBpm: 120,
      pendingBars: 4,
      pendingTrack: 0,
      clickEnv: 0,
      clickPhase: 0,
      clickFreq: 1400,
    };
  }

  onMessage(msg) {
    if (!msg) return;
    if (msg.type === "perf") this.perf = msg.perf;
    else if (msg.type === "click") this.loopClick();
    else if (msg.type === "arm") this.loopArm(msg.track | 0);
    else if (msg.type === "clear") this.loopClear(msg.track | 0);
  }

  rnd() {
    this.rng = (Math.imul(this.rng, 1664525) + 1013904223) | 0;
    return ((this.rng >>> 8) & 0xffff) / 65535;
  }

  wt(phase) {
    const x = (phase - Math.floor(phase)) * this.saw.length;
    const i0 = x | 0;
    const f = x - i0;
    const a = this.saw[i0 & 2047];
    const b = this.saw[(i0 + 1) & 2047];
    return a + (b - a) * f;
  }

  expo(norm, min, max) {
    const n = Math.max(0, Math.min(1, norm));
    return min * Math.pow(max / min, n);
  }

  process(_inputs, outputs) {
    const outL = outputs[0][0];
    const outR = outputs[0][1];
    const frames = outL.length;
    const p = this.perf;
    this.sync(p);
    const attackSec = this.expo(p.attack, 0.004, 1.6);
    const releaseSec = this.expo(p.release, 0.04, 4);
    const attackInc = 1 / Math.max(1, attackSec * sampleRate);
    const releaseInc = 1 / Math.max(1, releaseSec * sampleRate);
    const targetCut = this.expo(p.cutoff, 180, 14000);
    this.smoothedCut += (targetCut - this.smoothedCut) * 0.2;
    for (let i = 0; i < frames; i++) {
      let l = 0;
      let r = 0;
      for (const v of this.voices) {
        if (!v.alive) continue;
        const pair = this.tick(v, p.instrument, attackInc, releaseInc, this.smoothedCut);
        l += pair[0];
        r += pair[1];
      }
      const wet = this.fxSample(l, r, p);
      const looped = this.loopSample(wet[0], wet[1], p);
      this.smoothedVol += ((p.volume ?? 0.8) - this.smoothedVol) * 0.01;
      const g = this.smoothedVol * 1.05;
      outL[i] = this.dc(looped[0] * g, true);
      outR[i] = this.dc(looped[1] * g, false);
    }
    this.samplePos += frames;
    this.statusTick++;
    if (this.statusTick % 12 === 0) this.postStatus();
    return true;
  }

  dc(sample, left) {
    const prev = left ? this.dcInL : this.dcInR;
    const state = left ? this.dcOutL : this.dcOutR;
    const y = sample - prev + 0.995 * state;
    if (left) {
      this.dcInL = sample;
      this.dcOutL = y;
    } else {
      this.dcInR = sample;
      this.dcOutR = y;
    }
    const k = Math.max(-2.5, Math.min(2.5, y)) * 0.85;
    const k2 = k * k;
    return Math.max(-1, Math.min(1, (k * (27 + k2)) / (27 + 9 * k2)));
  }

  sync(p) {
    const present = [false, false, false, false, false, false, false];
    for (const chord of p.chords || []) {
      const b = chord.button;
      if (b < 0 || b > 6) continue;
      present[b] = true;
      const slot = this.slots[b];
      const count = Math.min(8, (chord.notes || []).length);
      let changed = slot.gesture !== chord.gesture || slot.count !== count;
      if (!changed) {
        for (let i = 0; i < count; i++) if (slot.notes[i] !== chord.notes[i]) changed = true;
      }
      if (changed) {
        if (slot.gesture !== chord.gesture) {
          this.releaseButton(b);
          slot.gesture = chord.gesture;
          slot.start = this.samplePos;
        }
        slot.count = count;
        for (let i = 0; i < count; i++) {
          slot.notes[i] = chord.notes[i];
          slot.roles[i] = chord.roles[i];
        }
      }
      this.fillDesired(slot, p);
      this.reconcile(b);
    }
    for (let b = 0; b < 7; b++) {
      if (!present[b] && this.slots[b].gesture !== -1) {
        this.slots[b].gesture = -1;
        this.slots[b].count = 0;
        this.desiredCount[b] = 0;
        this.releaseButton(b);
      }
    }
  }

  fillDesired(slot, p) {
    const b = this.slots.indexOf(slot);
    const dest = this.desired[b];
    const n = slot.count;
    if (p.instrument === 0) {
      const body = [];
      for (let i = 0; i < n; i++) if (slot.roles[i] === 1) body.push(slot.notes[i]);
      const tones = body.length ? body : Array.from(slot.notes.subarray(0, n));
      const pattern = tones.slice(0, 3);
      if (pattern.length) {
        const oct = Math.min(127, pattern[0] + 12);
        if (!pattern.includes(oct)) pattern.push(oct);
        const stepSamples = Math.max(1, Math.floor(0.03 * sampleRate));
        const step = Math.floor(this.samplePos / stepSamples);
        dest[0] = pattern[((step % pattern.length) + pattern.length) % pattern.length];
        this.desiredCount[b] = 1;
      } else this.desiredCount[b] = 0;
      return;
    }
    if (p.mode === "Strum") {
      const gap = Math.max(1, Math.floor((p.strumGap / 1000) * sampleRate));
      const elapsed = Math.max(0, this.samplePos - slot.start);
      const audible = Math.max(0, Math.min(n, 1 + Math.floor(elapsed / gap)));
      for (let i = 0; i < audible; i++) dest[i] = slot.notes[i];
      this.desiredCount[b] = audible;
      return;
    }
    if (p.mode === "Arpeggio") {
      let body = 0;
      let bass = -1;
      for (let i = 0; i < n; i++) {
        if (slot.roles[i] === 0) bass = slot.notes[i];
        else if (slot.roles[i] === 1) body++;
      }
      let w = 0;
      if (bass >= 0) dest[w++] = bass;
      if (body > 0) {
        const stepSamples = Math.max(1, Math.floor((60 / Math.max(40, p.bpm)) * sampleRate / p.arpPerBeat));
        const step = Math.floor(this.samplePos / stepSamples);
        const idx = this.arpIndex(step, body, p.arpPattern);
        const within = this.samplePos % stepSamples;
        if (within < stepSamples * 0.58) dest[w++] = this.bodyAt(slot, idx);
      }
      this.desiredCount[b] = w;
      return;
    }
    for (let i = 0; i < n; i++) dest[i] = slot.notes[i];
    this.desiredCount[b] = n;
  }

  arpIndex(step, count, pattern) {
    if (count <= 1) return 0;
    const s = step > 0 ? step : 0;
    if (pattern === "DOWN") return count - 1 - (s % count);
    if (pattern === "UPDOWN") {
      const cycle = count * 2 - 2;
      const i = s % cycle;
      return i < count ? i : cycle - i;
    }
    return s % count;
  }

  bodyAt(slot, bodyIndex) {
    let seen = 0;
    for (let i = 0; i < slot.count; i++) {
      if (slot.roles[i] !== 1) continue;
      if (seen === bodyIndex) return slot.notes[i];
      seen++;
    }
    return slot.notes[0];
  }

  reconcile(button) {
    const count = this.desiredCount[button];
    const notes = this.desired[button];
    if (this.perf.instrument === 0 && count === 1) {
      const target = notes[0];
      let kept = false;
      for (const v of this.voices) {
        if (!v.alive || v.button !== button || v.stage === 3) continue;
        if (!kept) {
          if (v.midi !== target) {
            v.midi = target;
            v.freq = 440 * Math.pow(2, (target - 69) / 12);
          }
          kept = true;
        } else v.stage = 3;
      }
      if (!kept) this.noteOn(button, target, 1, false);
      return;
    }
    let already = false;
    for (const v of this.voices) {
      if (!v.alive || v.button !== button || v.stage === 3) continue;
      already = true;
      let found = false;
      for (let i = 0; i < count; i++) if (notes[i] === v.midi) found = true;
      if (!found) v.stage = 3;
    }
    for (let i = 0; i < count; i++) {
      const midi = notes[i];
      let present = false;
      for (const v of this.voices) {
        if (v.alive && v.button === button && v.midi === midi && v.stage !== 3) present = true;
      }
      if (!present) this.noteOn(button, midi, this.roleFor(button, midi), already);
    }
  }

  roleFor(button, midi) {
    const slot = this.slots[button];
    for (let i = 0; i < slot.count; i++) if (slot.notes[i] === midi) return slot.roles[i];
    return 1;
  }

  releaseButton(button) {
    for (const v of this.voices) {
      if (v.alive && v.button === button && v.stage !== 3) v.stage = 3;
    }
  }

  noteOn(button, midi, role, legato) {
    let voice = this.voices.find((v) => !v.alive);
    if (!voice) voice = this.voices.find((v) => v.button === button && v.stage === 3);
    if (!voice) voice = this.voices.reduce((a, b) => (a.env < b.env ? a : b));
    voice.alive = true;
    voice.stage = 0;
    voice.env = 0;
    voice.button = button;
    voice.midi = midi;
    voice.role = role;
    voice.legato = legato;
    voice.freq = 440 * Math.pow(2, (midi - 69) / 12);
    voice.p = [this.rnd() * 0.02, this.rnd(), this.rnd(), this.rnd()];
    voice.mod = 0;
    voice.mod2 = 0;
    voice.modEnv = 1;
    voice.bark = 1;
    voice.click = 1;
    voice.lfo = this.rnd();
    voice.vibe = this.rnd();
    voice.lpL = 0;
    voice.lpR = 0;
    voice.ksReady = false;
    voice.gain = role === 0 ? 0.2 : role === 2 ? 0.07 : 0.12;
  }

  tick(v, inst, attackInc, releaseInc, cutoff) {
    const chip = inst === 0;
    const attackScale = chip ? 1 : v.legato ? 4 : inst === 3 ? 0.38 : inst === 2 ? 1 : 2.8;
    const rise = chip ? 1 / (0.0015 * sampleRate) : attackInc * attackScale;
    const fall = chip ? 1 / (0.045 * sampleRate) : releaseInc;
    if (v.stage === 0) {
      v.env += rise;
      if (v.env >= 1) {
        v.env = 1;
        v.stage = 1;
      }
    } else if (v.stage === 1) {
      const sus = this.sustain(inst);
      v.env += (sus - v.env) * this.decay(inst);
      if (Math.abs(v.env - sus) < 0.004) {
        v.env = sus;
        v.stage = 2;
      }
    } else if (v.stage === 2) v.env = this.sustain(inst);
    else {
      v.env -= fall;
      if (v.env <= 0) {
        v.env = 0;
        v.alive = false;
        return [0, 0];
      }
    }
    if (inst === 4 && !v.ksReady) this.prepHarp(v);
    const pair = this.render(v, inst);
    const bright = chip ? 4 : v.role === 0 ? 0.45 : v.role === 2 ? 1.15 : inst === 3 ? 0.48 : inst === 2 ? 0.82 : inst === 5 ? 0.7 : inst === 7 ? 0.78 : 0.95;
    const coef = this.onePole(cutoff * bright);
    v.lpL += coef * (pair[0] - v.lpL);
    v.lpR += coef * (pair[1] - v.lpR);
    const level = v.env * v.gain;
    return [v.lpL * level, v.lpR * level];
  }

  sustain(inst) {
    return [1, 0.34, 0.86, 0.9, 1, 1, 0.08, 0.22][inst] ?? 0.5;
  }

  decay(inst) {
    const seconds = [0.02, 0.42, 0.22, 0.7, 0.08, 0.35, 1.15, 1.4][inst] ?? 0.4;
    return Math.max(0.00002, Math.min(0.2, 1 / (seconds * sampleRate)));
  }

  onePole(hz) {
    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * Math.max(20, hz));
    return dt / (rc + dt);
  }

  render(v, inst) {
    const wide = v.role !== 0 && inst !== 1;
    if (inst === 0) return this.pulse(v, this.perf.pulseDuty ?? 0.5);
    if (inst === 1) return this.fm(v);
    if (inst === 2) return this.sawVoice(v, wide);
    if (inst === 3) return this.strings(v);
    if (inst === 4) return this.organ(v, wide);
    if (inst === 5) return this.harp(v);
    if (inst === 6) return this.vibe(v);
    return this.piano(v, wide);
  }

  pulse(v, duty) {
    const dt = Math.max(0.00001, Math.min(0.45, v.freq / sampleRate));
    const width = Math.max(0.08, Math.min(0.5, duty));
    const t = v.p[0] - Math.floor(v.p[0]);
    let sample = t < width ? 1 : -1;
    sample += this.polyBlep(t, dt);
    sample -= this.polyBlep((t - width + 1) % 1, dt);
    v.p[0] += dt;
    const out = sample * 0.55;
    return [out, out];
  }

  polyBlep(t, dt) {
    if (t < dt) {
      const x = t / dt;
      return x + x - x * x - 1;
    }
    if (t > 1 - dt) {
      const x = (t - 1) / dt;
      return x * x + x + x + 1;
    }
    return 0;
  }

  fm(v) {
    const sr = sampleRate;
    v.modEnv *= 0.99978;
    v.bark *= 0.9986;
    v.mod += v.freq / sr;
    v.mod2 += (v.freq * 14) / sr;
    const mod = Math.sin(2 * Math.PI * v.mod) * (0.55 + 2.7 * v.modEnv);
    const bark = Math.sin(2 * Math.PI * v.mod2) * 1.5 * v.bark;
    v.p[0] += v.freq / sr;
    v.p[1] += (v.freq * 1.0035) / sr;
    const left = Math.sin(2 * Math.PI * v.p[0] + mod + bark);
    const right = Math.sin(2 * Math.PI * v.p[1] + mod * 0.92 + bark * 0.4);
    const click = (this.rnd() * 2 - 1) * v.click;
    v.click *= 0.992;
    return [left * 0.72 + right * 0.28 + click * 0.18, left * 0.28 + right * 0.72 + click * 0.18];
  }

  sawVoice(v, wide) {
    const sr = sampleRate;
    const s = wide ? [0.992, 0.996, 1.004, 1.008] : [1, 1, 1, 1];
    for (let i = 0; i < 4; i++) v.p[i] += (v.freq * s[i]) / sr;
    const a = this.wt(v.p[0]);
    const b = this.wt(v.p[1]);
    const c = this.wt(v.p[2]);
    const d = this.wt(v.p[3]);
    const sub = Math.sin(2 * Math.PI * v.p[0] * 0.5) * 0.28;
    const left = a * 0.34 + b * 0.22 + sub;
    return [left, wide ? c * 0.34 + d * 0.22 + sub : left];
  }

  strings(v) {
    const sr = sampleRate;
    v.lfo += 4.7 / sr;
    const vib = 1 + 0.0045 * Math.sin(2 * Math.PI * v.lfo);
    const vibB = 1 + 0.0045 * Math.sin(2 * Math.PI * v.lfo * 1.13 + 1.2);
    v.p[0] += (v.freq * 0.993 * vib) / sr;
    v.p[1] += (v.freq * vibB) / sr;
    v.p[2] += (v.freq * 1.007 * vib) / sr;
    const a = this.wt(v.p[0]);
    const b = this.wt(v.p[1]);
    const c = this.wt(v.p[2]);
    return [a * 0.38 + b * 0.24, c * 0.38 + b * 0.24];
  }

  organ(v, wide) {
    const sr = sampleRate;
    v.p[0] += v.freq / sr;
    v.p[1] += (v.freq * (wide ? 1.004 : 1)) / sr;
    v.click *= 0.993;
    const left = this.drawbar(v.p[0], v.click);
    const right = wide ? this.drawbar(v.p[1], v.click) : left;
    const noise = (this.rnd() * 2 - 1) * v.click * 0.22;
    return [left + noise, right + noise];
  }

  drawbar(p, click) {
    let s = Math.sin(2 * Math.PI * p) * 0.46;
    s += Math.sin(2 * Math.PI * p * 2) * 0.3;
    s += Math.sin(2 * Math.PI * p * 3) * 0.16;
    s += Math.sin(2 * Math.PI * p * 4) * 0.14;
    s += Math.sin(2 * Math.PI * p * 6) * 0.07;
    s += Math.sin(2 * Math.PI * p * 8) * 0.05;
    s += Math.sin(2 * Math.PI * p * 4) * click * 0.35;
    return s;
  }

  prepHarp(v) {
    const len = Math.max(8, Math.min(v.ks.length - 1, Math.floor(sampleRate / v.freq)));
    v.ksLen = len;
    let prev = 0;
    for (let i = 0; i < len; i++) {
      const x = this.rnd() * 2 - 1;
      const y = (x + prev) * 0.5;
      v.ks[i] = y;
      prev = y;
    }
    v.ksPos = 0;
    v.ksReady = true;
  }

  harp(v) {
    const a = v.ks[v.ksPos];
    const b = v.ks[v.ksPos + 1 >= v.ksLen ? 0 : v.ksPos + 1];
    v.ks[v.ksPos] = (a + b) * 0.5 * 0.9965;
    v.ksPos++;
    if (v.ksPos >= v.ksLen) v.ksPos = 0;
    v.p[0] += v.freq / sampleRate;
    const body = Math.sin(2 * Math.PI * v.p[0]) * 0.22;
    const mixed = a + body;
    return [mixed, mixed];
  }

  vibe(v) {
    const sr = sampleRate;
    v.p[0] += v.freq / sr;
    v.p[1] += (v.freq * 1.004) / sr;
    v.mod += (v.freq * 4.02) / sr;
    v.vibe += 5.6 / sr;
    const mod = Math.sin(2 * Math.PI * v.mod) * (0.35 + 0.9 * Math.min(1, v.env));
    const trem = 0.58 + 0.42 * Math.sin(2 * Math.PI * v.vibe);
    return [
      Math.sin(2 * Math.PI * v.p[0] + mod) * trem,
      Math.sin(2 * Math.PI * v.p[1] + mod * 0.9) * trem,
    ];
  }

  piano(v, wide) {
    const sr = sampleRate;
    v.p[0] += v.freq / sr;
    v.p[1] += (v.freq * (wide ? 1.0028 : 1)) / sr;
    v.click *= 0.994;
    const left = this.struck(v.p[0]);
    const right = wide ? this.struck(v.p[1]) : left;
    const hammer = (this.rnd() * 2 - 1) * v.click * 0.28;
    return [left + hammer, right + hammer];
  }

  struck(p) {
    let s = Math.sin(2 * Math.PI * p) * 0.62;
    s += Math.sin(2 * Math.PI * p * 2.001) * 0.28;
    s += Math.sin(2 * Math.PI * p * 3.003) * 0.16;
    s += Math.sin(2 * Math.PI * p * 4.006) * 0.09;
    s += Math.sin(2 * Math.PI * p * 5.012) * 0.05;
    s += Math.sin(2 * Math.PI * p * 6.02) * 0.03;
    return s;
  }

  fxSample(l, r, p) {
    const fx = this.fx;
    const reverbTarget = p.reverbOn ? p.reverbMix : 0;
    const chorusTarget = p.chorusOn ? p.chorusMix : 0;
    const delayTarget = p.delayVariant > 0 ? p.delayMix : 0;
    fx.mixR += (reverbTarget - fx.mixR) * 0.0025;
    fx.mixC += (chorusTarget - fx.mixC) * 0.0025;
    fx.mixD += (delayTarget - fx.mixD) * 0.0025;
    if (fx.mixC > 0.001) {
      fx.chorus[fx.cw] = (l + r) * 0.5;
      fx.c1 += 0.42 / sampleRate;
      fx.c2 += 0.57 / sampleRate;
      if (fx.c1 >= 1) fx.c1 -= 1;
      if (fx.c2 >= 1) fx.c2 -= 1;
      const depth = sampleRate * 0.007;
      const base = sampleRate * 0.012;
      const d1 = base + depth * (0.5 + 0.5 * Math.sin(fx.c1 * 2 * Math.PI));
      const d2 = base + depth * (0.5 + 0.5 * Math.sin(fx.c2 * 2 * Math.PI));
      const c1 = this.readFrac(fx.chorus, fx.cw - d1);
      const c2 = this.readFrac(fx.chorus, fx.cw - d2);
      fx.cw = (fx.cw + 1) % fx.chorus.length;
      const amount = fx.mixC * 0.85;
      l = l * (1 - amount * 0.35) + c1 * amount;
      r = r * (1 - amount * 0.35) + c2 * amount;
    }
    if (fx.mixD > 0.001) {
      const div = p.delayVariant === 1 ? 1 : p.delayVariant === 3 ? 0.25 : 0.5;
      const target = Math.max(2, Math.min(fx.delayL.length - 2, sampleRate * (60 / Math.max(40, p.bpm)) * div));
      fx.dSamples += (target - fx.dSamples) * 0.0015;
      const wetL = this.readFrac(fx.delayL, fx.dw - fx.dSamples);
      const wetR = this.readFrac(fx.delayR, fx.dw - fx.dSamples);
      fx.delayL[fx.dw] = l + wetL * 0.38;
      fx.delayR[fx.dw] = r + wetR * 0.38;
      fx.dw = (fx.dw + 1) % fx.delayL.length;
      l += wetL * fx.mixD;
      r += wetR * fx.mixD;
    }
    if (fx.mixR > 0.001) {
      const monoIn = (l + r) * 0.5;
      fx.pre[fx.prePos] = monoIn;
      const delayed = fx.pre[(fx.prePos + 1) % fx.pre.length];
      fx.prePos = (fx.prePos + 1) % fx.pre.length;
      let wetL = 0;
      let wetR = 0;
      for (const comb of fx.combL) wetL += this.comb(comb, delayed, 0.86, 0.2);
      for (const comb of fx.combR) wetR += this.comb(comb, delayed, 0.86, 0.2);
      wetL *= 0.14;
      wetR *= 0.14;
      for (const ap of fx.allL) wetL = this.allpass(ap, wetL);
      for (const ap of fx.allR) wetR = this.allpass(ap, wetR);
      l = l * (1 - fx.mixR) + wetL * fx.mixR * 1.35;
      r = r * (1 - fx.mixR) + wetR * fx.mixR * 1.35;
    }
    return [l, r];
  }

  comb(c, input, feedback, damp) {
    const out = c.buf[c.i];
    c.store = out * (1 - damp) + c.store * damp;
    c.buf[c.i] = input + c.store * feedback;
    c.i++;
    if (c.i >= c.buf.length) c.i = 0;
    return out;
  }

  allpass(a, input) {
    const delayed = a.buf[a.i];
    const out = -input + delayed;
    a.buf[a.i] = input + delayed * 0.5;
    a.i++;
    if (a.i >= a.buf.length) a.i = 0;
    return out;
  }

  readFrac(line, pos) {
    const n = line.length;
    let p = pos % n;
    if (p < 0) p += n;
    const i0 = p | 0;
    const f = p - i0;
    const i1 = i0 + 1 >= n ? 0 : i0 + 1;
    return line[i0] * (1 - f) + line[i1] * f;
  }

  loopClick() {
    const loop = this.loop;
    const p = this.perf;
    if (loop.countIn > 0 || loop.arm >= 0) {
      loop.countIn = 0;
      loop.arm = -1;
      if (loop.rec < 0 && !loop.has.some(Boolean)) loop.playing = false;
      loop.hint = "Cancelled";
      return;
    }
    if (loop.rec >= 0) {
      this.finishTake(loop.rec, true);
      return;
    }
    if (!loop.has.some(Boolean)) {
      this.startCountIn(p.bpm, p.bars, 0);
      return;
    }
    loop.playing = !loop.playing;
    loop.hint = loop.playing ? "Playing" : "Stopped";
  }

  loopArm(track) {
    const loop = this.loop;
    if (track < 0 || track > 5 || loop.has[track]) return;
    if (loop.rec >= 0 || loop.countIn > 0 || loop.arm >= 0) {
      loop.hint = "Finish the take";
      return;
    }
    if (loop.loopFrames === 0) this.startCountIn(this.perf.bpm, this.perf.bars, track);
    else {
      loop.arm = track;
      loop.playing = true;
      loop.hint = `Layer ${track + 1} waits`;
    }
  }

  loopClear(track) {
    const loop = this.loop;
    if (track < 0 || track > 5) return;
    if (loop.rec === track) {
      loop.rec = -1;
      loop.recLeft = 0;
    }
    if (loop.arm === track) loop.arm = -1;
    loop.has[track] = false;
    if (!loop.has.some(Boolean)) {
      loop.loopFrames = 0;
      loop.pos = 0;
      loop.playing = false;
      loop.hint = "Cleared";
    } else loop.hint = `Cleared ${track + 1}`;
  }

  startCountIn(bpm, bars, track) {
    const loop = this.loop;
    loop.pendingBpm = Math.max(40, Math.min(240, bpm));
    loop.pendingBars = Math.max(1, Math.min(8, bars));
    loop.pendingTrack = track;
    loop.beatLen = Math.max(1, Math.floor((sampleRate * 60) / loop.pendingBpm));
    loop.countIn = loop.beatLen * 4;
    loop.untilClick = 0;
    loop.beats = 0;
    loop.hint = "Count-in";
  }

  beginRecord() {
    const loop = this.loop;
    const beat = Math.max(1, Math.floor((sampleRate * 60) / loop.pendingBpm));
    const wanted = loop.pendingBars * 4 * beat;
    loop.loopFrames = Math.min(loop.max, wanted);
    loop.framesPerBeat = beat;
    loop.pos = 0;
    this.startWriting(loop.pendingTrack);
    loop.playing = true;
    loop.hint = `Recording ${loop.pendingTrack + 1}`;
  }

  startWriting(track) {
    const loop = this.loop;
    loop.tracks[track].fill(0, 0, loop.loopFrames * 2);
    loop.rec = track;
    loop.recLeft = loop.loopFrames;
  }

  finishTake(track, early) {
    const loop = this.loop;
    if (early && loop.recLeft > 0 && loop.pos > 0 && loop.pos < loop.loopFrames) {
      loop.tracks[track].fill(0, loop.pos * 2, loop.loopFrames * 2);
    }
    loop.rec = -1;
    loop.recLeft = 0;
    loop.has[track] = true;
    loop.playing = true;
    loop.hint = `Track ${track + 1} looping`;
  }

  loopSample(l, r, _p) {
    const loop = this.loop;
    if (loop.countIn > 0) {
      if (loop.untilClick <= 0) {
        loop.clickEnv = 1;
        loop.clickFreq = loop.beats % 4 === 0 ? 1760 : 1170;
        loop.clickPhase = 0;
        loop.beats++;
        loop.untilClick = loop.beatLen;
      }
      loop.untilClick--;
      loop.countIn--;
      if (loop.countIn === 0) this.beginRecord();
    }
    if (loop.loopFrames > 0 && loop.playing && loop.countIn === 0) {
      if (loop.arm >= 0 && loop.rec < 0 && loop.pos === 0) {
        const track = loop.arm;
        loop.arm = -1;
        this.startWriting(track);
        loop.hint = `Recording ${track + 1}`;
      }
      let finished = -1;
      if (loop.rec >= 0) {
        loop.tracks[loop.rec][loop.pos * 2] = l;
        loop.tracks[loop.rec][loop.pos * 2 + 1] = r;
        loop.recLeft--;
        if (loop.recLeft <= 0) finished = loop.rec;
      }
      for (let t = 0; t < 6; t++) {
        if (loop.has[t] && t !== loop.rec) {
          l += loop.tracks[t][loop.pos * 2];
          r += loop.tracks[t][loop.pos * 2 + 1];
        }
      }
      loop.pos++;
      if (loop.pos >= loop.loopFrames) loop.pos = 0;
      if (finished >= 0) this.finishTake(finished, false);
    }
    if (loop.clickEnv > 0.0008) {
      const s = Math.sin(loop.clickPhase * 2 * Math.PI) * loop.clickEnv * 0.22;
      l += s;
      r += s;
      loop.clickPhase += loop.clickFreq / sampleRate;
      if (loop.clickPhase >= 1) loop.clickPhase -= 1;
      loop.clickEnv *= 0.9982;
    }
    return [l, r];
  }

  postStatus() {
    const loop = this.loop;
    const tracks = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 6; i++) {
      tracks[i] = loop.rec === i ? 2 : loop.arm === i || (loop.countIn > 0 && loop.pendingTrack === i && loop.rec < 0) ? 1 : loop.has[i] ? 3 : 0;
    }
    this.port.postMessage({
      type: "looper",
      tracks,
      playing: loop.playing,
      frames: loop.loopFrames,
      position: loop.pos,
      framesPerBeat: loop.framesPerBeat,
      hasAudio: loop.has.some(Boolean),
      hint: loop.hint,
    });
  }
}

registerProcessor("pocketchord", PocketProcessor);
