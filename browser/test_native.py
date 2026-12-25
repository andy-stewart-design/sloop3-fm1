#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Compare the built browser reactor to the same adapter compiled natively."""
from array import array
import ctypes as C
import json
import os
from pathlib import Path
import tempfile
import sys
import struct

sys.dont_write_bytecode = True

from build import BROWSER, BUILD, CFLAGS, EXPORTS, ROOT, WASM, build_native, run, sample_include

# Keep the event stream identical on both runtimes. Node also verifies the
# public ABI; the native runner below supplies the reference PCM and counts.
WASM_RUNNER = r'''
const assert = require('node:assert/strict');
const fs = require('node:fs');
const m = new WebAssembly.Module(fs.readFileSync(process.argv[1]));
const abi = JSON.parse(process.argv[2]);
const names = WebAssembly.Module.exports(m).map(e => e.name);
assert.deepEqual(WebAssembly.Module.imports(m), []);
assert.deepEqual(names.filter(n => n !== '_initialize').sort(), [...abi, 'memory'].sort());
const x = new WebAssembly.Instance(m).exports;
x._initialize?.();
assert.equal(x.memory.buffer.byteLength, 1048576);
assert.throws(() => x.memory.grow(1), RangeError);
assert.equal(x.rate(), 44100);
assert.equal(x.frames(), 64);
assert.equal(x.hit.length, 3);
assert.equal(x.modulate.length, 11);
assert.equal(x.lfo.length, 8);
assert.equal(x.sends.length, 4);
assert.equal(x.bar_due.length, 0);
assert.equal(x.split_bar.length, 0);
assert.equal(x.swing.length, 1);
assert.equal(x.lock_buffer.length, 0);
assert.equal(x.pattern.length, 6);
assert.equal(x.stage_pattern.length, 7);
assert.equal(x.commit_patterns.length, 0);
const cases = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = fs.openSync(process.argv[3], 'w');
const meter = Buffer.alloc(4);
for (const [label, events] of cases) {
  for (const [cmd, ...args] of events) {
    if (cmd === 'render') {
      for (let b = 0; b < args[0]; ++b) {
        const p = x.render();
        fs.writeSync(out, Buffer.from(x.memory.buffer, p, 512));
        const gain = x.limiter();
        assert(gain > 0 && gain <= 1, label);
        meter.writeFloatLE(gain);
        fs.writeSync(out, meter);
      }
    } else if (cmd === 'pattern' || cmd === 'stage_pattern') {
      const [track, steps, div, bytes, expected, count, swing, locks, ...kind] = args;
      new Uint8Array(x.memory.buffer, x.pattern_buffer(), 1024).set(bytes);
      new Uint8Array(x.memory.buffer, x.lock_buffer(), 96).set(locks);
      assert.equal(x[cmd](track, steps, div, count, ...kind, swing, locks.length / 3), expected, label);
    } else if (cmd === 'modulate' || cmd === 'lfo' || cmd === 'sends' ||
               cmd === 'split_bar' || cmd === 'commit_patterns') {
      assert.equal(x[cmd](...args.slice(0, -1)), args.at(-1), label);
    } else if (cmd === 'position') {
      assert.equal(x.position(args[0]), args[1], label);
    } else if (cmd === 'voices') {
      assert.equal(x.voices(), args[0], `${label}: voices at positions ${Array.from({length: 8}, (_, t) => x.position(t))}`);
    } else if (cmd === 'limiter') {
      assert(x.limiter() >= args[0] && x.limiter() <= args[1], label);
    } else {
      x[cmd](...args);
    }
  }
}
fs.closeSync(out);
'''


def cases(synths, kits, jacquard):
    analog = next(id for id, engine, _ in synths if engine == 'ANALOG')
    digital = next(id for id, engine, _ in synths if engine == 'DIGITAL')
    reference = next(id for id, engine, name in synths if (engine, name) == ('ANALOG', 'INIT'))
    acid = next(id for id, engine, name in synths if (engine, name) == ('ANALOG', 'ACID 303'))
    first_kit = kits[0][0]
    yield 'init', [('limiter', 1, 1), ('init',), ('init',), ('voices', 0), ('limiter', 1, 1)]
    yield from eight_track_cases(reference, first_kit, kits[1][0])
    yield from gain_cases(reference)
    for id, engine, name in synths:
        key = 36 if name == 'GM KIT' else 60
        yield f'{engine}/{name}', [
            ('panic',), ('preset', 0, id), ('note', 0, key, 100),
            ('render', 128), ('note', 0, key, 0), ('render', 24)]
    for id, _, name in kits:
        for lane in range(16):
            yield f'{name} lane {lane}', [
                ('panic',), ('preset', 7, id), ('hit', 7, lane, 110), ('render', 32)]
    yield 'switch one track; keep other notes', [
        ('panic',), ('preset', 0, analog), ('preset', 1, analog),
        ('param', 1, 0, 2), ('param', 1, 8, 0), ('param', 1, 15, -12),
        ('note', 0, 55, 100), ('note', 1, 62, 100), ('voices', 2),
        ('preset', -1, analog), ('preset', 8, analog),
        ('preset', 0, -1), ('param', 1, 0, 2147483647), ('param', 1, -1, 0),
        ('note', 7, 36, 127), ('hit', 7, 16, 127), ('hit', 7, 0, 0), ('note', 1, 62, -1),
        ('init',), ('voices', 2), ('render', 16),
        ('preset', 0, digital), ('voices', 1), ('note', 0, 55, 0), ('render', 16),
        ('note', 1, 62, 0), ('panic',), ('voices', 0)]
    yield 'panic silence', [('render', 4)]
    yield 'INIT replaces a sounding mono patch', [
        ('preset', 2, acid), ('note', 2, 48, 127), ('note', 2, 50, 127), ('voices', 1),
        ('render', 32), ('preset', 2, reference), ('voices', 0),
        ('note', 2, 50, 0), ('voices', 0),
        ('note', 2, 60, 127), ('note', 2, 64, 127), ('voices', 2), ('render', 32), ('panic',)]
    yield 'MIDI note-off releases the voice', [
        ('preset', 3, analog), ('param', 3, 11, 0), ('note', 3, 60, 95),
        ('voices', 1), ('render', 16), ('note', 3, 60, 0), ('render', 8), ('voices', 0)]
    yield from sequence_cases(reference, acid, first_kit)
    yield from gesture_cases(reference, acid, first_kit)
    yield from jacquard_cases(jacquard)
    yield from lfo_cases(jacquard[0][0], reference, first_kit)
    # Fill the pool with modulated voices, then steal one from another slot.
    # Change patches 64 frames into the 96-frame fade: no tail should continue
    # reading a replacement patch, and the new note on slot 5 must survive.
    yield 'steal a Jacquard voice and switch patches during the fade', [
        ('panic',), ('preset', 5, reference),
        *(('preset', t, jacquard[0][0]) for t in range(4)),
        *(('mixer', t, 0.05, 0, 0) for t in range(4)),
        *(('note', t, n + t, 90) for t in range(4) for n in range(40, 48)),
        ('render', 64), ('voices', 32), ('note', 5, 63, 110), ('voices', 32), ('render', 1),
        *(('preset', t, reference) for t in range(4)),
        ('voices', 1), ('render', 16), ('voices', 1), ('panic',)]
    yield from replacement_cases(reference, first_kit)


def jacquard_cases(patches):
    # Long enough to hear the slow attacks and note-on and note-off modulation.
    for id, _, name in patches:
        yield f'JACQUARD/{name}', [
            ('panic',), ('preset', 7, id), ('note', 7, 60, 100),
            ('render', 896), ('note', 7, 60, 0), ('render', 288)]

    base = patches[0][0]
    route = (1, 1, 12, 104, 0.25, 0, 0, 0, 0, 0)
    yield 'Jacquard modulate ABI and sequenced restart', [
        ('panic',), ('preset', 7, base),
        ('sends', 8, 20, 30, 80, 0), ('sends', 7, -1, 30, 80, 0), ('sends', 7, 20, 30, 80, 1),
        ('modulate', -1, *route, 0), ('modulate', 8, *route, 0),
        ('modulate', 7, 0, *route[1:], 0), ('modulate', 7, 6, *route[1:], 0),
        ('modulate', 7, 1, 99, *route[2:], 0), ('modulate', 7, *route, 1),
        load(7, 4, 2, (0, 96, 60, 100, 0)), ('transport', 1), ('render', 96),
        ('transport', 1), ('render', 96),
        ('modulate', 7, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1), ('render', 64),
        ('preset', 7, base), ('transport', 1), ('render', 96), ('panic',), load(7, 16, 2)]


def lfo_cases(base, reference, kit):
    # Clear the kit pattern left by the sequence tests before restarting Play.
    for mode in range(4):
        for period in (0.125, -7.3):
            route = (7, 1, mode + 1, 110, 12, period, mode, 0.27)
            yield f'Jacquard LFO mode {mode}, period {period}: live and sequenced', [
                ('panic',), load(4, 16, 2), ('preset', 7, base), ('mixer', 7, 0.7, 0, 0),
                load(7, 16, 2, (0, 384, 67, 90, 0), (48, 336, 71, 90, 0)),
                ('tempo', 97), ('lfo', *route, 1), ('note', 7, 60, 100),
                ('voices', 1), ('render', 41), ('transport', 1), ('render', 8), ('voices', 2),
                ('tempo', 193), ('render', 70), ('voices', 3),
                ('transport', 1), ('render', 41), ('transport', 0),
                ('tempo', 73), ('render', 21), ('note', 7, 60, 0), ('render', 40)]

    route = (7, 4, 3, 127, 0, -32, 3, 1)
    invalid = [
        (0, (-1, 8, 5, 6)),             # track bounds, non-Jacquard, kit
        (1, (0, 6)),                    # unsupported targets
        (2, (0, 5)),                    # legacy clear/envelope are not LFO waves
        (3, (-1, 12.5, 'NaN')),
        (4, (128, 0.5, 'Infinity')),
        (5, (0, 0.009, -32.01, 'NaN', 'Infinity')),
        (6, (-1, 4)),
        (7, (-0.01, 1.01, 'NaN', 'Infinity')),
    ]
    yield 'Jacquard LFO rejects invalid writes during a held note', [
        ('panic',), ('preset', 7, base), ('preset', 5, reference), ('preset', 6, kit),
        ('lfo', *route, 1), ('note', 7, 57, 100), ('render', 48),
        *(('lfo', *route[:i], value, *route[i + 1:], 0)
          for i, values in invalid for value in values),
        ('voices', 1), ('render', 64), ('panic',), load(7, 16, 2)]

    yield 'steal Jacquard voices with per-note LFOs and render their tails', [
        ('preset', 5, reference),
        *(('preset', t, base) for t in range(4)),
        *(('mixer', t, 0.05, 0, 0) for t in range(4)),
        *(('lfo', t, 1, 2, 12, 110, 0.125 if t % 2 else -7.3, 3, 0.27, 1) for t in range(4)),
        *(event for t in range(4) for event in
          [*(('note', t, n, 90) for n in range(40, 48)), ('render', 16)]),
        ('voices', 32), ('note', 5, 63, 110), ('voices', 32), ('render', 1),
        ('tempo', 211), ('note', 5, 65, 110), ('voices', 32), ('render', 4),
        ('panic',), ('tempo', 120)]


def load(track, steps, division, *events, valid=1, count=None, swing=0, locks=()):
    packed = b''.join(struct.pack('<HHBBBB', *(event if len(event) == 6 else (*event, 1))) for event in events)
    return ('pattern', track, steps, division, list(packed), valid,
            len(events) if count is None else count, swing, [x for lock in locks for x in lock])


def stage(track, steps, division, drums, *events, **options):
    _, *args = load(track, steps, division, *events, **options)
    return ('stage_pattern', *args, drums)


def gesture_cases(reference, acid, kit):
    yield 'ratchet survives removal and division change, but not mute', [
        ('panic',), *(load(t, 16, 2) for t in range(8)),
        ('tempo', 120), ('swing', 0), ('preset', 0, reference), ('param', 0, 11, 0),
        ('mixer', 0, 0.7, 0, 0), load(0, 2, 2, (0, 96, 60, 96, 0, 4 | 32)),
        ('transport', 1), ('render', 1), ('voices', 1),
        load(0, 2, 9), ('render', 19), ('voices', 0), ('render', 9), ('voices', 1),
        ('mixer', 0, 0.7, 0, 1), ('render', 2), ('mixer', 0, 0.7, 0, 0),
        ('render', 100), ('voices', 0), ('panic',)]

    yield 'swing, slide, accent and rest locks render on both reactors', [
        ('preset', 0, acid), ('preset', 7, kit), ('swing', 30),
        load(0, 4, 2, (0, 128, 60, 96, 0, 1 | 16), (96, 32, 64, 96, 0, 1 | 32),
             swing=25, locks=((0, 8, 61), (1, 15, 64), (1, 49, 96), (2, 53, 80))),
        load(7, 4, 2, (96, 48, 0, 100, 0, 2 | 32),
             swing=50, locks=((0, 51, 20), (1, 48, 100))),
        load(7, 4, 2, (0, 48, 0, 100, 0, 2 | 16), valid=0),
        load(0, 4, 2, (0, 48, 60, 100, 0, 5), valid=0),
        load(0, 4, 2, swing=101, valid=0),
        load(0, 4, 2, locks=((0, 48, 0), (0, 48, 127)), valid=0),
        load(7, 4, 2, locks=((0, 8, 100),), valid=0),
        ('transport', 1), ('render', 128),
        load(0, 4, 2, locks=((1, 49, 15),)), ('render', 128),
        ('panic',), ('swing', 0), load(0, 16, 2), load(7, 16, 2)]


def replacement_cases(reference, kit):
    yield 'stopped promotion validates all slots and stages future kinds', [
        ('panic',), ('split_bar', 0), ('commit_patterns', 0),
        *(('preset', t, reference) for t in range(8)),
        *(load(t, 16, 2) for t in range(8)),
        stage(8, 16, 2, 0, valid=0), stage(0, 0, 2, 0, valid=0),
        stage(0, 16, 10, 0, valid=0), stage(0, 16, 2, 2, valid=0),
        stage(0, 16, 2, 0, valid=0, count=129),
        stage(0, 16, 2, 1, (0, 96, 16, 100, 0), valid=0),
        stage(0, 16, 2, 0, (1536, 96, 60, 100, 0), valid=0),
        stage(0, 16, 2, 0, (0, 0, 60, 100, 0), valid=0),
        stage(0, 16, 2, 0, (0, 96, 60, 100, 3), valid=0),
        stage(0, 16, 2, 1, (76, 1, 15, 100, 0), (0, 96, 0, 100, 0)),
        *(stage(t, 5, 0, 0, (0, 192, 50 + t, 100, 0)) for t in range(1, 7)),
        ('commit_patterns', 0), stage(7, 7, 2, 0, (96, 96, 60, 100, 0)),
        stage(7, 3, 2, 0, (0, 96, 60, 100, 0)), ('commit_patterns', 0),
        ('transport', 1), ('render', 1), ('voices', 0),
        ('preset', 0, kit), ('panic',), ('commit_patterns', 1), ('commit_patterns', 0),
        ('position', 0, -1), ('voices', 0), ('transport', 1), ('render', 1), ('voices', 8),
        ('render', 44), ('position', 0, 0), ('position', 7, 0), ('position', 6, 1), ('panic',)]

    yield 'split excludes downbeat and preserves held gates and independent phase', [
        *(('preset', t, reference) for t in range(8)),
        ('param', 0, 11, 0), ('tempo', 120),
        load(0, 32, 2, (1440, 288, 60, 100, 0)), load(1, 16, 2, (0, 300, 61, 100, 0)),
        load(2, 7, 2), load(3, 16, 2, (1535, 500, 65, 100, 0)),
        *(load(t, 16, 2) for t in range(4, 8)),
        ('transport', 1), ('render', 1377), ('voices', 1), ('position', 2, 1), ('split_bar', 0),
        stage(0, 32, 9, 0), stage(1, 16, 2, 0, (0, 300, 62, 100, 0)),
        stage(2, 5, 2, 0), stage(3, 16, 2, 0, (1535, 96, 69, 100, 0)),
        *(stage(t, 16, 2, 0) for t in range(4, 8)),
        ('render', 1), ('voices', 1), ('split_bar', 1), ('split_bar', 0), ('voices', 2),
        ('position', 2, 2), ('commit_patterns', 1), ('voices', 2), ('position', 2, 1),
        ('render', 1), ('voices', 2), ('render', 1), ('voices', 3),
        # 1729 is the original global exclusive-end threshold. A rounded local
        # deadline on 2BAR would release at tick 1760 instead.
        ('render', 171), ('voices', 3), ('render', 12), ('voices', 2), ('panic',)]

    yield 'split block uses old tempo remainder and the next block uses new tempo', [
        ('tempo', 144),
        load(0, 16, 2, (0, 500, 60, 100, 145)),  # only the old second loop's downbeat
        *(load(t, 16, 2) for t in range(1, 8)),
        stage(0, 16, 2, 0, (0, 500, 62, 100, 0), (1, 500, 64, 100, 0), (2, 500, 66, 100, 0)),
        *(stage(t, 16, 2, 0) for t in range(1, 8)),
        ('transport', 1), ('render', 1148), ('voices', 0), ('split_bar', 1), ('voices', 0),
        ('tempo', 240), ('commit_patterns', 1), ('render', 1), ('voices', 1),
        ('render', 1), ('voices', 3), ('panic',)]


def eight_track_cases(reference, kit, other_kit):
    yield 'boot: seven synths, kit on eighth track', [
        *(('note', t, 60, 100) for t in range(7)),
        ('note', 7, 60, 100), ('hit', 6, 0, 100), ('hit', 8, 0, 100), ('voices', 7),
        load(6, 16, 2, (0, 96, 127, 100, 0)), load(7, 16, 2, (0, 96, 16, 100, 0), valid=0),
        ('hit', 7, 0, 100), ('voices', 8), ('render', 4), ('panic',)]

    yield 'eight simultaneous sequenced tracks with independent divisions and lengths', [
        ('tempo', 240),
        *(('preset', t, reference) for t in range(7)),
        *(load(t, t + 2, t % 3, (0, 12288, 55 + t, 100, 0)) for t in range(7)),
        ('preset', 7, kit), load(7, 2, 0, (0, 12288, 0, 100, 0)),
        load(8, 16, 2, valid=0), ('transport', 1), ('position', 8, -1),
        ('render', 1), ('voices', 8), ('render', 53),
        *(('position', t, step) for t, step in enumerate([0, 1, 1, 2, 1, 1, 2, 0])),
        ('panic',), *(load(t, 16, 2) for t in range(8))]

    # Track 6's synth event fits in the kit's lane range; it must still be
    # removed. Track 7's kit event would be legal MIDI and must also disappear.
    yield 'two independent kits; conversions keep phase and discard both event kinds', [
        ('preset', 6, reference), ('preset', 7, kit),
        load(6, 3, 0, (0, 12288, 0, 100, 0)), load(7, 4, 2, (0, 12288, 0, 100, 0)),
        load(5, 5, 2, (0, 12288, 60, 100, 0)), ('transport', 1), ('render', 1), ('voices', 3),
        ('render', 23), ('position', 6, 1), ('position', 7, 0),
        ('preset', 6, kit), ('position', 6, 1), ('voices', 2),
        load(6, 3, 0, (0, 96, 60, 100, 0), valid=0), ('note', 6, 0, 100),
        ('hit', 6, 0, 100), ('hit', 7, 0, 100), ('voices', 4), ('render', 1),
        ('preset', 7, other_kit), ('voices', 2),
        ('preset', 6, kit), ('voices', 1),  # drop the live hit before checking retriggers
        ('transport', 1), ('render', 1), ('voices', 2),  # only tracks 5 and 7 retrigger
        ('render', 45), ('position', 6, 2), ('position', 7, 1),
        ('preset', 7, reference), ('position', 7, 1),
        ('hit', 7, 0, 100), ('voices', 1), ('note', 7, 60, 100), ('voices', 2),
        ('transport', 1), ('preset', 7, reference), ('render', 1), ('voices', 1),
        ('render', 130), ('position', 6, 0), ('position', 7, 3),
        ('panic',), load(5, 16, 2), load(6, 16, 2), load(7, 16, 2),
        ('preset', 6, reference), ('preset', 7, kit), ('tempo', 120)]

    yield 'kit choke groups are local to their track', [
        ('preset', 6, kit), ('preset', 7, kit), ('hit', 6, 5, 100), ('hit', 7, 5, 100),
        ('voices', 2), ('render', 1), ('hit', 6, 4, 100), ('voices', 2),
        ('preset', 6, reference), ('voices', 1), ('render', 4), ('panic',)]

    yield 'converted eighth track retains mute and pan', [
        ('mixer', 7, 0.45, 1, 1), ('preset', 7, reference),
        load(7, 4, 2, (0, 96, 60, 100, 0)), ('transport', 1), ('render', 100), ('voices', 0),
        ('transport', 0), ('note', 7, 60, 120), ('render', 16),
        ('panic',), ('mixer', 7, 0, 0, 0), ('render', 400)]

    yield 'converted eighth track retains zero level', [
        ('preset', 7, kit), load(7, 4, 2, (0, 96, 0, 100, 0)),
        ('transport', 1), ('render', 4), ('voices', 1),
        ('panic',), ('mixer', 7, 0.7, 0, 0), load(7, 16, 2)]


def sequence_cases(reference, acid, kit):
    lead = (0, 12288, 60, 127, 0)
    nudged = (48, 1, 64, 83, 0)
    yield 'native nudge, overlap, exact short length, positions, live pattern edits', [
        ('panic',), ('position', 0, -1), ('tempo', 120), ('preset', 0, reference), ('param', 0, 11, 0),
        load(0, 2, 2, nudged, lead), load(1, 5, 0),
        ('transport', 1), ('position', 0, 0), ('position', -1, -1),
        ('render', 43), ('voices', 1), ('render', 1), ('voices', 2),
        ('render', 6), ('voices', 1), ('position', 0, 0), ('position', 1, 1),
        load(0, 2, 2, lead, nudged), ('voices', 1),  # equivalent upload
        load(0, 2, 2, (192, 1, 60, 127, 0), valid=0),
        load(0, 2, 2, valid=0, count=129), load(0, 2, 2, (1, 0, 60, 127, 0), valid=0),
        ('render', 40), ('position', 0, 1), ('position', 1, 2), ('voices', 1),
        load(1, 6, 2), ('position', 1, 1), ('position', 0, 1),
        ('tempo', 30), ('render', 120), ('position', 0, 1), ('position', 1, 1),
        ('tempo', 120), ('render', 48), ('position', 0, 0), ('position', 1, 2), ('voices', 1),
        load(0, 2, 2), ('render', 8), ('voices', 1), ('position', 1, 2),
        ('transport', 0), ('position', 0, -1), ('position', 1, -1)]

    yield 'wrapped early nudge before loop; note lasts beyond the loop', [
        load(0, 1, 2, (90, 250, 60, 127, 1)), ('fill', 1), ('transport', 1),
        ('render', 81), ('voices', 0), ('render', 1), ('voices', 1), ('fill', 0),
        ('render', 120), ('voices', 1), ('render', 112), ('voices', 0),
        ('transport', 0)]

    yield 'stop, mute and preset changes preserve other tracks; live owner is independent', [
        ('panic',), ('preset', 0, reference), ('preset', 1, reference), ('preset', 2, reference),
        ('preset', 3, reference), ('param', 0, 11, 0), ('param', 1, 11, 0),
        load(0, 2, 2, lead, (96, 96, 67, 100, 0)), load(1, 2, 2, lead),
        load(2, 4, 2, (0, 96, 53, 80, 0)), load(3, 4, 2, (0, 96, 56, 90, 0)),
        ('note', 0, 60, 100), ('transport', 1), ('render', 8), ('voices', 5),
        ('note', 0, 60, 0), ('render', 8), ('voices', 4), ('note', 0, 60, 100),
        ('mixer', 0, 0.7, 0, 1), ('render', 8), ('voices', 4),
        ('mixer', 0, 0.7, 0, 0), ('render', 4), ('voices', 4),
        ('preset', 1, acid), ('voices', 3), ('preset', 1, reference),
        ('render', 60), ('position', 0, 1), ('voices', 4),
        ('transport', 1), ('position', 0, 0), ('render', 8),
        ('transport', 0), ('render', 180), ('voices', 1),
        ('panic',), ('voices', 0), ('position', 0, -1)]

    yield 'mono sequenced note releases back to held live note', [
        ('preset', 0, acid), ('param', 0, 11, 0), load(0, 2, 2, lead),
        ('note', 0, 55, 95), ('transport', 1), ('render', 8), ('voices', 4),
        ('transport', 0), ('render', 180), ('voices', 1),
        ('note', 0, 55, 0), ('render', 8), ('voices', 0)]

    yield 'drum conditions per lane, fill latch and fast tempo', [
        load(0, 2, 2), load(1, 2, 2), load(2, 2, 2), load(3, 2, 2), ('preset', 4, kit),
        load(4, 4, 2, (0, 96, 16, 100, 0), valid=0),
        load(4, 4, 2, (0, 96, 0, 100, 1), (0, 96, 1, 110, 2), (0, 96, 2, 90, 1)),
        ('tempo', 300), ('fill', 0), ('transport', 1), ('render', 1), ('voices', 1),
        ('render', 43), ('position', 4, 1), ('panic',), ('position', 4, -1),
        ('fill', 1), ('transport', 1), ('render', 1), ('voices', 2),
        ('mixer', 4, 0.8, -0.5, 1), ('render', 8), ('position', 4, 0), ('panic',),
        ('mixer', 4, 0.7, 0, 0), ('fill', 0), ('tempo', 120)]

    yield 'hard pan and track level', [
        ('preset', 0, reference), ('mixer', 0, 0.45, -1, 0), ('render', 100),
        ('note', 0, 60, 120), ('render', 32), ('mixer', 0, 0, 1, 0), ('render', 160)]
    yield 'track level zero', [('render', 8)]
    yield 'hard right after preset switch', [
        ('mixer', 0, 0.45, 1, 0), ('preset', 0, reference), ('note', 0, 60, 120),
        ('render', 160), ('render', 16)]


def gain_cases(reference):
    notes = [('note', track, key, 127) for track in range(4) for key in range(48, 56)]
    yield 'boosted mix engages limiter', [
        ('mix_gain', 2), ('mix_gain', 'NaN'), ('mix_gain', 'Infinity'), ('mix_gain', 3),
        ('master', 1), ('master', -1), ('master', 2), ('master', '-Infinity'), ('master', 'NaN'),
        *(('preset', track, reference) for track in range(4)), *notes,
        ('voices', 32), ('render', 32), ('limiter', 0, 0.99), ('master', 0), ('render', 1)]
    yield 'master settles to silence', [('render', 400)]  # peaks during the ramp
    yield 'master muted', [('render', 4)]
    yield 'restore default gains', [
        ('panic',), ('mix_gain', 1), ('master', 0.8), ('note', 3, 60, 127), ('render', 128)]


def preset_cases(tmp):
    enum = tmp / 'test_presets'
    build_native(enum, ROOT / 'app/engdesc.c', BROWSER / 'test_presets.c')
    synths, kits, jacquard = [], [], []
    by_kind = {'DRUM': kits, 'JACQUARD': jacquard}
    for line in run(enum, capture_output=True, text=True).stdout.splitlines():
        id, engine, name = line.split('\t', 2)
        by_kind.get(engine, synths).append((int(id), engine, name))
    assert len(synths) == 158 and len(kits) == 37
    assert len({engine for _, engine, _ in synths}) == 13
    assert {id for id, _, _ in synths + kits} == set(range(195))
    assert (194, 'ANALOG', 'INIT') in synths
    assert [id for id, _, _ in jacquard] == list(range(195, 209))
    return list(cases(synths, kits, jacquard))


def main():
    if not WASM.is_file():
        sys.exit('Run python3 browser/build.py first.')
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        tmp = Path(temp)
        gestures = tmp / 'gestures'
        run(os.environ.get('CC', 'clang'), *CFLAGS, ROOT / 'seq/seq.c', ROOT / 'seq/test_gestures.c', '-o', gestures)
        run(gestures)
        suite = preset_cases(tmp)
        sample_include(tmp)
        lib = tmp / 'native.so'
        build_native(lib, '-shared', '-fPIC', adapter_include=tmp)
        native = C.CDLL(str(lib))
        native.render.restype = C.POINTER(C.c_int32 * 128)
        native.limiter.restype = C.c_float
        native.pattern_buffer.restype = C.POINTER(C.c_uint8 * 1024)
        native.lock_buffer.restype = C.POINTER(C.c_uint8 * 96)
        native.swing.argtypes = [C.c_int]
        native.swing.restype = None
        native.pattern.argtypes = [C.c_int] * 6
        native.stage_pattern.argtypes = [C.c_int] * 7
        native.mixer.argtypes = [C.c_int, C.c_float, C.c_float, C.c_int]
        native.mixer.restype = None
        native.hit.argtypes = [C.c_int, C.c_int, C.c_int]
        native.hit.restype = None
        native.modulate.argtypes = [C.c_int] * 3 + [C.c_float] * 7 + [C.c_int]
        native.modulate.restype = C.c_int
        native.lfo.argtypes = [C.c_int] * 3 + [C.c_float] * 3 + [C.c_int, C.c_float]
        native.lfo.restype = C.c_int
        for setter in (native.master, native.mix_gain):
            setter.argtypes = [C.c_float]
            setter.restype = None
        assert native.rate() == 44100 and native.frames() == 64
        wasm_pcm = tmp / 'wasm.pcm'
        run('node', '-e', WASM_RUNNER, WASM, json.dumps(EXPORTS), wasm_pcm,
            input=json.dumps(suite), text=True)
        worst = 0
        with wasm_pcm.open('rb') as stream:
            for label, events in suite:
                peak = error = 0
                channel_peaks = (0, 0)
                for cmd, *args in events:
                    if cmd == 'render':
                        for _ in range(args[0]):
                            a = native.render().contents
                            b = array('i', stream.read(512))
                            if sys.byteorder != 'little':
                                b.byteswap()
                            assert len(b) == len(a), label
                            assert all(-8388608 <= x <= 8388607 for x in b), label
                            meter = array('f', stream.read(4))
                            if sys.byteorder != 'little':
                                meter.byteswap()
                            assert abs(native.limiter() - meter[0]) <= 1e-5, label
                            peak = max(peak, max(map(abs, b)))
                            channel_peaks = tuple(max(map(abs, b[c::2])) for c in range(2))
                            if label == 'hard pan and track level' and args[0] == 32:
                                assert channel_peaks[0] > 128 and channel_peaks[1] * 100 < channel_peaks[0], channel_peaks
                            if label == 'converted eighth track retains mute and pan' and args[0] == 16:
                                assert channel_peaks[1] > 128 and channel_peaks[0] * 100 < channel_peaks[1], channel_peaks
                            error = max(error, max(abs(x - y) for x, y in zip(a, b)))
                    elif cmd in ('pattern', 'stage_pattern'):
                        track, steps, div, data, expected, count, swing, locks, *kind = args
                        native.pattern_buffer().contents[:len(data)] = data
                        native.lock_buffer().contents[:len(locks)] = locks
                        assert getattr(native, cmd)(track, steps, div, count, *kind, swing, len(locks) // 3) == expected, label
                    elif cmd == 'lfo':
                        values = [float(arg) if isinstance(arg, str) else arg for arg in args[:-1]]
                        assert native.lfo(*values) == args[-1], label
                    elif cmd in ('modulate', 'sends', 'split_bar', 'commit_patterns'):
                        assert getattr(native, cmd)(*args[:-1]) == args[-1], label
                    elif cmd == 'position':
                        assert native.position(args[0]) == args[1], label
                    elif cmd == 'voices':
                        assert native.voices() == args[0], label
                    elif cmd == 'limiter':
                        assert args[0] <= native.limiter() <= args[1], label
                    elif cmd in ('master', 'mix_gain'):
                        getattr(native, cmd)(float(args[0]))
                    else:
                        getattr(native, cmd)(*args)
                if label in ('panic silence', 'master muted'):
                    assert peak == error == 0, (label, peak, error)
                elif label in ('track level zero', 'converted eighth track retains zero level'):
                    assert peak <= 8, (label, peak)  # master DC blocker can leave a short residual
                elif label != 'init':
                    assert peak > 128, (label, 'silent', peak)
                if label == 'hard right after preset switch':
                    assert channel_peaks[0] * 100 < channel_peaks[1] and channel_peaks[1] > 128, channel_peaks
                assert error <= 32, (label, '24-bit PCM peak error', error)
                worst = max(error, worst)
            assert not stream.read(1)
        print(f'{len(suite)} cases passed; worst native/WASM difference: {worst} PCM counts')


if __name__ == '__main__':
    main()
