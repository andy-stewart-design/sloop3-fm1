/* SPDX-License-Identifier: GPL-3.0-only */
#include "modulation.h"
#include "engine/engine.h"
#include <math.h>

static Modulation routes[GB_NTRACK][5];
static double bars;
static uint64_t frames;

void mod_reset(int track) { memset(routes[track], 0, sizeof routes[track]); }

void mod_set(int track, int id, Modulation source)
{
    routes[track][id - 1] = source;
}

void mod_play(void) { bars = 0; }

void mod_clock(double played_bars, float bpm)
{
    // Lock to the actual sequencer (including fixed-point clock rounding).
    // Continue the pulse while stopped so live key auditions still move.
    if (played_bars >= 0) bars = played_bars;
    else bars += GB_BLOCK * (double)bpm / (240.0 * GB_SR);
    frames += GB_BLOCK;
}

static float wave(const Modulation *m)
{
    // Equal clocks are phase-coherent, even on different notes or tracks.
    double t = m->period > 0 ? bars / m->period : frames * -(double)m->period / GB_SR;
    float phase = (float)(t - floor(t));
    switch (m->kind) {
    case MOD_SINE: return 0.5f + 0.5f * gb_sin_turn(phase);
    case MOD_TRIANGLE: return 1.0f - gb_absf(2.0f * phase - 1.0f);
    case MOD_SAW: return 1.0f - phase;
    default: return phase < 0.5f ? 1.0f : 0.0f;
    }
}

static float release(float start, float elapsed, float length)
{
    return elapsed < length ? start * (1.0f - elapsed / length) : 0.0f;
}

static float held(const Modulation *m, double age)
{
    // In loop mode there is no sustain hold: A, D to sustain level, R, repeat.
    double cycle = (double)m->attack + m->decay + m->release;
    if (m->loop && cycle > 0) age -= cycle * floor(age / cycle);
    float t = (float)age;
    if (t < m->attack) return t / m->attack;
    t -= m->attack;
    if (t < m->decay) return 1.0f - (1.0f - m->sustain) * (t / m->decay);
    return m->loop && cycle > 0 ? release(m->sustain, t - m->decay, m->release) : m->sustain;
}

void mod_values(ModVoice *v, int track, const float base[6], float values[6], int gate, int count)
{
    for (int i = 0; i < 5; ++i) {
        const Modulation *m = &routes[track][i];
        if (!m->kind) {
            values[i + 1] = base[i + 1];
            continue;
        }
        float x;
        if (m->kind == MOD_ENV) {
            if (gate) {
                x = held(m, v->age / (double)GB_SR);
                v->release_value[i] = x;
            } else {
                x = release(v->release_value[i], v->released * GB_ISR, m->release);
            }
        } else x = wave(m);
        values[i + 1] = m->low + x * (m->high - m->low);
    }
    if (gate) v->age += count;
    else v->released += count;
}
