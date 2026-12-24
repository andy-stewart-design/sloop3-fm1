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

// Only the worklet owns a DSP instance. Patterns use the native ABI's eight-byte
// records: tick LE16, duration LE16, note, velocity, condition, 1.
export class Renderer {
  loudness = new Loudness();
  resetAtStart = false;
  left = new ChannelPeak();
  right = new ChannelPeak();
  minGain = 1;
  frames = 0;

  constructor(module, rate, master = defaultMaster) {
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
    const [action, a, b, c] = command;
    switch (action) {
      case "batch":
        if (!Array.isArray(a)) throw new Error("Invalid edit batch");
        for (const edit of a) {
          if (!Array.isArray(edit) || !batchActions.has(edit[0]))
            throw new Error("Invalid command in edit batch");
          this.send(edit);
        }
        break;
      case "tempo":
        this.dsp.tempo(a);
        break;
      case "transport":
        if (
          a === true &&
          command.length > 2 &&
          !integerIn(b, 0, Number.MAX_SAFE_INTEGER)
        )
          throw new RangeError("Invalid transport generation");
        this.dsp.transport(Number(a));
        this.resetAtStart = a;
        break;
      case "resetLoudness":
        this.loudness.reset();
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
        // A partial record would otherwise be truncated by the WASM i32 argument.
        if (
          !(b.bytes instanceof Uint8Array) ||
          b.bytes.length % 8 !== 0 ||
          b.bytes.length > this.records.length
        ) {
          throw new RangeError("Invalid sequence pattern bytes");
        }
        this.records.set(b.bytes);
        if (!this.dsp.pattern(a, b.length, b.division, b.bytes.length / 8)) {
          throw new Error("SLOOP rejected a sequence pattern");
        }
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
      case "note":
        this.dsp.note(a, b, c);
        break;
      case "hit":
        this.dsp.hit(a, b, c);
        break;
      case "panic":
        this.resetAtStart = false;
        this.dsp.panic();
        this.offset = this.pcm.length;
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
      this.renderer = new Renderer(module, sampleRate, master);
      this.port.onmessage = ({ data }) => {
        if (this.failed) return;
        try {
          this.renderer.send(data);
        } catch (error) {
          this.failed = true;
          this.port.postMessage({
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        if (data[0] === "transport") {
          this.playing = data[1];
          this.generation = data[1] === true ? data[2] : undefined;
          this.positionFrames = sampleRate;
        } else if (data[0] === "panic") this.playing = false;
      };
    }

    process(_inputs, outputs) {
      // Worklet outputs start silent. Do not deliver even buffered PCM after a failure.
      if (this.failed) return false;
      const [left, right] = outputs[0];
      const start = now();
      this.renderer.render(left, right);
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
