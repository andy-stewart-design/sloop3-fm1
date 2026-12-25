/* SPDX-License-Identifier: GPL-3.0-only */
#include "modulation.h"
#include "engine/engine.h"
#include <math.h>

static Modulation routes[GB_NTRACK][5];
static ModTime continuous, transport_time;
static unsigned lock_mask[GB_NTRACK];

void mod_reset(int track) { memset(routes[track], 0, sizeof routes[track]); }

void mod_lock_mask(int track, unsigned ids) { lock_mask[track] = ids; }

void mod_set(int track, int id, Modulation source)
{
    if (source.mode == MOD_AUTO)
        source.mode = source.period > 0 ? MOD_TRANSPORT : MOD_FREE;
    routes[track][id - 1] = source;
}

void mod_play(void) { transport_time = (ModTime){0}; }

void mod_start(ModVoice *voice)
{
    // A stolen voice carries its own origin into the fade tail.
    *voice = (ModVoice){ .start = continuous };
}

void mod_clock(double played_bars, float bpm)
{
    // Both clocks advance by the same musical interval. While running,
    // follow the native grid, including its fixed-point tempo rounding.
    // While stopped, keep live keys moving at the current tempo.
    double delta = played_bars >= 0 ? played_bars - transport_time.bars
                                   : GB_BLOCK * (double)bpm / (240.0 * GB_SR);
    continuous.bars += delta;
    transport_time.bars = played_bars >= 0 ? played_bars : transport_time.bars + delta;
    continuous.frames += GB_BLOCK;
    transport_time.frames += GB_BLOCK;
}

static float wave(const Modulation *m, const ModVoice *voice)
{
    // Route edits don't own clocks. Only a voice start resets note time.
    ModTime elapsed = m->mode == MOD_TRANSPORT ? transport_time : continuous;
    if (m->mode == MOD_NOTE) {
        elapsed.frames -= voice->start.frames;
        elapsed.bars -= voice->start.bars;
    }
    double cycles = m->period > 0 ? elapsed.bars / m->period
                                  : elapsed.frames * -(double)m->period / GB_SR;
    double t = cycles + m->phase;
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
        } else x = wave(m, v);
        values[i + 1] = (lock_mask[track] & (1u << (i + 1))) ? base[i + 1]
                                                            : m->low + x * (m->high - m->low);
    }
    if (gate) v->age += count;
    else v->released += count;
}
