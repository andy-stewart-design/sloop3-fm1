// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const wasmPath =
  process.env.SLOOP3_WASM ??
  new URL("../build/browser/sloop3.wasm", import.meta.url);
const module = await WebAssembly.compile(await readFile(wasmPath));
const tracks = Array.from({ length: 8 }, (_, i) => i);
const step = 96;
const bar = 16 * step;
const unit = 65536;
const block = 64;

function instrument(bpm) {
  const dsp = new WebAssembly.Instance(module).exports;
  dsp._initialize?.();
  dsp.init();
  assert.equal(dsp.frames(), block);
  assert.equal(dsp.rate(), 44100);
  dsp.tempo(bpm);
  return dsp;
}

// Mirror native float rounding for the block clock, not note scheduling.
function increment(bpm) {
  const f = Math.fround;
  return Math.trunc(f(f(f((bpm * 384) / 60) / 44100) * unit + 0.5)) * block;
}
const crossing = (bpm, bars = 1) =>
  Math.ceil((bars * bar * unit) / increment(bpm));
const whole = (pos) => Math.floor(pos / unit);

function write(
  dsp,
  track,
  {
    length = 16,
    div = 2,
    events = [],
    drums = +(track === 7),
    swing = 0,
    locks = [],
  } = {},
  staged = false,
) {
  const data = new DataView(
    dsp.memory.buffer,
    dsp.pattern_buffer(),
    8 * events.length,
  );
  events.forEach(
    ([tick, duration, pitch, velocity = 100, condition = 0, flags = 1], i) => {
      const at = i * 8;
      data.setUint16(at, tick, true);
      data.setUint16(at + 2, duration, true);
      data.setUint8(at + 4, pitch);
      data.setUint8(at + 5, velocity);
      data.setUint8(at + 6, condition);
      data.setUint8(at + 7, flags);
    },
  );
  new Uint8Array(dsp.memory.buffer, dsp.lock_buffer(), 96).set(locks.flat());
  return staged
    ? dsp.stage_pattern(
        track,
        length,
        div,
        events.length,
        drums,
        swing,
        locks.length,
      )
    : dsp.pattern(track, length, div, events.length, swing, locks.length);
}

function stage(dsp, patterns) {
  for (const track of tracks)
    assert.equal(write(dsp, track, patterns[track], true), 1);
}

function render(dsp, count, expectNoSplit = false) {
  for (let i = 0; i < count; i++) {
    if (expectNoSplit && dsp.split_bar())
      assert.fail(`early split at block ${i + 1}`);
    dsp.render();
  }
}

function split(dsp, description) {
  assert.equal(dsp.split_bar(), 1, description);
  assert.equal(dsp.split_bar(), 0, "a block can only be split once");
}

function pcm(dsp) {
  return new Int32Array(dsp.memory.buffer, dsp.render(), 2 * block);
}

function compare(actual, reference, count, description) {
  let audible = false;
  for (let i = 0; i < count; i++) {
    const got = pcm(actual);
    const expected = pcm(reference);
    for (let sample = 0; sample < got.length; sample++) {
      if (got[sample] !== expected[sample]) {
        assert.fail(
          `${description}: block ${i}, stereo sample ${sample}: ${got[sample]} !== ${expected[sample]}`,
        );
      }
      audible ||= got[sample] !== 0;
    }
    assert.equal(actual.voices(), reference.voices(), description);
  }
  return audible;
}

test("the incoming downbeat alone matches preloaded stereo PCM at every integer tempo", () => {
  for (let bpm = 40; bpm <= 240; bpm++) {
    const actual = instrument(bpm);
    const reference = instrument(bpm);
    const label = `${bpm} BPM`;
    assert.equal(write(actual, 0, { length: 32, events: [[bar, 120, 47]] }), 1);
    assert.equal(
      write(reference, 0, { length: 32, events: [[bar, 120, 71]] }),
      1,
    );
    stage(actual, { 0: { events: [[0, 120, 71]] } });
    actual.transport(1);
    reference.transport(1);
    const before = crossing(bpm) - 1;
    render(actual, before, true);
    render(reference, before);
    assert.equal(actual.voices(), 0, label);
    split(actual, label);
    assert.equal(actual.voices(), 0, label);
    assert.equal(actual.commit_patterns(), 1, label);
    assert.ok(compare(actual, reference, 12, label), label);
    assert.equal(actual.voices(), 1, label);
  }
});

// Global ticks per local step, in ABI division order.
const divisionTicks = [48, 64, 96, 128, 192, 256, 384, 768, 1536, 3072];
const lengths = [1, 5, 7, 12, 16];
const local = (pos, div) =>
  Math.floor((whole(pos) * step) / divisionTicks[div]);
const position = (pos, div, length) =>
  Math.floor(local(pos, div) / step) % length;

test("all 100 division pairs keep elapsed phase and trigger on the new grid", () => {
  const bpm = 225;
  const inc = increment(bpm);
  const boundary = bar * unit;
  for (let old = 0; old < 10; old++) {
    for (const start of [0, 8]) {
      const actual = instrument(bpm);
      const cases = tracks.slice(0, Math.min(8, 10 - start)).map((track) => {
        const div = start + track;
        const oldLength = lengths[(old + track) % lengths.length];
        const length = lengths[(old + div + 2) % lengths.length];
        const at = local(boundary, div);
        assert.equal(write(actual, track, { length: oldLength, div: old }), 1);
        // The 2-bar grid is only halfway through step zero at this swap.
        return {
          track,
          oldLength,
          length,
          div,
          at,
          drums: 0,
          events: [[at % (length * step), 576, 60]],
        };
      });
      actual.preset(7, 0);
      stage(actual, { ...cases, 7: cases[7] ?? { drums: 0 } });
      actual.transport(1);
      const before = crossing(bpm) - 1;
      render(actual, before, true);
      for (const { track, oldLength } of cases) {
        assert.equal(
          actual.position(track),
          position(before * inc, old, oldLength),
        );
      }
      split(actual, `old division ${old}, new group ${start}`);
      assert.equal(actual.commit_patterns(), 1);
      const end = before + Math.ceil((40 * unit) / inc);
      for (let n = before + 1; n <= end; n++) {
        actual.render();
        let voices = 0;
        for (const { track, length, div, at } of cases) {
          const label = `${old}→${div}, length ${length}, block ${n}`;
          assert.equal(
            actual.position(track),
            position(n * inc, div, length),
            label,
          );
          voices += +(local(n * inc, div) > at);
        }
        assert.equal(
          actual.voices(),
          voices,
          `old ${old}, group ${start}, block ${n}`,
        );
      }
      assert.equal(actual.voices(), cases.length);
    }
  }
});

test("successive swaps keep the global clock; the crossing renders with the old tempo increment", () => {
  const actual = instrument(240);
  const reference = instrument(240);
  const first = crossing(240);
  // At 240 BPM the crossing ends at floor tick 1536. A fast increment
  // mistakenly replaced with the 40 BPM increment wouldn't get there.
  assert.equal(whole(first * increment(240)), bar);
  assert.equal(
    write(reference, 0, {
      length: 128,
      events: [
        [bar, 48, 60],
        [2 * bar, 48, 72],
      ],
    }),
    1,
  );
  stage(actual, { 0: { length: 128, events: [[bar, 48, 60]] } });
  actual.transport(1);
  reference.transport(1);
  render(actual, first - 1, true);
  render(reference, first - 1);
  split(actual, "first bar");
  actual.tempo(40);
  assert.equal(actual.commit_patterns(), 1);
  actual.render();
  reference.render();
  reference.tempo(40);
  assert.equal(actual.position(0), 16);
  assert.equal(actual.voices(), 0);
  assert.ok(compare(actual, reference, 12, "after first tempo change"));

  stage(actual, { 0: { length: 128, events: [[2 * bar, 48, 72]] } });
  const next = Math.ceil(
    (2 * bar * unit - first * increment(240)) / increment(40),
  );
  render(actual, next - 13, true);
  render(reference, next - 13);
  split(actual, "second bar");
  actual.tempo(240);
  assert.equal(actual.commit_patterns(), 1);
  actual.render();
  reference.render();
  reference.tempo(240);
  assert.equal(actual.position(0), 32);
  assert.equal(
    actual.voices(),
    reference.voices(),
    "second crossing must not use the faster increment",
  );
  assert.ok(compare(actual, reference, 12, "after second tempo change"));
});

test("an exact zero-remainder crossing still commits before its downbeat", () => {
  const actual = instrument(40);
  const reference = instrument(40);
  const initial = 118;
  const rest = 3736;
  assert.equal(initial * increment(40) + rest * increment(43), bar * unit);
  assert.equal(write(actual, 0, { length: 32, events: [[bar, 96, 49]] }), 1);
  assert.equal(write(reference, 0, { length: 32, events: [[bar, 96, 73]] }), 1);
  stage(actual, { 0: { events: [[0, 96, 73]] } });
  actual.transport(1);
  reference.transport(1);
  for (const dsp of [actual, reference]) {
    render(dsp, initial, dsp === actual);
    dsp.tempo(43);
    render(dsp, rest - 1, dsp === actual);
  }
  split(actual, "exact endpoint");
  assert.equal(actual.commit_patterns(), 1);
  assert.equal(compare(actual, reference, 1, "exact endpoint"), false);
  assert.equal(actual.voices(), 0);
  assert.ok(compare(actual, reference, 12, "next block"));
});

test("a nudged old event in the crossing block survives and incoming conditions use elapsed loop count", () => {
  const bpm = 114;
  const actual = instrument(bpm);
  const reference = instrument(bpm);
  const before = crossing(bpm) - 1;
  assert.equal(whole(before * increment(bpm)), bar - 2);
  assert.equal(whole((before + 1) * increment(bpm)), bar);
  const early = [bar - 1, 96, 49, 100, 2]; // one tick early, notFill
  const downbeat = [0, 96, 73, 100, 0x91]; // second loop of two
  assert.equal(
    write(actual, 0, { events: [[0, 96, 56, 100, 0x91], early] }),
    1,
  );
  assert.equal(
    write(reference, 0, { length: 32, events: [early, [bar, 96, 73]] }),
    1,
  );
  stage(actual, {
    0: { events: [[bar - 1, 96, 80], [0, 96, 84, 100, 1], downbeat] },
  });
  actual.transport(1);
  reference.transport(1);
  render(actual, before, true);
  render(reference, before);
  assert.equal(actual.voices(), 0);
  split(actual, "one tick early");
  assert.equal(actual.voices(), 1);
  assert.equal(actual.commit_patterns(), 1);
  assert.ok(
    compare(actual, reference, 40, "nudged hit and conditional downbeat"),
  );
});

test("the old note releases at tick 1728 and a held live key keeps its owner", () => {
  for (const bpm of [40, 90, 137, 240]) {
    const actual = instrument(bpm);
    const reference = instrument(bpm);
    const long = instrument(bpm);
    const inc = increment(bpm);
    const before = crossing(bpm) - 1;
    for (const dsp of [actual, reference, long]) {
      dsp.preset(0, 195);
      dsp.sends(0, 0, 0, 0);
      assert.equal(
        write(dsp, 0, {
          length: 32,
          events: [[1440, dsp === long ? 900 : 288, 60]],
        }),
        1,
      );
      dsp.transport(1);
      dsp.note(0, 67, 100);
      render(dsp, before);
    }
    stage(actual, { 0: { length: 5 } });
    split(actual, `${bpm} BPM`);
    assert.equal(actual.commit_patterns(), 1);
    const lastBeforeOff = Math.ceil((1729 * unit) / inc) - 1;
    assert.ok(
      compare(
        actual,
        reference,
        lastBeforeOff - before,
        "note held through swap",
      ),
    );
    render(long, lastBeforeOff - before);
    assert.equal(actual.voices(), 2);
    // An overlong reference must depart only after the scheduled note-off.
    let differs = false;
    for (let i = 0; i < 420; i++) {
      const expected = pcm(reference);
      assert.deepEqual(pcm(actual), expected, `release block ${i}`);
      const held = pcm(long);
      differs ||= held.some((sample, j) => sample !== expected[j]);
    }
    assert.ok(differs, "the old voice must not remain held");
    assert.equal(actual.voices(), 1, "the audition voice is still held");
    actual.note(0, 67, 0);
    reference.note(0, 67, 0);
    compare(actual, reference, 420, "original key owner can still release");
    assert.equal(actual.voices(), 0);
  }
});

test("a live division edit keeps a pre-swap gate's original deadline", () => {
  const actual = instrument(120);
  const reference = instrument(120);
  for (const dsp of [actual, reference]) {
    dsp.preset(0, 194);
    // Tick 1717 falls between two ticks of the temporary 2-bar grid.
    assert.equal(write(dsp, 0, { length: 32, events: [[1440, 277, 60]] }), 1);
    dsp.transport(1);
    render(dsp, crossing(120) - 1);
  }
  stage(actual, { 0: { div: 9 } });
  split(actual, "slow incoming clock");
  assert.equal(actual.commit_patterns(), 1);
  assert.ok(compare(actual, reference, 32, "before the live edit"));
  assert.equal(write(actual, 0, { div: 2 }), 1);
  assert.ok(compare(actual, reference, 400, "unchanged release block"));
});

test("an unchanged staged score leaves stereo PCM and the shared FX clock unchanged", () => {
  const bpm = 137;
  const actual = instrument(bpm);
  const reference = instrument(bpm);
  const pattern = {
    length: 7,
    div: 3,
    events: [
      [0, 650, 60],
      [150, 80, 67],
    ],
  };
  for (const dsp of [actual, reference]) {
    dsp.preset(0, 195);
    dsp.sends(0, 127, 127, 127);
    assert.equal(write(dsp, 0, pattern), 1);
    dsp.transport(1);
  }
  stage(actual, { 0: pattern });
  const before = crossing(bpm) - 1;
  render(actual, before, true);
  render(reference, before);
  split(actual, "unchanged score");
  assert.equal(actual.commit_patterns(), 1);
  assert.ok(
    compare(
      actual,
      reference,
      300,
      "unchanged score with sends and modulation",
    ),
  );
});

test("staging is copied and validated against the future kind, and stopped commit is atomic", () => {
  const actual = instrument(240);
  const reference = instrument(240);
  const synth = {
    length: 1,
    div: 0,
    events: [
      [20, 1, 62],
      [0, 288, 60],
    ],
  };
  const kit = { length: 7, div: 4, events: [[0, 1, 0]], drums: 1 };
  assert.equal(write(actual, 1, synth, true), 1);
  assert.equal(actual.commit_patterns(), 0, "not all tracks are staged");
  for (const dsp of [actual, reference]) {
    dsp.transport(1);
    assert.equal(pcm(dsp).some(Boolean), false);
    dsp.transport(0);
  }
  assert.equal(actual.split_bar(), 0);
  stage(actual, {
    0: kit,
    1: { events: [[0, 96, 73]] },
    7: { ...synth, drums: 0 },
  });
  assert.equal(
    write(actual, 1, synth, true),
    1,
    "latest stage replaces an older slot",
  );
  assert.equal(write(actual, 2, { ...kit, events: [[0, 1, 16]] }, true), 0);
  assert.equal(
    actual.commit_patterns(),
    0,
    "kit preset has not been loaded yet",
  );
  for (const dsp of [actual, reference]) {
    dsp.transport(1);
    assert.equal(
      pcm(dsp).some(Boolean),
      false,
      "failed commit left every live track untouched",
    );
    dsp.panic();
    dsp.preset(0, 159);
    dsp.preset(7, 0);
  }
  assert.equal(
    actual.commit_patterns(),
    1,
    "preset change did not erase copied staging",
  );
  assert.equal(write(reference, 0, kit), 1);
  assert.equal(write(reference, 1, synth), 1);
  assert.equal(write(reference, 7, synth), 1);
  assert.equal(actual.position(0), -1);
  assert.equal(actual.voices(), 0);
  actual.transport(1);
  reference.transport(1);
  assert.ok(
    compare(
      actual,
      reference,
      100,
      "stopped promotion installs copied, sorted events",
    ),
  );
});

test("a pending 1/32 repeat retriggers after an earlier note in the same global tick", () => {
  const actual = instrument(120);
  const reference = instrument(120);
  const fresh = [50, 144, 60, 120];
  // At 1/32 the scheduler sees both ticks 50 and 51 in one advance.
  // Spell out the two attacks (48 ticks apart, 3/4 gates) as a PCM oracle.
  for (const dsp of [actual, reference]) {
    dsp.preset(0, 194);
    dsp.param(0, 11, 0);
    const events =
      dsp === actual
        ? [[3, 96, 60, 80, 0, 2], fresh]
        : [[3, 36, 60, 80], fresh, [51, 36, 60, 70]];
    assert.equal(write(dsp, 0, { div: 0, events }), 1);
    dsp.transport(1);
  }
  assert.ok(compare(actual, reference, 96, "repeat velocity and gate"));
  assert.equal(actual.voices(), 0);
});

test("pending repeats of an accented event keep their PCM through removal, division and tempo changes", () => {
  const actual = instrument(120);
  const reference = instrument(120);
  for (const dsp of [actual, reference]) {
    dsp.preset(0, 194);
    dsp.param(0, 11, 0);
    assert.equal(
      write(dsp, 0, {
        length: 32,
        events: [[bar - 12, 96, 60, 100, 0, 4 | 32]],
      }),
      1,
    );
    dsp.transport(1);
    render(dsp, crossing(120) - 1);
    split(dsp, "ratchet started before the bar");
    assert.equal(dsp.voices(), 1);
    dsp.tempo(180);
  }
  stage(actual, { 0: { div: 9, swing: 100 } });
  assert.equal(actual.commit_patterns(), 1);
  assert.ok(
    compare(
      actual,
      reference,
      80,
      "all three pending repeats retain their deadlines",
    ),
  );
  assert.equal(actual.voices(), 0);
});

test("a ratchet added to a full pool sounds like a single attack", () => {
  const actual = instrument(240);
  const reference = instrument(240);
  const grid = { div: 9, swing: 100 }; // 48 local ticks per bar.
  const batch = (tick) => ({
    ...grid,
    length: 1,
    events: Array.from({ length: 128 }, (_, pitch) => [
      tick,
      1,
      pitch,
      80,
      0,
      4,
    ]),
  });
  for (const dsp of [actual, reference]) {
    dsp.preset(0, 194);
    dsp.param(0, 11, 0);
    // Three batches start at local ticks 47, 95 and 143. With full swing
    // their chains last 108 ticks, so all 384 slots are busy at tick 145.
    assert.equal(write(dsp, 0, batch(47)), 1);
    dsp.transport(1);
    const last = {
      ...grid,
      length: 4,
      events: [[145, 1, 60, 80, 0, dsp === actual ? 4 : 1]],
    };
    let rendered = 0;
    for (const [i, pattern] of [batch(95), batch(47), last].entries()) {
      stage(dsp, { 0: pattern });
      const before = crossing(240, i + 1) - 1;
      render(dsp, before - rendered);
      split(dsp, "install the next batch on the bar");
      assert.equal(dsp.commit_patterns(), 1);
      rendered = before;
    }
  }
  // Include every pending attack and all three would-be repeats through tick 253.
  assert.ok(compare(actual, reference, crossing(240, 3), "full ratchet pool"));
});

test("a same-kind preset or kit change cancels outstanding ratchet attacks", () => {
  for (const [track, initial, next, pitch] of [
    [0, 194, 0, 60],
    [7, 153, 154, 0],
  ]) {
    const dsp = instrument(120);
    dsp.preset(track, initial);
    assert.equal(write(dsp, track, { events: [[0, 96, pitch, 100, 0, 4]] }), 1);
    dsp.transport(1);
    render(dsp, 2);
    assert.ok(dsp.voices() > 0);
    dsp.preset(track, next);
    for (let i = 0; i < 96; i++) {
      dsp.render();
      assert.equal(dsp.voices(), 0, `track ${track} at block ${i}`);
    }
  }
});

for (const bpm of [40, 90, 120]) {
  test(`step-zero locks affect the first block of Play at ${bpm} BPM`, () => {
    const before = instrument(bpm);
    const after = instrument(bpm);
    const track = 6;
    const locked = { length: 1, locks: [[0, 15, 32]] }; // Trim −32 on a rest.
    for (const dsp of [before, after]) {
      dsp.preset(track, 194);
      dsp.note(track, 60, 80);
      render(dsp, 20); // A live key is already sounding before the clock starts.
    }
    assert.equal(write(before, track, locked), 1);
    before.transport(1);
    after.transport(1);
    assert.equal(write(after, track, locked), 1);
    assert.ok(
      compare(before, after, 4, `lock before vs after Play at ${bpm} BPM`),
    );
  });
}

test("a staged lock on a rest reconciles mid-step and live removal restores the latest assignment", () => {
  const dsp = instrument(240);
  dsp.preset(0, 194);
  dsp.mixer(0, 0.7, 1, 0);
  const rest = { length: 1, div: 9 };
  assert.equal(write(dsp, 0, rest), 1);
  dsp.transport(1);
  dsp.note(0, 60, 100);
  render(dsp, crossing(240) - 1);
  stage(dsp, { 0: { ...rest, locks: [[0, 49, 0]] } });
  split(dsp, "still on the first step of a two-bar grid");
  assert.equal(dsp.commit_patterns(), 1);
  function dominant(channel) {
    render(dsp, 128);
    const peaks = [0, 0];
    for (let i = 0; i < 8; i++)
      pcm(dsp).forEach((sample, j) => {
        peaks[j % 2] = Math.max(peaks[j % 2], Math.abs(sample));
      });
    assert.equal(dsp.position(0), 0);
    assert.equal(dsp.voices(), 1);
    assert.ok(
      peaks[channel] > 128 && peaks[channel] > 10 * peaks[1 - channel],
      peaks,
    );
  }
  dominant(0);
  assert.equal(write(dsp, 0, { ...rest, locks: [[0, 49, 127]] }), 1);
  dominant(1);
  dsp.mixer(0, 0.7, -1, 0);
  dominant(1); // The base edit must not punch through the lock.
  assert.equal(write(dsp, 0, rest), 1);
  dominant(0);
});
