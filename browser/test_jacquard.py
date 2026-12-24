#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Native Jacquard regressions; optionally compare against original LOOM-8.

Pass a LOOM-8 checkout at 1e1f17d (with its base submodule) for the independent
raw oscillator comparison instead. Ordinary tests use only the browser fork.
"""
import argparse
from array import array
import ctypes as C
from itertools import count
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True

from build import BROWSER, build_native, sample_include

JACQUARD = 195
INIT = 194
SINE, TRIANGLE, SAW, SQUARE, ENVELOPE = range(1, 6)
AUTO, TRANSPORT, FREE, NOTE = range(4)


def regression(tmp):
    sample_include(tmp)
    lib = tmp / 'native.so'
    build_native(lib, '-shared', '-fPIC', adapter_include=tmp)
    serial = count()

    def rig(preset=JACQUARD):
        # init is deliberately idempotent. Use a fresh reactor for each take so
        # clocks, voice allocation and shared effects start in the same state.
        fresh = tmp / f'native-{next(serial)}.so'
        shutil.copyfile(lib, fresh)
        x = C.CDLL(str(fresh))
        x.render.restype = C.POINTER(C.c_int32 * 128)
        x.modulate.argtypes = [C.c_int] * 3 + [C.c_float] * 7 + [C.c_int]
        x.lfo.argtypes = [C.c_int] * 3 + [C.c_float] * 3 + [C.c_int, C.c_float]
        x.master.argtypes = [C.c_float]
        for setter in (x.init, x.preset, x.param, x.master, x.note, x.tempo, x.transport):
            setter.restype = None
        x.init()
        x.preset(7, preset)
        x.param(7, 4, 84)  # clear the preset envelope on cutoff
        x.param(7, 0, 3)   # vowel table: scan differences are clearly audible
        return x

    def render(x, blocks):
        left = array('i')
        for _ in range(blocks):
            left.extend(x.render().contents[::2])
        return left

    def route(x, knob, kind, low, high, period=0, a=0, d=0, s=0, r=0, loop=0):
        assert x.modulate(7, knob, kind, low, high, period, a, d, s, r, loop) == 1

    def timed(period, slow=False):
        x = rig()
        if period:
            route(x, 1, SQUARE, 15, 95, period)
        else:
            x.param(7, 1, 95)
        x.transport(1)
        x.note(7, 60, 100)
        render(x, 86)
        if slow:
            x.tempo(60)
        return render(x, 282)

    static = timed(0)
    hz, bars, slowed = timed(-2), timed(0.25), timed(0.25, slow=True)
    assert hz == timed(-2, slow=True), 'Hz rate changed with tempo'
    for name, pcm, expected in [('Hz', hz, 5521), ('bars', bars, 5521), ('slowed bars', slowed, 11042)]:
        edge = next((i for i, (a, b) in enumerate(zip(pcm, static)) if a != b), -1)
        assert abs(edge - expected) < 128, (name, edge, expected)

    # Compare with direct knob writes, independently of the native LFO.
    # Use a square wave so the expected value is exact at every block.
    def clock_test(period, mode, preset=JACQUARD, retrigger=False):
        actual, manual = rig(preset), rig(preset)
        mono = preset != JACQUARD
        source = (7, 1, SQUARE, 15, 95, period, mode, 0.25)
        assert actual.lfo(*source) == 1
        clock = mode or (TRANSPORT if period > 0 else FREE)
        cycles, bpm = 0, 120
        for block in range(800):
            if block in (91, 507):
                if clock == TRANSPORT:
                    cycles = 0
                for x in (actual, manual):
                    x.transport(1)
            if block == 292:
                for x in (actual, manual):
                    x.transport(0)
            if block in (155, 385):
                bpm = 191 if block == 155 else 83
                for x in (actual, manual):
                    x.tempo(bpm)
            if block == 37 or (mono and block == 268):
                if clock == NOTE and (block == 37 or retrigger):
                    cycles = 0
                for x in (actual, manual):
                    x.note(7, 60 if block == 37 else 67, 100)
            if block == 601:
                for x in (actual, manual):
                    x.note(7, 67 if mono else 60, 0)
            if block in (122, 396, 630):
                assert actual.lfo(*source) == 1
            manual.param(7, 1, 95 if (cycles + 0.25) % 1 < 0.5 else 15)
            assert render(actual, 1) == render(manual, 1), (period, mode, preset, block)
            cycles += 64 / 44100 * (bpm / (240 * period) if period > 0 else -period)

    for period in (0.125, -5):
        for mode in (AUTO, TRANSPORT, FREE, NOTE):
            clock_test(period, mode)
    clock_test(-5, NOTE, 198, retrigger=True)  # GROWL: mono, reused voice
    clock_test(-5, NOTE, 202)  # CHIP LEAD: pitch-only legato must not retrigger

    # Check waveform orientation and phase at the note's first control block.
    for wave, phase, expected in [(SINE, 0, 60), (SINE, 0.25, 100), (SQUARE, 0, 100),
                                  (TRIANGLE, 0, 20), (TRIANGLE, 0.25, 60),
                                  (SAW, 0, 20), (SAW, 0.25, 40), (SAW, 1, 20)]:
        actual, manual = rig(), rig()
        assert actual.lfo(7, 1, wave, 20, 100, -1, NOTE, phase)
        manual.param(7, 1, expected)
        for x in (actual, manual):
            x.note(7, 60, 100)
        a, b = render(actual, 1), render(manual, 1)
        # gb_sin_turn approximates the peak as 1.00000346.
        tolerance = 8 if wave == SINE else 0
        assert max(map(abs, b)) > 128
        error = max(abs(x - y) for x, y in zip(a, b))
        assert error <= tolerance, (wave, phase, error)

    def envelope(loop=0, cancel=False, reload=False):
        x = rig()
        route(x, 1, ENVELOPE, 40, 118, a=0.02, d=0.05, r=0.03, loop=loop)
        if cancel:
            x.param(7, 1, 40)  # same base value still clears the route
        if reload:
            x.preset(7, INIT)
            assert x.modulate(7, 1, SINE, 0, 127, -1, 0, 0, 0, 0, 0) == 0
            x.preset(7, JACQUARD)
            x.param(7, 0, 3)
            x.param(7, 4, 84)
        x.note(7, 60, 100)
        return render(x, 313)

    once, looping = envelope(), envelope(loop=1)
    assert looping[:4300] == once[:4300] and looping[5000:] != once[5000:]
    assert envelope(loop=1, cancel=True) == envelope(cancel=True) == envelope(loop=1, reload=True)

    def polyphonic(first, second, period):
        x = rig()
        x.master(0.1)
        x.param(7, 11, 94)
        if period:
            assert x.lfo(7, 1, SAW, 8, 119, period, NOTE, 0.25)
        else:
            route(x, 1, ENVELOPE, 8, 119, a=0.3, d=0.25, s=0.4, r=0.5)
        render(x, 256)
        if first:
            x.note(7, 60, 88)
        render(x, 192)
        if second:
            x.note(7, 67, 93)
        pcm = render(x, 128)
        if first:
            x.note(7, 60, 0)
        pcm.extend(render(x, 192))
        return pcm

    for period in (0, 0.25, -5):
        a, b = polyphonic(True, False, period), polyphonic(False, True, period)
        both = polyphonic(True, True, period)
        assert max(map(abs, both)) > 16777
        assert max(abs(z - x - y) for x, y, z in zip(a, b, both)) < 84, 'modulation ages coupled across voices'

    def filtered(mode, omit=None):
        x = rig()
        x.param(7, 6, mode)
        for target in range(1, 6):
            if target != omit:
                route(x, target, SINE, 5, 115, -target)
        x.note(7, 64, 90)
        return render(x, 256)

    baseline = filtered(2)
    for target in range(1, 6):
        assert filtered(2, omit=target) != baseline, ('ignored route', target)
    for mode in (0, 1, 3):
        assert filtered(mode) != baseline, ('ignored filter', mode)

    def send_take(amounts, invalid=False):
        x = rig()
        assert x.sends(7, *amounts) == 1
        if invalid:
            assert x.sends(7, 0, 0, 128) == 0
        x.note(7, 60, 100)
        pcm = render(x, 96)
        x.note(7, 60, 0)
        pcm.extend(render(x, 416))
        return pcm

    dry = send_take((0, 0, 0))
    for amounts in [(127, 0, 0), (0, 127, 0), (0, 0, 127)]:
        wet = send_take(amounts)
        assert max(abs(a - b) for a, b in zip(wet[6144:], dry[6144:])) > 128, ('inaudible send', amounts)
    assert send_take((40, 60, 80), invalid=True) == send_take((40, 60, 80))
    print('Native Jacquard timing, modulation, filters and sends passed')


def oscillator_parity(loom):
    synth = (loom / 'app/dsp/synth.c').read_text()
    steps = synth[synth.index('static inline float wrap1('):synth.index('static inline float soft3(')]
    osc = synth[synth.index('const int8_t *(*volatile smp_wt_far)'):
                synth.index('_Static_assert(WT_FRAMES == WT_NFRAME')]
    with TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        subprocess.run(['python3', loom / 'tools/gen_wavetables.py', tmp / 'wavetables.h'], check=True)
        (tmp / 'reference.c').write_text('''
#include "fastmath.h"
#include "wavetables.h"
#define INV_SR (1.0f / 44100.0f)
#define SMP_NWT 16
static const int8_t *smp_wt(int k, int *nf, const char **name) {
    (void)k; (void)nf; (void)name;
    return 0;
}
typedef struct { float e[4], ek[4], ex[7], freq; int stereo; } cfg_t;
typedef struct { cfg_t c; float o[2]; } voice_t;
''' + steps + osc + '''
const int8_t *ref_data(void) { return &WT[0][0][0]; }
void reference(int table, float freq, float scan, float bend, float ripple,
               float phase[2], float *out, int n) {
    voice_t v = {0};
    v.c.ek[0] = table;
    v.c.e[1] = scan;
    v.c.e[2] = bend;
    v.c.e[3] = ripple;
    v.c.freq = freq;
    v.o[0] = phase[0];
    v.o[1] = phase[1];
    wt_prep(&v);
    wt_run(&v, out, 0, n);
    phase[0] = v.o[0];
    phase[1] = v.o[1];
}
''')
        (tmp / 'compare.c').write_text('''
#include "loom/jacquard_dsp.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
const int8_t *ref_data(void);
void reference(int, float, float, float, float, float [2], float *, int);
int main(void) {
    float worst = 0.0f, samples[769];
    int count = 0;
    if (memcmp(ref_data(), WT, sizeof WT) != 0) {
        fputs("Table bytes differ from the LOOM generator\\n", stderr);
        return 1;
    }
    for (int table = 0; table < WT_NTABLE; ++table) {
        const float freq[] = {8.18f, 65.406f, 261.626f, 440.0f, 3520.0f, 12543.85f, 21000.0f};
        const float scan[] = {0.0f, 1.0f/7.0f, 40.0f/127.0f, 0.983f, 1.0f};
        const float bend[] = {0.0f, 0.43f, 1.0f};
        const float ripple[] = {0.0f, 0.001f, 0.0011f, 0.25f, 0.88f, 1.0f};
        for (int f = 0; f < 7; ++f) for (int s = 0; s < 5; ++s)
        for (int b = 0; b < 3; ++b) for (int r = 0; r < 6; ++r) {
            float phase[2] = {0.319f, 0.659f};
            LoomPhase port = {phase[0], phase[1]};
            for (int pass = 0; pass < 2; ++pass) {
                float sc = pass ? 1.0f - scan[s] : scan[s];
                float ri = pass ? 1.0f - ripple[r] : ripple[r];
                float isr = 1.0f / 44100.0f;
                LoomWave w = loom_wave(freq[f], isr, sc, bend[b], ri);
                int n = pass ? 53 : 769;
                reference(table, freq[f], sc, bend[b], ri, phase, samples, n);
                for (int i = 0; i < n; ++i) {
                    float q = loom_phase(&port, fm_minf(freq[f] * isr, 0.45f), w);
                    float got = loom_read(table, w.pos, q);
                    float err = fabsf(got - samples[i]);
                    if (err > worst) worst = err;
                    if (!(err <= 1e-6f)) {
                        fprintf(stderr, "table %d, indices %d/%d/%d/%d, pass %d frame %d: %.9g vs %.9g\\n",
                                table, f, s, b, r, pass, i, got, samples[i]);
                        return 1;
                    }
                }
                if (port.p != phase[0] || port.mp != phase[1]) return 1;
                count += n;
            }
        }
    }
    printf("Jacquard parity: all %zu table bytes, %d samples, max difference %.9g\\n", sizeof WT, count, worst);
    return 0;
}
''')
        cc = os.environ.get('CC', 'cc')
        flags = ['-std=c11', '-O2', '-ffp-contract=off', '-Wall', '-Wextra', '-Werror']
        subprocess.run([cc, *flags, '-I', loom / 'base/include', '-c', tmp / 'reference.c',
                        '-o', tmp / 'reference.o'], check=True)
        subprocess.run([cc, *flags, '-I', BROWSER, tmp / 'compare.c', tmp / 'reference.o',
                        '-lm', '-o', tmp / 'compare'], check=True)
        subprocess.run([tmp / 'compare'], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('loom', nargs='?', type=Path)
    args = parser.parse_args()
    if args.loom:
        oscillator_parity(args.loom.resolve())
    else:
        with TemporaryDirectory() as tmp:
            regression(Path(tmp))


if __name__ == '__main__':
    main()
