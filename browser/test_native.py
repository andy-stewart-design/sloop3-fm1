#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Compare the built browser reactor to the same adapter compiled natively."""
from array import array
import ctypes as C
import json
from pathlib import Path
import tempfile
import sys
import struct

sys.dont_write_bytecode = True

from build import BROWSER, BUILD, EXPORTS, ROOT, WASM, build_native, run, sample_include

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
    } else if (cmd === 'pattern') {
      const [track, steps, div, bytes, expected, count = bytes.length / 8] = args;
      new Uint8Array(x.memory.buffer, x.pattern_buffer(), 1024).set(bytes);
      assert.equal(x.pattern(track, steps, div, count), expected, label);
    } else if (cmd === 'position') {
      assert.equal(x.position(args[0]), args[1], label);
    } else if (cmd === 'voices') {
      assert.equal(x.voices(), args[0], `${label}: voices at positions ${[0, 1, 2, 3, 4].map(x.position)}`);
    } else if (cmd === 'limiter') {
      assert(x.limiter() >= args[0] && x.limiter() <= args[1], label);
    } else {
      x[cmd](...args);
    }
  }
}
fs.closeSync(out);
'''


def cases(synths, kits):
    analog = next(id for id, engine, _ in synths if engine == 'ANALOG')
    digital = next(id for id, engine, _ in synths if engine == 'DIGITAL')
    reference = next(id for id, engine, name in synths if (engine, name) == ('ANALOG', 'INIT'))
    acid = next(id for id, engine, name in synths if (engine, name) == ('ANALOG', 'ACID 303'))
    first_kit = kits[0][0]
    yield 'init', [('limiter', 1, 1), ('init',), ('init',), ('voices', 0), ('limiter', 1, 1)]
    yield from gain_cases(reference)
    for id, engine, name in synths:
        key = 36 if name == 'GM KIT' else 60
        yield f'{engine}/{name}', [
            ('panic',), ('preset', 0, id), ('note', 0, key, 100),
            ('render', 128), ('note', 0, key, 0), ('render', 24)]
    for id, _, name in kits:
        for lane in range(16):
            yield f'{name} lane {lane}', [
                ('panic',), ('preset', 4, id), ('hit', lane, 110), ('render', 32)]
    yield 'switch one track; keep other notes', [
        ('panic',), ('preset', 0, analog), ('preset', 1, analog),
        ('param', 1, 0, 2), ('param', 1, 8, 0), ('param', 1, 15, -12),
        ('note', 0, 55, 100), ('note', 1, 62, 100), ('voices', 2),
        ('preset', -1, analog), ('preset', 0, first_kit), ('preset', 4, analog),
        ('preset', 0, -1), ('param', 1, 0, 2147483647), ('param', 1, -1, 0),
        ('note', 4, 36, 127), ('hit', 16, 127), ('hit', 0, 0), ('note', 1, 62, -1),
        ('init',), ('voices', 2), ('render', 16),
        ('preset', 0, digital), ('voices', 1), ('note', 0, 55, 0), ('render', 16),
        ('note', 1, 62, 0), ('panic',), ('voices', 0)]
    yield 'panic silence', [('render', 4)]
    yield 'INIT replaces a sounding mono patch', [
        ('preset', 2, acid), ('note', 2, 48, 127), ('note', 2, 50, 127), ('voices', 1),
        ('render', 32), ('preset', 2, reference), ('voices', 0),
        ('note', 2, 50, 0), ('voices', 0), ('preset', 4, reference),
        ('note', 2, 60, 127), ('note', 2, 64, 127), ('voices', 2), ('render', 32), ('panic',)]
    yield 'MIDI note-off releases the voice', [
        ('preset', 3, analog), ('param', 3, 11, 0), ('note', 3, 60, 95),
        ('voices', 1), ('render', 16), ('note', 3, 60, 0), ('render', 8), ('voices', 0)]
    yield from sequence_cases(reference, acid, first_kit)


def load(track, steps, division, *events, valid=1, count=None):
    packed = b''.join(struct.pack('<HHBBBB', *event, 1) for event in events)
    return ('pattern', track, steps, division, list(packed), valid, len(events) if count is None else count)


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
        load(0, 2, 2), ('render', 8), ('voices', 0), ('position', 1, 2),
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
        ('render', 32), ('limiter', 0, 0.99), ('master', 0), ('render', 1)]
    yield 'master settles to silence', [('render', 400)]  # peaks during the ramp
    yield 'master muted', [('render', 4)]
    yield 'restore default gains', [
        ('panic',), ('mix_gain', 1), ('master', 0.8), ('note', 3, 60, 127), ('render', 128)]


def preset_cases(tmp):
    enum = tmp / 'test_presets'
    build_native(enum, ROOT / 'app/engdesc.c', BROWSER / 'test_presets.c')
    synths, kits = [], []
    for line in run(enum, capture_output=True, text=True).stdout.splitlines():
        id, engine, name = line.split('\t', 2)
        (kits if engine == 'DRUM' else synths).append((int(id), engine, name))
    assert len(synths) == 158 and len(kits) == 37
    assert len({engine for _, engine, _ in synths}) == 13
    assert {id for id, _, _ in synths + kits} == set(range(195))
    assert (194, 'ANALOG', 'INIT') in synths
    suite = list(cases(synths, kits))
    assert len(suite) == 767
    return suite


def main():
    if not WASM.is_file():
        sys.exit('Run python3 browser/build.py first.')
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        tmp = Path(temp)
        suite = preset_cases(tmp)
        sample_include(tmp)
        lib = tmp / 'native.so'
        build_native(lib, '-shared', '-fPIC', adapter_include=tmp)
        native = C.CDLL(str(lib))
        native.render.restype = C.POINTER(C.c_int32 * 128)
        native.limiter.restype = C.c_float
        native.pattern_buffer.restype = C.POINTER(C.c_uint8 * 1024)
        native.mixer.argtypes = [C.c_int, C.c_float, C.c_float, C.c_int]
        native.mixer.restype = None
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
                            error = max(error, max(abs(x - y) for x, y in zip(a, b)))
                    elif cmd == 'pattern':
                        track, steps, div, data, expected, count = args
                        native.pattern_buffer().contents[:len(data)] = data
                        assert native.pattern(track, steps, div, count) == expected, label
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
                elif label == 'track level zero':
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
