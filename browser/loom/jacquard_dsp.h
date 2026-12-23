/* SPDX-License-Identifier: MPL-2.0
 * Copyright (C) 2026 Charles Vestal */
/* Adapted from LOOM-8 app/dsp/synth.c at 1e1f17d: built-in wt_prep/wt_run,
 * the mono TPT LP12/LP24 and four-pole ladder, and their coefficient curves.
 * Split into sample primitives so the host can interpolate parameters. */
#pragma once
#include "fastmath.h"
#include "wavetables.h"

typedef struct { float p, mp; } LoomPhase;
typedef struct { float pos, w, ka, kb, md, depth; } LoomWave;

static inline LoomWave loom_wave(float freq, float inv_sr, float scan, float bend, float ripple)
{
    float w = 0.5f + bend * 0.45f;
    return (LoomWave){
        scan * (float)(WT_NFRAME - 1), w, 0.5f / w, 0.5f / (1.0f - w),
        ripple > 0.001f ? freq * fm_exp2f(-7.0f + 8.0f * ripple) * inv_sr : 0.0f,
        ripple * ripple * 0.6f,
    };
}

static inline float loom_step(float p, float d)
{
    p += d;
    return p >= 1.0f ? p - 1.0f : p;
}

static inline float loom_phase(LoomPhase *o, float d, LoomWave w)
{
    float p = o->p = loom_step(o->p, d);
    float q = p < w.w ? p * w.ka : 0.5f + (p - w.w) * w.kb;
    if (w.md > 0.0f) {
        o->mp = loom_step(o->mp, w.md);
        q += w.depth * fm_sin_turns(o->mp);
        q -= fm_floorf(q);
    }
    return q;
}

static inline float loom_read(int table, float pos, float q)
{
    int fr = (int)fm_minf(fm_floorf(pos), (float)(WT_NFRAME - 2));
    const int8_t *ta = WT[table][fr], *tb = WT[table][fr + 1];
    float fb = pos - (float)fr, s = q * (float)WT_N;
    int k = (int)s;
    float fa = s - (float)k;
    k &= WT_N - 1;
    float a = (float)ta[k] + ((float)ta[(k + 1) & (WT_N - 1)] - (float)ta[k]) * fa;
    float b = (float)tb[k] + ((float)tb[(k + 1) & (WT_N - 1)] - (float)tb[k]) * fa;
    return (a + (b - a) * fb) * (1.0f / 128.0f);
}

typedef struct { float a1, a2, a3; } LoomSVF;

static inline float loom_cutoff(float cut)
{
    return 50.0f * fm_exp2f(fm_clampf(cut, 0.0f, 127.0f) * (8.64385619f / 127.0f));
}

static inline LoomSVF loom_svf(float g, float k)
{
    float a1 = 1.0f / (1.0f + g * (g + k));
    float a2 = g * a1;
    return (LoomSVF){a1, a2, g * a2};
}

static inline float loom_svf_tick(LoomSVF a, float f[2], float x)
{
    float t3 = x - f[1], t1 = a.a1 * f[0] + a.a2 * t3, t2 = f[1] + a.a2 * f[0] + a.a3 * t3;
    f[0] = 2.0f * t1 - f[0];
    f[1] = 2.0f * t2 - f[1];
    return t2;
}

static inline float loom_soft3(float x)
{
    x = fm_minf(fm_maxf(x, -1.5f), 1.5f);
    return x - x * x * x * (4.0f / 27.0f);
}

static inline float loom_ladder(float g, float k, float f[4], float x)
{
    x -= k * loom_soft3(f[3]);
    f[0] += g * (x - f[0]);
    f[1] += g * (f[0] - f[1]);
    f[2] += g * (f[1] - f[2]);
    f[3] += g * (f[2] - f[3]);
    return f[3] * (1.0f + k * 0.25f);
}
