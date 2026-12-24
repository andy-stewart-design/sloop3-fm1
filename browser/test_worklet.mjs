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
    processor,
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

function matchedInstrument() {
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

  return {
    sloop,
    dsp,
    compare,
    discard: () => {
      offset = pcm.length;
    },
  };
}

test("irregular worklet quanta preserve interleaved PCM and forward commands in order", () => {
  assert.equal(defaultMaster, 10 ** (2 / 20));
  assert.throws(() => new Renderer(module, 48000), /44\.1 kHz/);
  const { sloop, dsp, compare, discard } = matchedInstrument();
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
  sloop.send("hit", 7, 0, 106);
  dsp.hit(7, 0, 106);
  sloop.send("master", 0.5);
  dsp.master(0.25);
  compare(9053);
  assert.equal(sloop.messages.filter((data) => data === "ready").length, 1);

  sloop.send("panic");
  dsp.panic();
  discard();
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
  sloop.send("pattern", 5, pattern(2, 2));
  sloop.send("pattern", 6, pattern(1, 2));
  sloop.send("pattern", 7, pattern(7, 4));
  const { renderer } = sloop.processor;
  assert.throws(() => renderer.send(["pattern", 0, pattern(0, 2)]), /rejected/);
  for (const length of [7, 9, 129 * 8]) {
    assert.throws(
      () =>
        renderer.send([
          "pattern",
          0,
          { ...synth, bytes: new Uint8Array(length) },
        ]),
      /Invalid sequence pattern bytes/,
    );
  }
  sloop.send("fill", false);
  sloop.send("transport", true);
  sloop.render(2511);
  assert.deepEqual(sloop.messages.slice(0, 2), [
    "ready",
    { positions: [0, 0, 0, 0, 0, 0, 0, 0] },
  ]);
  assert.equal(sloop.messages[2], sloop.meter);
  assert.equal(sloop.meter.voices, 0);
  renderFrames(sloop, 5299);
  assert.deepEqual(sloop.positions.at(-1), [2, 0, 2, 2, 1, 0, 0, 1]);

  sloop.send("transport", false);
  const stopped = sloop.positions.length;
  renderFrames(sloop, 2647);
  assert.equal(sloop.positions.length, stopped);
  sloop.send("fill", true);
  sloop.send("transport", true);
  const [left] = renderFrames(sloop, 2599);
  assert.ok(peak(left) > 0);
  assert.deepEqual(sloop.positions[stopped], [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(sloop.meter.voices, 1);
  sloop.send("panic");
  const panicked = sloop.positions.length;
  renderFrames(sloop, 2477);
  assert.equal(sloop.positions.length, panicked);
  assert.equal(sloop.meter.voices, 0);
});

test("one batch applies live edits in order before the next render", () => {
  function take(order, batched) {
    const sloop = instrument();
    sloop.send("transport", true);
    renderFrames(sloop, 64);
    const preset = ["preset", 0, 198];
    const sends = ["sends", 0, [0, 0, 127]];
    const commands = [
      ...(order ? [preset, sends] : [sends, preset]),
      ["tempo", 240],
      ["fill", true],
      ["master", 0.5],
      ["mixer", 0, { level: 70, pan: -100, mute: false }],
      ["param", 0, 4, 84],
      ["modulate", 0, 1, [1, 8, 119, -3, 0, 0, 0, 0, 0]],
      ["lfo", 0, 1, [3, 123, 0, 0.0625, 0, 0]],
      ["pattern", 0, pattern(7, 2, [[0, 384, 60, 110, 1]])],
    ];
    const count = sloop.messages.length;
    if (batched) sloop.send("batch", commands);
    else for (const command of commands) sloop.send(...command);
    assert.equal(sloop.messages.length, count);
    return renderFrames(sloop, 26000);
  }
  const stereo = take(true, true);
  assert.ok(peak(stereo[0]) > 0);
  assert.deepEqual(stereo, take(true, false));
  assert.notDeepEqual(stereo, take(false, true));
});

test("a rejected edit in a batch reports a fatal error and silences buffered PCM", () => {
  const sloop = instrument();
  sloop.send("preset", 0, 0);
  sloop.send("note", 0, 60, 104);
  assert.ok(peak(sloop.render(2433)[0]) > 0);
  const before = sloop.messages.length;
  sloop.send("batch", [
    ["master", 0.5],
    ["sends", 0, [0, 0, 128]],
  ]);
  assert.deepEqual(sloop.messages.slice(before), [
    { error: "Invalid send level" },
  ]);
  const stereo = [new Float32Array(128), new Float32Array(128)];
  assert.equal(sloop.processor.process([], [stereo]), false);
  assert.deepEqual(stereo.map(peak), [0, 0]);
  sloop.send("transport", true, 0);
  sloop.send("sends", 0, [0, 0, 128]);
  assert.equal(sloop.processor.process([], [stereo]), false);
  assert.equal(sloop.messages.length, before + 1);
});

test("batches reject commands outside the edit vocabulary", () => {
  const renderer = new Renderer(module, rate);
  assert.throws(() => renderer.send(["batch", null]), /Invalid edit batch/);
  for (const command of [
    ["note", 0, 60, 104],
    ["hit", 7, 0, 106],
    ["panic"],
    ["resetLoudness"],
    ["transport", true],
    ["batch", []],
    ["unknown"],
    "tempo",
  ]) {
    assert.throws(
      () => renderer.send(["batch", [command]]),
      /Invalid command in edit batch/,
    );
  }
});

test("playhead reports echo only the current Play generation when present", () => {
  const sloop = instrument();
  const lastReport = () => sloop.messages.findLast((data) => data.positions);
  const start = [0, 0, 0, 0, 0, 0, 0, 0];
  sloop.send("transport", true, 0);
  sloop.render(128);
  assert.deepEqual(lastReport(), { positions: start, generation: 0 });
  renderFrames(sloop, rate / 50);
  assert.equal(lastReport().generation, 0);
  sloop.send("transport", true, Number.MAX_SAFE_INTEGER);
  sloop.render(128);
  assert.deepEqual(lastReport(), {
    positions: start,
    generation: Number.MAX_SAFE_INTEGER,
  });
  sloop.send("transport", false);
  const stopped = sloop.positions.length;
  renderFrames(sloop, rate / 50);
  assert.equal(sloop.positions.length, stopped);
  sloop.send("transport", true);
  sloop.render(128);
  assert.deepEqual(lastReport(), { positions: start });

  for (const token of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0", undefined]) {
    const invalid = instrument();
    invalid.send("transport", true, token);
    assert.deepEqual(invalid.messages, [
      { error: "Invalid transport generation" },
    ]);
  }
});

test("hits route to either kit, and the default kit slot can become a synth", () => {
  const kit909 = 159;
  function take(track, lane = 0, velocity = 106) {
    const { sloop, dsp, compare } = matchedInstrument();
    for (const [slot, pan] of [
      [0, -100],
      [7, 100],
    ]) {
      sloop.send("preset", slot, kit909);
      dsp.preset(slot, kit909);
      sloop.send("mixer", slot, { level: 70, pan, mute: false });
      dsp.mixer(slot, 0.7, pan / 100, 0);
    }
    sloop.send("hit", track, lane, velocity);
    dsp.hit(track, lane, velocity);
    return compare(9031);
  }
  const first = take(0);
  const last = take(7);
  assert.ok(peak(first[0]) > peak(first[1]));
  assert.ok(peak(last[1]) > peak(last[0]));
  assert.notDeepEqual(take(0, 2), first);
  assert.notDeepEqual(take(0, 0, 53), first);

  const { sloop, dsp, compare } = matchedInstrument();
  sloop.send("note", 7, 0, 100); // Kit: live notes must not become hits.
  dsp.note(7, 0, 100);
  assert.equal(peak(compare(2432)[0]), 0);
  sloop.send("preset", 7, 0);
  dsp.preset(7, 0);
  sloop.send("hit", 7, 0, 100); // Synth: hits must not become notes.
  dsp.hit(7, 0, 100);
  assert.equal(peak(compare(2432)[0]), 0);
  sloop.send("note", 7, 60, 100);
  dsp.note(7, 60, 100);
  assert.ok(peak(compare(2432)[0]) > 0);
});

test("changing a playing track's role clears its events without restarting its clock", () => {
  const sloop = instrument();
  sloop.send("tempo", 240);
  sloop.send("preset", 0, 0);
  // Pitch 0 would also be a valid drum lane if the old event survived.
  sloop.send("pattern", 0, pattern(7, 2, [[0, 384, 0, 100, 0]]));
  sloop.send("pattern", 7, pattern(5, 4));
  sloop.send("transport", true);
  assert.ok(peak(renderFrames(sloop, 8064)[0]) > 0);
  assert.equal(sloop.meter.voices, 1);
  assert.equal(sloop.positions.at(-1)[0], 2);

  sloop.send("preset", 0, 159);
  assert.throws(
    () =>
      sloop.processor.renderer.send([
        "pattern",
        0,
        pattern(7, 2, [[0, 96, 16, 100, 0]]),
      ]),
    /rejected/,
  );
  assert.equal(peak(renderFrames(sloop, 2432)[0]), 0);
  assert.equal(sloop.meter.voices, 0);
  assert.equal(sloop.positions.at(-1)[0], 3);
  assert.equal(sloop.positions.at(-1)[7], 1);
  // Cross the next loop start: the old pitch must not retrigger as a lane.
  assert.equal(peak(renderFrames(sloop, 15000)[0]), 0);
});

test("Jacquard modulation, filter and each send change PCM like direct WASM", () => {
  const jacquard = 195;
  const source = [1, 8, 119, -3, 0, 0, 0, 0, 0];
  function take({ modulate = false, filter = 2, sends = [0, 0, 0] } = {}) {
    const { sloop, dsp, compare } = matchedInstrument();
    const track = 6;
    sloop.send("preset", track, jacquard);
    dsp.preset(track, jacquard);
    for (const [id, value] of [
      [0, 3],
      [1, 40],
      [4, 84],
      [6, filter],
    ]) {
      sloop.send("param", track, id, value);
      dsp.param(track, id, value);
    }
    if (modulate) {
      sloop.send("modulate", track, 1, source);
      assert.equal(dsp.modulate(track, 1, ...source), 1);
    }
    sloop.send("sends", track, sends);
    assert.equal(dsp.sends(track, ...sends), 1);
    sloop.send("note", track, 60, 100);
    dsp.note(track, 60, 100);
    return compare(32779);
  }
  const dry = take();
  assert.ok(peak(dry[0]) > 0);
  assert.notDeepEqual(take({ modulate: true }), dry);
  assert.notDeepEqual(take({ filter: 3 }), dry);
  for (const sends of [
    [127, 0, 0],
    [0, 127, 0],
    [0, 0, 127],
  ]) {
    assert.notDeepEqual(take({ sends }), dry, `sends ${sends}`);
  }

  const renderer = new Renderer(module, rate);
  assert.throws(
    () => renderer.send(["sends", 7, [0, 0, 128]]),
    /Invalid send level/,
  );
  assert.throws(
    () => renderer.send(["modulate", 6, 1, source]),
    /Invalid Jacquard modulation/,
  );
  renderer.send(["preset", 6, jacquard]);
  assert.throws(
    () => renderer.send(["modulate", 6, 1, [1, 0, 127, 0, 0, 0, 0, 0, 0]]),
    /Invalid Jacquard modulation/,
  );
});

test("Jacquard LFO forwards phase and mode and preserves the reversed factory saw", () => {
  const track = 6;
  const growl = 198;
  function take(source) {
    const { sloop, dsp, compare } = matchedInstrument();
    sloop.send("preset", track, growl);
    dsp.preset(track, growl);
    if (source) {
      sloop.send("lfo", track, 1, source);
      assert.equal(dsp.lfo(track, 1, ...source), 1);
    }
    sloop.send("transport", true);
    dsp.transport(1);
    compare(503);
    sloop.send("note", track, 60, 100);
    dsp.note(track, 60, 100);
    return compare(18013); // Cross several wraps at the factory rate.
  }
  const factory = take();
  assert.ok(peak(factory[0]) > 0);
  const reversed = [3, 123, 0, 0.0625, 0, 0];
  assert.deepEqual(take(reversed), factory);
  assert.deepEqual(take([3, 123, 0, 0.0625, 0, 1]), factory);
  assert.notDeepEqual(take([3, 0, 123, 0.0625, 0, 0]), factory);
  const noteSaw = take([3, 123, 0, -8, 3, 0]);
  assert.notDeepEqual(take([3, 123, 0, -8, 3, 0.25]), noteSaw);
  assert.notDeepEqual(take([3, 123, 0, -8, 2, 0]), noteSaw);
});

test("invalid Jacquard LFO commands leave the sounding route unchanged", () => {
  const { sloop, dsp, compare } = matchedInstrument();
  const track = 6;
  const source = [1, 12, 110, -3, 3, 0.25];
  const reject = (...args) =>
    assert.throws(
      () => sloop.processor.renderer.send(["lfo", ...args]),
      /Invalid Jacquard LFO/,
    );
  reject(track, 1, source); // Not yet a Jacquard track (native rejection).
  sloop.send("preset", track, 195);
  dsp.preset(track, 195);
  sloop.send("lfo", track, 1, source);
  assert.equal(dsp.lfo(track, 1, ...source), 1);
  sloop.send("note", track, 60, 100);
  dsp.note(track, 60, 100);
  assert.ok(peak(compare(2941)[0]) > 0);

  reject(track + 0.5, 1, source);
  reject(track + 2 ** 32, 1, source);
  reject(track, 1.5, source);
  reject(track, 0, source);
  reject(track, 6, source);
  reject(track, 1, source, 0);
  for (const invalid of [
    undefined,
    null,
    new Float32Array(source),
    source.slice(0, 5),
    [...source, 0],
    new Array(6),
  ]) {
    reject(track, 1, invalid);
  }
  for (const [field, invalid] of [
    [0, [0, 5, 1.5, "1"]],
    [1, [-1, 128, 0.5]],
    [2, [-1, 128, 0.5]],
    [3, [0, 0.0099, -0.0099, 32 + 1e-8, -33, Infinity, NaN, "-3"]],
    [4, [-1, 4, 1.5]],
    [5, [-0.01, 1 + 1e-8, Infinity, NaN, "0"]],
  ]) {
    for (const value of invalid) reject(track, 1, source.with(field, value));
  }
  compare(12553);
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
