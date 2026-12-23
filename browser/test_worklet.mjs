// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const rate = 44100;
const wasmPath =
  process.env.SLOOP3_WASM ??
  new URL("../build/browser/sloop3.wasm", import.meta.url);
const worklet = process.env.SLOOP3_WORKLET
  ? pathToFileURL(resolve(process.env.SLOOP3_WORKLET))
  : new URL("./worklet.mjs", import.meta.url);
const module = await WebAssembly.compile(await readFile(wasmPath));

// Import once without worklet globals and once as the audio thread would.
const { Renderer, RenderLoad, Loudness, defaultMaster } = await import(
  worklet.href
);
const registrations = new Map();
let Processor;
try {
  globalThis.sampleRate = rate;
  globalThis.AudioWorkletProcessor = class {
    messages = [];
    port = { postMessage: (data) => this.messages.push(data) };
  };
  globalThis.registerProcessor = (name, constructor) => {
    assert.ok(!registrations.has(name), `duplicate registration: ${name}`);
    registrations.set(name, constructor);
  };
  await import(`${worklet.href}?audio-thread`);
  assert.deepEqual([...registrations.keys()], ["sloop3"]);
  Processor = registrations.get("sloop3");
} finally {
  delete globalThis.registerProcessor;
  delete globalThis.AudioWorkletProcessor;
}
test.after(() => delete globalThis.sampleRate);

function instrument(master) {
  const processor = new Processor({ processorOptions: { module, master } });
  return {
    send: (...data) => processor.port.onmessage({ data }),
    messages: processor.messages,
    render(frames) {
      const stereo = [new Float32Array(frames), new Float32Array(frames)];
      // Ensure even silent output was written on both channels.
      stereo.forEach((channel) => channel.fill(NaN));
      assert.equal(processor.process([], [stereo]), true);
      return stereo;
    },
    get meter() {
      return processor.messages.findLast((data) => "voices" in Object(data));
    },
    get positions() {
      return processor.messages.flatMap((data) =>
        data.positions ? [data.positions] : [],
      );
    },
  };
}

const quanta = [7, 129, 1, 63, 211, 257];
function renderFrames(sloop, frames) {
  const stereo = [new Float32Array(frames), new Float32Array(frames)];
  for (let at = 0, i = 0; at < frames; i++) {
    const size = Math.min(frames - at, quanta[i % quanta.length]);
    const [left, right] = sloop.render(size);
    stereo[0].set(left, at);
    stereo[1].set(right, at);
    at += size;
  }
  return stereo;
}

function pattern(length, division, events = []) {
  const bytes = new Uint8Array(8 * events.length);
  const records = new DataView(bytes.buffer);
  events.forEach(([tick, duration, note, velocity, condition], i) => {
    const at = 8 * i;
    records.setUint16(at, tick, true);
    records.setUint16(at + 2, duration, true);
    bytes.set([note, velocity, condition, 1], at + 4);
  });
  return { length, division, bytes };
}

const peak = (samples) =>
  samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);

test("irregular worklet quanta preserve interleaved PCM and forward commands in order", () => {
  assert.equal(defaultMaster, 10 ** (2 / 20));
  assert.throws(() => new Renderer(module, 48000), /44\.1 kHz/);
  const sloop = instrument();
  const dsp = new WebAssembly.Instance(module).exports;
  dsp._initialize?.();
  dsp.init();
  dsp.mix_gain(2);
  dsp.master(10 ** (2 / 20) / 2);
  const pcm = new Int32Array(dsp.memory.buffer, dsp.render(), 2 * dsp.frames());
  let offset = pcm.length;

  function compare(frames) {
    const [left, right] = renderFrames(sloop, frames);
    for (let i = 0; i < frames; i++) {
      if (offset === pcm.length) {
        dsp.render();
        offset = 0;
      }
      assert.equal(left[i], pcm[offset++] / 8388608, `left frame ${i}`);
      assert.equal(right[i], pcm[offset++] / 8388608, `right frame ${i}`);
    }
    return [left, right];
  }

  sloop.send("preset", 0, 0);
  dsp.preset(0, 0);
  sloop.send("param", 0, 8, 0);
  dsp.param(0, 8, 0);
  sloop.send("mixer", 0, { level: 70, pan: -100, mute: false });
  dsp.mixer(0, 0.7, -1, 0);
  sloop.send("note", 0, 60, 104);
  dsp.note(0, 60, 104);
  assert.deepEqual(sloop.messages, []);
  const [left, right] = compare(6203);
  assert.ok(peak(left) > 0);
  assert.notDeepEqual(left, right);
  assert.equal(sloop.messages[0], "ready");
  assert.equal(sloop.meter.voices, 1);
  assert.deepEqual(sloop.positions, []);

  sloop.send("note", 0, 60, 0);
  dsp.note(0, 60, 0);
  sloop.send("hit", 0, 106);
  dsp.hit(0, 106);
  sloop.send("master", 0.5);
  dsp.master(0.25);
  compare(9053);
  assert.equal(sloop.messages.filter((data) => data === "ready").length, 1);

  sloop.send("panic");
  dsp.panic();
  offset = pcm.length;
  compare(2499);
  assert.equal(sloop.meter.voices, 0);
});

test("Play reports native positions after render, and eight-byte events honor fill", () => {
  const sloop = instrument();
  const synth = pattern(7, 2, [[0, 384, 60, 110, 1]]);
  sloop.send("preset", 0, 0);
  sloop.send("tempo", 240);
  sloop.send("pattern", 0, synth);
  sloop.send("pattern", 1, pattern(1, 2));
  sloop.send("pattern", 4, pattern(5, 4));
  assert.throws(() => sloop.send("pattern", 0, pattern(0, 2)), /rejected/);
  for (const length of [7, 9, 129 * 8]) {
    assert.throws(
      () =>
        sloop.send("pattern", 0, { ...synth, bytes: new Uint8Array(length) }),
      /Invalid sequence pattern bytes/,
    );
  }
  sloop.send("fill", false);
  sloop.send("transport", true);
  sloop.render(2511);
  assert.deepEqual(sloop.messages.slice(0, 2), [
    "ready",
    { positions: [0, 0, 0, 0, 0] },
  ]);
  assert.equal(sloop.messages[2], sloop.meter);
  assert.equal(sloop.meter.voices, 0);
  renderFrames(sloop, 5299);
  assert.deepEqual(sloop.positions.at(-1), [2, 0, 2, 2, 1]);

  sloop.send("transport", false);
  const stopped = sloop.positions.length;
  renderFrames(sloop, 2647);
  assert.equal(sloop.positions.length, stopped);
  sloop.send("fill", true);
  sloop.send("transport", true);
  const [left] = renderFrames(sloop, 2599);
  assert.ok(peak(left) > 0);
  assert.deepEqual(sloop.positions[stopped], [0, 0, 0, 0, 0]);
  assert.equal(sloop.meter.voices, 1);
  sloop.send("panic");
  const panicked = sloop.positions.length;
  renderFrames(sloop, 2477);
  assert.equal(sloop.positions.length, panicked);
  assert.equal(sloop.meter.voices, 0);
});

test("meters measure delivered stereo and reset loudness explicitly and on Play", () => {
  const sloop = instrument();
  sloop.send("preset", 0, 0);
  sloop.send("note", 0, 60, 100);
  const [left, right] = renderFrames(sloop, rate * 3 + 2400);
  const meter = sloop.meter;
  assert.ok(meter.voices > 0);
  assert.equal(typeof meter.coarse, "boolean");
  assert.ok(meter.peak >= meter.average && meter.average >= 0);
  assert.ok(Number.isInteger(meter.overruns) && meter.overruns >= 0);
  assert.ok(meter.reduction >= 0);
  for (const name of ["momentary", "shortTerm", "integrated", "truePeak"]) {
    assert.ok(Number.isFinite(meter[name]), name);
  }
  assert.ok(
    meter.truePeak >= 20 * Math.log10(Math.max(peak(left), peak(right))) - 1e-6,
  );
  for (const ch of ["left", "right"]) {
    assert.ok(Number.isFinite(meter[ch].peak), ch);
    assert.ok(meter[ch].hold >= meter[ch].peak, ch);
  }
  sloop.send("resetLoudness");
  renderFrames(sloop, 2479);
  assert.equal(sloop.meter.momentary, -Infinity);
  assert.equal(sloop.meter.shortTerm, -Infinity);
  assert.equal(sloop.meter.integrated, -Infinity);
  renderFrames(sloop, rate / 2);
  assert.ok(Number.isFinite(sloop.meter.integrated));
  sloop.send("transport", true);
  renderFrames(sloop, 2479);
  assert.equal(sloop.meter.integrated, -Infinity);
  assert.ok(Number.isFinite(sloop.meter.truePeak));
  sloop.send("panic");
  sloop.send("resetLoudness");
  renderFrames(sloop, rate + 2479);
  assert.equal(sloop.meter.voices, 0);
  assert.equal(sloop.meter.left.peak, -Infinity);
  assert.equal(sloop.meter.right.peak, -Infinity);
  assert.equal(sloop.meter.integrated, -Infinity);
});

test("Play resets loudness at the native block boundary, not at the message", () => {
  const sloop = instrument();
  sloop.send("preset", 0, 0);
  sloop.send("note", 0, 60, 100);
  sloop.render(64 * 35 + 1);
  sloop.send("transport", true);
  const [left, right] = renderFrames(sloop, rate / 20);

  // The first 63 frames still belong to the already-rendered block. They
  // count toward the sample peaks but not toward the new take's true peak.
  const loudness = new Loudness();
  for (let i = 63; i < left.length; i++) loudness.push(left[i], right[i]);
  assert.equal(sloop.meter.truePeak, loudness.read().truePeak);
  assert.equal(sloop.meter.left.peak, 20 * Math.log10(peak(left)));
  assert.equal(sloop.meter.right.peak, 20 * Math.log10(peak(right)));
});

test("loudness and intersample peaks match the EBU R128 reference signals", () => {
  const meter = new Loudness();
  for (let i = 0; i < 6 * rate; i++) {
    const amplitude = i < 3 * rate ? 0.005 : 0.1;
    const x = amplitude * Math.sin((2 * Math.PI * 1000 * i) / rate);
    meter.push(x, x);
  }
  // FFmpeg ebur128: quiet-only blocks are gated, transition blocks remain.
  const levels = meter.read();
  assert.equal(levels.integrated.toFixed(1), "-20.2");
  assert.equal(levels.shortTerm.toFixed(1), "-20.0");
  assert.equal(levels.momentary.toFixed(1), "-20.0");
  meter.reset();
  for (let i = 0; i < rate; i++) {
    const fade = Math.min(1, i / 4410, (rate - i) / 4410);
    const x = 1.2 * fade * Math.sin((Math.PI * i) / 2 + Math.PI / 4);
    assert.ok(Math.abs(x) < 0.85);
    meter.push(0, x);
  }
  assert.equal(meter.read().truePeak.toFixed(1), "1.6");
});

test("load accounting and silent loudness can run without an audio thread", () => {
  const load = new RenderLoad(rate, false);
  assert.equal(load.record(0, 2), undefined);
  assert.equal(load.record(rate, NaN), undefined);
  assert.equal(load.record(rate / 8, 25), undefined);
  assert.deepEqual(load.record(rate / 8, 150), {
    average: 70,
    peak: 120,
    overruns: 1,
    coarse: false,
  });
  const meter = new Loudness();
  for (let i = 0; i < rate * 3; i++) meter.push(0, 0);
  assert.deepEqual(meter.read(), {
    momentary: -Infinity,
    shortTerm: -Infinity,
    integrated: -Infinity,
    truePeak: -Infinity,
  });
});
