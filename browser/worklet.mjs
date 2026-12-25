// SPDX-License-Identifier: GPL-3.0-only

// ITU-R BS.1770-5, Annexes 1 and 2. This engine only runs at 44.1 kHz.
const hop = 4410; // 100 ms
const lufs = (energy) => -0.691 + 10 * Math.log10(energy);

// Annex 2's 4x interpolator. The other two phases are these in reverse.
// Floating point needs neither the fixed-point headroom shift nor its compensation.
const phase0 = new Float64Array([
  0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125,
  -0.0594482421875, 0.1373291015625, 0.97216796875, -0.102294921875,
  0.047607421875, -0.026611328125, 0.014892578125, -0.00830078125,
]);
const phase1 = new Float64Array([
  -0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625,
  0.465087890625, 0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625,
  0.0330810546875, -0.0189208984375,
]);

class Channel {
  history = new Float64Array(12);
  cursor = 0;
  tail = 0;
  s1 = 0;
  s2 = 0;
  h1 = 0;
  h2 = 0;
  peak = 0;

  reset() {
    this.history.fill(0);
    this.tail =
      this.cursor =
      this.s1 =
      this.s2 =
      this.h1 =
      this.h2 =
      this.peak =
        0;
  }

  energy(sample) {
    // After 100 ms of digital silence the filter tail is far below 24-bit
    // resolution. Clear it rather than carrying denormals through an idle worklet.
    if (sample !== 0) this.tail = hop;
    else if (this.tail === 0) return 0;
    else if (--this.tail === 0) this.s1 = this.s2 = this.h1 = this.h2 = 0;

    // Peak detection is on the original PCM, never the K-weighted signal.
    this.history[this.cursor] = sample;
    let a = 0,
      b = 0,
      c = 0,
      d = 0;
    let j = this.cursor;
    for (let i = 0; i < 12; i++) {
      const x = this.history[j];
      a += x * phase0[i];
      b += x * phase1[i];
      c += x * phase1[11 - i];
      d += x * phase0[11 - i];
      if (--j < 0) j = 11;
    }
    if (++this.cursor === 12) this.cursor = 0;
    this.peak = Math.max(
      this.peak,
      Math.abs(sample),
      Math.abs(a),
      Math.abs(b),
      Math.abs(c),
      Math.abs(d),
    );

    // K-weighting: high shelf then RLB high-pass, transposed direct form II.
    // 44.1 kHz coefficients from the libebur128 filter design (not the 48 kHz table).
    const shelf = 1.5308412300503478 * sample + this.s1;
    this.s1 =
      -2.6509799951547297 * sample + 1.6636551132560204 * shelf + this.s2;
    this.s2 = 1.169079079921587 * sample - 0.7125954280732254 * shelf;
    const high = shelf + this.h1;
    this.h1 = -2 * shelf + 1.989169673629796 * high + this.h2;
    this.h2 = shelf - 0.9891990357870393 * high;
    return high * high;
  }
}

// A fixed histogram bounds audio-thread memory and work, even after hours of
// playback. Only the relative gate is quantised (0.01 LU); sum actual energies.
class Integrated {
  energy = new Float64Array(8001); // −70 to +10 LUFS
  counts = new Uint32Array(this.energy.length);
  sum = 0;
  count = 0;
  highest = 0;
  value = -Infinity;

  reset() {
    this.energy.fill(0);
    this.counts.fill(0);
    this.sum = this.count = this.highest = 0;
    this.value = -Infinity;
  }

  add(block) {
    const level = lufs(block);
    if (level <= -70) return;
    const bin = Math.min(
      this.energy.length - 1,
      Math.round((level + 70) * 100),
    );
    this.highest = Math.max(this.highest, bin);
    this.energy[bin] += block;
    this.counts[bin]++;
    this.sum += block;
    this.count++;

    // Reapply the moving gate to *all* accepted 400 ms blocks, not just the newest.
    const threshold = lufs(this.sum / this.count) - 10;
    const first = Math.max(0, Math.floor((threshold + 70) * 100) + 1);
    let energy = 0,
      count = 0;
    for (let i = first; i <= this.highest; i++) {
      energy += this.energy[i];
      count += this.counts[i];
    }
    this.value = lufs(energy / count);
  }
}

export class Loudness {
  left = new Channel();
  right = new Channel();
  integrated = new Integrated();
  history = new Float64Array(30);
  frames = 0;
  sum = 0;
  hops = 0;
  momentary = -Infinity;
  shortTerm = -Infinity;

  reset() {
    this.left.reset();
    this.right.reset();
    this.integrated.reset();
    this.history.fill(0);
    this.frames = this.sum = this.hops = 0;
    this.momentary = this.shortTerm = -Infinity;
  }

  // No allocations per sample or per hop. The UI report cadence is independent.
  push(left, right) {
    this.sum += this.left.energy(left) + this.right.energy(right);
    if (++this.frames !== hop) return;
    this.history[this.hops++ % 30] = this.sum / hop;
    this.sum = this.frames = 0;
    if (this.hops >= 4) {
      const block = this.mean(4);
      this.momentary = lufs(block);
      this.integrated.add(block);
    }
    if (this.hops >= 30) this.shortTerm = lufs(this.mean(30));
  }

  mean(length) {
    let sum = 0;
    for (let i = this.hops - length; i < this.hops; i++)
      sum += this.history[i % 30];
    return sum / length;
  }

  read() {
    return {
      momentary: this.momentary,
      shortTerm: this.shortTerm,
      integrated: this.integrated.value,
      truePeak: 20 * Math.log10(Math.max(this.left.peak, this.right.peak)),
    };
  }
}

export const trackCount = 8;
export const defaultMaster = 10 ** (2 / 20);
const integerIn = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max;

// Measure delivered samples, not entire blocks (a quantum may end mid-block).
class ChannelPeak {
  peak = 0;
  hold = 0;
  remaining = 0;

  read(frames, rate) {
    this.remaining -= frames;
    if (this.peak >= this.hold || this.remaining <= 0) {
      this.hold = this.peak;
      this.remaining = rate;
    }
    const reading = {
      peak: 20 * Math.log10(this.peak),
      hold: 20 * Math.log10(this.hold),
    };
    this.peak = 0;
    return reading;
  }
}

const batchActions = new Set([
  "tempo",
  "swing",
  "fill",
  "master",
  "preset",
  "sends",
  "mixer",
  "param",
  "lfo",
  "modulate",
  "pattern",
]);

// Factory IDs from app/presets.h; the adapter's INIT and Jacquard IDs follow.
const kitPreset = (id) => integerIn(id, 153, 189);
const parameterActions = new Set(["param", "lfo", "modulate"]);
const emptyBytes = new Uint8Array(0);
const emptyPattern = { length: 16, division: 2, bytes: emptyBytes };
const trackSwing = (pattern) =>
  pattern.swing === undefined ? 0 : pattern.swing;
const patternLocks = (pattern) =>
  pattern.locks === undefined ? emptyBytes : pattern.locks;
const scoreSwing = (score) => (score.swing === undefined ? 0 : score.swing);
const nativeBpm = (bpm) => Math.max(40, Math.min(240, bpm | 0));
const sameArray = (a, b) =>
  a.length === b.length && a.every((value, i) => value === b[i]);
function checkPattern(pattern, drums) {
  const { length, division, bytes } = pattern;
  if (!integerIn(trackSwing(pattern), 0, 100))
    throw new RangeError("Invalid sequence pattern swing");
  if (!integerIn(length, 1, 128) || !integerIn(division, 0, 9))
    throw new RangeError(
      "SLOOP rejected a sequence pattern: invalid length or division",
    );
  // A partial record would otherwise be truncated by the WASM i32 argument.
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length % 8 !== 0 ||
    bytes.length > 128 * 8
  )
    throw new RangeError("Invalid sequence pattern bytes");
  const locks = patternLocks(pattern);
  if (!(locks instanceof Uint8Array) || locks.length % 3 || locks.length > 96)
    throw new RangeError("Invalid sequence pattern lock bytes");
  // The adapter also checks engine-specific raw ranges.
  let previous = -1;
  for (let i = 0; i < locks.length; i += 3) {
    const step = locks[i],
      id = locks[i + 1],
      value = locks[i + 2];
    const key = step * 256 + id;
    if (
      step >= length ||
      key <= previous ||
      !(integerIn(id, 48, 53)
        ? value <= 127
        : !drums && (id <= 11 || id === 15))
    )
      throw new RangeError("Invalid sequence pattern lock record");
    previous = key;
  }
}

const samePattern = (a, b) =>
  a.length === b.length &&
  a.division === b.division &&
  trackSwing(a) === trackSwing(b) &&
  sameArray(a.bytes, b.bytes) &&
  sameArray(patternLocks(a), patternLocks(b));
const sameMixer = (a, b) =>
  a?.level === b.level && a.pan === b.pan && a.mute === b.mute;

// Legacy modulate can describe the same LFO, but uses a falling saw and
// an implicit clock. Compare the effective route rather than its spelling.
function comparableLfo([action, , , source]) {
  const [wave, from, to, period, mode, phase] = source;
  if (action === "modulate" && !integerIn(wave, 1, 4)) return;
  const legacySaw = action === "modulate" && wave === 3;
  return [
    wave,
    legacySaw ? to : from,
    legacySaw ? from : to,
    Math.fround(period),
    (action === "lfo" && mode) || (period > 0 ? 1 : 2),
    action === "lfo" && phase !== 1 ? Math.fround(phase) : 0,
  ];
}

function sameParameter(before, next) {
  if (before[0] === "param" || next[0] === "param")
    return before[0] === next[0] && before[3] === next[3];
  if (before[0] === next[0] && sameArray(before[3], next[3])) return true;
  const oldLfo = comparableLfo(before);
  const newLfo = comparableLfo(next);
  return !!oldLfo && !!newLfo && sameArray(oldLfo, newLfo);
}

function rememberTrack(track, edit) {
  switch (edit[0]) {
    case "preset": {
      const id = edit[2] | 0;
      if (!integerIn(id, 0, 208)) break;
      const drums = kitPreset(id);
      if (track.drums !== drums)
        track.pattern = {
          ...track.pattern,
          bytes: emptyBytes,
          locks: emptyBytes,
        };
      track.drums = drums;
      track.preset = id;
      track.parameters.clear();
      track.sends = undefined;
      break;
    }
    case "sends":
    case "mixer":
    case "pattern":
      track[edit[0]] = edit[2];
      break;
    default:
      track.parameters.set(edit[2], edit);
  }
}

// The TS caller validates musical values. Check the shape, indices and
// ordering of the wire snapshot before replacing the pending plan.
function validateScore(score, validateLocks) {
  if (
    !integerIn(score?.bpm, 40, 240) ||
    !integerIn(scoreSwing(score), 0, 100) ||
    !Array.isArray(score.tracks) ||
    score.tracks.length !== trackCount
  )
    throw new Error("Invalid replacement score");
  for (const [index, slot] of score.tracks.entries()) {
    const { drums, edits, defaults } = slot ?? {};
    if (
      typeof drums !== "boolean" ||
      !Array.isArray(edits) ||
      edits.length < 3 ||
      !Array.isArray(defaults)
    )
      throw new Error("Invalid replacement track");

    const preset = edits[0],
      mixer = edits.at(-2),
      pattern = edits.at(-1);
    if (
      preset?.[0] !== "preset" ||
      mixer?.[0] !== "mixer" ||
      pattern?.[0] !== "pattern" ||
      preset[1] !== index ||
      mixer[1] !== index ||
      pattern[1] !== index ||
      !integerIn(preset[2], 0, 208) ||
      kitPreset(preset[2]) !== drums ||
      (drums && edits.at(-3)?.[0] !== "sends")
    )
      throw new Error("Invalid replacement strip");
    const { level, pan, mute } = mixer[2];
    if (
      !Number.isFinite(level) ||
      level < 0 ||
      level > 100 ||
      !Number.isFinite(pan) ||
      Math.abs(pan) > 100 ||
      typeof mute !== "boolean"
    )
      throw new Error("Invalid replacement mixer");
    checkPattern(pattern[2], drums);
    validateLocks(preset[2], patternLocks(pattern[2]));

    for (const edit of [...edits.slice(1, -2), ...defaults]) {
      if (!Array.isArray(edit) || edit[1] !== index)
        throw new Error("Invalid replacement field");
      const [action, , value, source] = edit;
      if (action === "sends") {
        if (
          !Array.isArray(value) ||
          value.length !== 3 ||
          !value.every((v) => integerIn(v, 0, 127))
        )
          throw new Error("Invalid replacement sends");
      } else if (
        drums ||
        !parameterActions.has(action) ||
        !Number.isInteger(value) ||
        (action === "param"
          ? !Number.isFinite(source)
          : !Array.isArray(source) ||
            source.length !== (action === "lfo" ? 6 : 9) ||
            !source.every(Number.isFinite))
      ) {
        throw new Error("Invalid replacement parameter");
      }
    }
  }
}

// Prepare only while receiving messages. A preset establishes the baseline
// for a new sound; on an unchanged sound restore touched factory values too.
function scorePlan(active, score) {
  const edits = [];
  const { bpm } = score;
  if (active.bpm !== bpm) edits.push(["tempo", bpm]);
  const swing = scoreSwing(score);
  if (active.swing !== swing) edits.push(["swing", swing]);
  const tracks = score.tracks.map(({ edits: incoming, defaults }, i) => {
    const before = active.tracks[i];
    const next = { ...before, parameters: new Map(before.parameters) };
    function add(edit) {
      edits.push(edit);
      rememberTrack(next, edit);
    }
    function soundEdit(edit, factory) {
      if (edit[0] === "sends") {
        if (next.sends ? !sameArray(next.sends, edit[2]) : !factory) add(edit);
      } else {
        const previous = next.parameters.get(edit[2]);
        if (previous ? !sameParameter(previous, edit) : !factory) add(edit);
      }
    }
    const reload = before.preset !== incoming[0][2];
    if (reload) add(incoming[0]);
    for (let j = 1; j < incoming.length - 2; j++) soundEdit(incoming[j], false);
    if (!reload) for (const edit of defaults) soundEdit(edit, true);

    const mixer = incoming.at(-2);
    if (!sameMixer(next.mixer, mixer[2])) add(mixer);
    const pattern = incoming.at(-1);
    if (!samePattern(next.pattern, pattern[2])) add(pattern);
    return next;
  });
  return { edits, state: { bpm, swing, tracks } };
}

// Only the worklet owns a DSP instance. Patterns use the native ABI's eight-byte
// records: tick LE16, duration LE16, note, velocity, condition, ratchet/slide/accent flags.
export class Renderer {
  loudness = new Loudness();
  resetAtStart = false;
  left = new ChannelPeak();
  right = new ChannelPeak();
  minGain = 1;
  frames = 0;

  playing = false;
  activeVersion = 0;
  latestVersion = 0;
  pending;
  state = {
    bpm: 120,
    swing: 0,
    tracks: Array.from({ length: trackCount }, (_, track) => ({
      drums: track === 7,
      parameters: new Map(),
      pattern: emptyPattern,
    })),
  };

  constructor(module, rate, master = defaultMaster, notify = (_message) => {}) {
    this.notify = notify;
    const dsp = new WebAssembly.Instance(module).exports;
    dsp._initialize?.();
    if (rate !== dsp.rate()) throw new Error("SLOOP 3 requires 44.1 kHz");
    dsp.init();
    // Fixed mix gain, like the FM-1. Only the smoothed master moves during playback.
    dsp.mix_gain(2);
    dsp.master(master / 2);
    this.dsp = dsp;
    this.records = new Uint8Array(
      dsp.memory.buffer,
      dsp.pattern_buffer(),
      128 * 8,
    );
    this.locks = new Uint8Array(dsp.memory.buffer, dsp.lock_buffer(), 96);
    // One fixed interleaved PCM buffer, overwritten on every render.
    this.pcm = new Int32Array(
      dsp.memory.buffer,
      dsp.render(),
      2 * dsp.frames(),
    );
    this.offset = this.pcm.length;
  }

  positions() {
    return Array.from({ length: trackCount }, (_, track) =>
      this.dsp.position(track),
    );
  }

  get voices() {
    return this.dsp.voices();
  }

  send(command) {
    const [action, a, b, c, baseVersion] = command;
    switch (action) {
      case "queue":
      case "replace":
        this.replaceScore(action === "queue", a, b);
        return;
      case "batch": {
        if (!Array.isArray(a)) throw new Error("Invalid edit batch");
        let changedScore = false;
        for (const edit of a) {
          if (!Array.isArray(edit) || !batchActions.has(edit[0]))
            throw new Error("Invalid command in edit batch");
          const global = edit[0] === "master" || edit[0] === "fill";
          if (!global && b !== undefined && b !== this.activeVersion) continue;
          this.liveEdit(edit);
          changedScore ||= !global;
        }
        if (changedScore) this.replan();
        return;
      }
      case "transport":
        if (
          a === true &&
          command.length > 2 &&
          !integerIn(b, 0, Number.MAX_SAFE_INTEGER)
        )
          throw new RangeError("Invalid transport generation");
        this.dsp.transport(Number(a));
        this.resetAtStart = a;
        this.playing = !!a;
        if (!this.playing && this.pending) this.promote(this.pending, true);
        return;
      case "resetLoudness":
        this.loudness.reset();
        return;
      case "note":
        if (
          c === 0 ||
          baseVersion === undefined ||
          baseVersion === this.activeVersion
        )
          this.dsp.note(a, b, c);
        return;
      case "hit":
        if (baseVersion === undefined || baseVersion === this.activeVersion)
          this.dsp.hit(a, b, c);
        return;
      case "panic":
        this.resetAtStart = this.playing = false;
        this.dsp.panic();
        this.offset = this.pcm.length;
        if (this.pending) this.promote(this.pending, true);
        return;
      default:
        if (batchActions.has(action)) {
          this.liveEdit(command);
          if (action !== "master" && action !== "fill") this.replan();
        }
    }
  }

  liveEdit(edit) {
    this.applyEdit(edit);
    if (edit[0] === "tempo") this.state.bpm = nativeBpm(edit[1]);
    else if (edit[0] === "swing") this.state.swing = edit[1];
    else if (edit[0] !== "master" && edit[0] !== "fill") {
      const track = this.state.tracks[edit[1] | 0];
      if (track) rememberTrack(track, edit);
    }
  }

  replaceScore(queue, version, score) {
    if (!integerIn(version, 1, Number.MAX_SAFE_INTEGER))
      throw new RangeError("Invalid score version");
    if (version <= this.latestVersion) return;
    validateScore(score, (preset, locks) => {
      if (!locks.length) return;
      this.locks.set(locks);
      if (!this.dsp.validate_pattern_locks(preset, locks.length / 3))
        throw new RangeError(
          "Invalid sequence pattern lock for replacement preset",
        );
    });
    const next = {
      version,
      score,
      applied: { applied: version },
      ...scorePlan(this.state, score),
    };
    if (queue) {
      for (const [track, { drums, edits }] of score.tracks.entries()) {
        const pattern = edits.at(-1)[2];
        this.writePattern(track, pattern, Number(drums));
      }
    }
    this.latestVersion = version;
    if (this.pending) this.notify({ discarded: this.pending.version });
    if (queue && this.playing) this.pending = next;
    else this.promote(next, queue);
  }

  replan() {
    if (this.pending)
      Object.assign(this.pending, scorePlan(this.state, this.pending.score));
  }

  promote(next, staged) {
    for (let i = 0; i < next.edits.length; i++) {
      const edit = next.edits[i];
      if (!staged || edit[0] !== "pattern") this.applyEdit(edit);
    }
    if (staged && !this.dsp.commit_patterns())
      throw new Error("SLOOP rejected staged sequence patterns");
    this.state = next.state;
    this.pending = undefined;
    this.activeVersion = next.version;
    this.notify(next.applied);
  }

  writePattern(track, pattern, drums) {
    const { length, division, bytes } = pattern;
    checkPattern(pattern, drums);
    this.records.set(bytes);
    const locks = patternLocks(pattern);
    this.locks.set(locks);
    const count = bytes.length / 8;
    const swing = trackSwing(pattern),
      nlocks = locks.length / 3;
    const ok =
      drums === undefined
        ? this.dsp.pattern(track, length, division, count, swing, nlocks)
        : this.dsp.stage_pattern(
            track,
            length,
            division,
            count,
            drums,
            swing,
            nlocks,
          );
    if (!ok) throw new Error("SLOOP rejected a sequence pattern");
  }

  applyEdit(command) {
    const [action, a, b, c] = command;
    switch (action) {
      case "tempo":
        this.dsp.tempo(a);
        break;
      case "swing":
        if (!integerIn(a, 0, 100)) throw new RangeError("Invalid swing");
        this.dsp.swing(a);
        break;
      case "fill":
        this.dsp.fill(Number(a));
        break;
      case "sends":
        if (!this.dsp.sends(a, ...b)) throw new Error("Invalid send level");
        break;
      case "mixer":
        this.dsp.mixer(a, b.level / 100, b.pan / 100, Number(b.mute));
        break;
      case "pattern":
        this.writePattern(a, b);
        break;
      case "master":
        this.dsp.master(a / 2);
        break;
      case "preset":
        this.dsp.preset(a, b);
        break;
      case "param":
        this.dsp.param(a, b, c);
        break;
      case "modulate":
        if (!this.dsp.modulate(a, b, ...c))
          throw new Error("Invalid Jacquard modulation");
        break;
      case "lfo": {
        if (
          !Array.isArray(command) ||
          command.length !== 4 ||
          !Array.isArray(c) ||
          c.length !== 6
        )
          throw new Error("Invalid Jacquard LFO");
        const [wave, from, to, period, mode, phase] = c;
        // Reject before WASM can truncate i32s or round out-of-range f32s.
        if (
          !integerIn(a, 0, trackCount - 1) ||
          !integerIn(b, 1, 5) ||
          !integerIn(wave, 1, 4) ||
          !integerIn(from, 0, 127) ||
          !integerIn(to, 0, 127) ||
          !Number.isFinite(period) ||
          Math.abs(period) < 0.01 ||
          Math.abs(period) > 32 ||
          !integerIn(mode, 0, 3) ||
          !Number.isFinite(phase) ||
          phase < 0 ||
          phase > 1 ||
          !this.dsp.lfo(a, b, wave, from, to, period, mode, phase)
        )
          throw new Error("Invalid Jacquard LFO");
        break;
      }
    }
  }

  render(left, right) {
    // Audio quanta need not be multiples of the firmware block size.
    for (let i = 0; i < left.length; i++) {
      if (this.offset === this.pcm.length) {
        // Buffered frames from before Play do not belong to the new take.
        if (this.resetAtStart) {
          this.loudness.reset();
          this.resetAtStart = false;
        }
        const next = this.pending;
        if (next) {
          // Without audio changes, keep the native block's event order intact.
          if (!next.edits.length) {
            if (this.dsp.bar_due()) this.promote(next, false);
          } else if (this.dsp.split_bar()) this.promote(next, true);
        }
        this.dsp.render();
        this.minGain = Math.min(this.minGain, this.dsp.limiter());
        this.offset = 0;
      }
      left[i] = this.pcm[this.offset++] / 8388608;
      right[i] = this.pcm[this.offset++] / 8388608;
      this.loudness.push(left[i], right[i]);
      this.left.peak = Math.max(this.left.peak, Math.abs(left[i]));
      this.right.peak = Math.max(this.right.peak, Math.abs(right[i]));
    }
    this.frames += left.length;
  }

  readLevels() {
    const levels = {
      ...this.loudness.read(),
      left: this.left.read(this.frames, this.dsp.rate()),
      right: this.right.read(this.frames, this.dsp.rate()),
      reduction: 20 * Math.log10(1 / this.minGain),
    };
    this.frames = 0;
    this.minGain = 1;
    return levels;
  }
}

export class RenderLoad {
  frames = 0;
  elapsed = 0;
  peak = 0;
  overruns = 0;
  bucketFrames = 0;
  bucketTime = 0;

  constructor(rate, coarse) {
    this.rate = rate;
    this.coarse = coarse;
  }

  record(frames, ms) {
    if (!frames || !Number.isFinite(ms) || ms < 0 || ms > 1000) return;
    // A millisecond clock can't reliably distinguish 2.9 ms from 3 ms.
    if (ms > (frames * 1000) / this.rate + (this.coarse ? 1 : 0))
      this.overruns++;
    this.bucketFrames += frames;
    this.bucketTime += ms;
    // With Date.now(), measure peak over ~50 ms rather than one quantum.
    if (this.coarse && this.bucketFrames < this.rate / 20) return;
    this.peak = Math.max(
      this.peak,
      (this.bucketTime * this.rate) / (10 * this.bucketFrames),
    );
    this.frames += this.bucketFrames;
    this.elapsed += this.bucketTime;
    this.bucketFrames = this.bucketTime = 0;
    if (this.frames < this.rate / 4) return;

    const load = {
      average: (this.elapsed * this.rate) / (10 * this.frames),
      peak: this.peak,
      overruns: this.overruns,
      coarse: this.coarse,
    };
    this.frames = this.elapsed = this.peak = 0;
    return load;
  }
}

if (typeof registerProcessor === "function") {
  const precise = globalThis.performance?.now?.bind(globalThis.performance);
  const now = precise ?? Date.now;

  class SloopProcessor extends AudioWorkletProcessor {
    load = new RenderLoad(sampleRate, !precise);
    ready = false;
    playing = false;
    failed = false;
    generation;
    positionFrames = 0;
    frames = 0;
    cpu = { average: 0, peak: 0, overruns: 0, coarse: !precise };

    constructor(options) {
      super();
      const { module, master } = options.processorOptions;
      this.renderer = new Renderer(module, sampleRate, master, (message) =>
        this.port.postMessage(message),
      );
      this.port.onmessage = ({ data }) => {
        if (this.failed) return;
        try {
          this.renderer.send(data);
        } catch (error) {
          this.fail(error);
          return;
        }
        if (data[0] === "transport") {
          this.playing = data[1];
          this.generation = data[1] === true ? data[2] : undefined;
          this.positionFrames = sampleRate;
        } else if (data[0] === "panic") this.playing = false;
      };
    }

    fail(error) {
      this.failed = true;
      this.port.postMessage({
        error: error instanceof Error ? error.message : String(error),
      });
    }

    process(_inputs, outputs) {
      // Worklet outputs start silent. Do not deliver even buffered PCM after a failure.
      if (this.failed) return false;
      const [left, right] = outputs[0];
      const start = now();
      try {
        this.renderer.render(left, right);
      } catch (error) {
        left.fill(0);
        right.fill(0);
        this.fail(error);
        return false;
      }
      const load = this.load.record(left.length, now() - start);
      if (!this.ready) {
        this.port.postMessage("ready");
        this.ready = true;
      }
      if (load) this.cpu = load;
      // Display only. The firmware advances its own clock inside render().
      if (
        this.playing &&
        (this.positionFrames += left.length) >= sampleRate / 50
      ) {
        this.positionFrames = 0;
        const positions = this.renderer.positions();
        this.port.postMessage(
          this.generation === undefined
            ? { positions }
            : { positions, generation: this.generation },
        );
      }
      this.frames += left.length;
      if (this.frames >= sampleRate / 20) {
        this.frames = 0;
        this.port.postMessage({
          ...this.cpu,
          ...this.renderer.readLevels(),
          voices: this.renderer.voices,
        });
      }
      return true;
    }
  }

  registerProcessor("sloop3", SloopProcessor);
}
