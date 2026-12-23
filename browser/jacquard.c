/* SPDX-License-Identifier: GPL-3.0-only */
#include "engine/engine.h"
#include "loom/jacquard_dsp.h"
#include "modulation.h"

static const gb_pd ED[8] = {
    {0, 8, 0}, {0, 127, 40}, {0, 127, 0}, {0, 127, 0},
    {0, 127, 80}, {0, 127, 5}, {0, 3, 2}, {0, 127, 0},
};

enum { J_OFF, J_LP12, J_LP24, J_LADDER };

typedef struct {
    ModVoice mod;
    LoomPhase osc;
    LoomWave wave;
    LoomSVF svf, flat;
    float ladder_g, ladder_k, drive;
    float sv[4], ld[4];
    int table, filter, ready;
} Jacquard;

_Static_assert(sizeof(Jacquard) <= sizeof(((gb_voice *)0)->s.raw), "Jacquard voice fits raw state");

static void jacquard_start(gb_voice *v, const gb_patch *p, int fresh)
{
    (void)p;
    Jacquard z = {0};
    if (!fresh) memcpy(&z, v->s.raw, sizeof z);
    /* Retrigger the per-knob envelopes even if SLOOP reuses the voice. Keep phase
     * and filter history on that path, just as on the other SLOOP synths. */
    z.mod = (ModVoice){0};
    memcpy(v->s.raw, &z, sizeof z);
}

static void jacquard_spread(gb_voice *v, uint32_t r)
{
    Jacquard z;
    memcpy(&z, v->s.raw, sizeof z);
    z.osc.p = loom_step(z.osc.p, (float)r * (1.0f / 4294967296.0f));
    memcpy(v->s.raw, &z, sizeof z);
}

static inline float lerp(float a, float b, float f) { return a + (b - a) * f; }

static inline LoomSVF svf_mix(LoomSVF a, LoomSVF b, float f)
{
    return (LoomSVF){ lerp(a.a1, b.a1, f), lerp(a.a2, b.a2, f), lerp(a.a3, b.a3, f) };
}

static inline float select_filter(int type, float x, float lp12, float lp24, float ladder)
{
    switch (type) {
    case J_LP12: return lp12;
    case J_LP24: return lp24;
    case J_LADDER: return ladder;
    default: return x;
    }
}

static inline float headroom(float y)
{
    /* Protect the mix against very high-Q patches, without clipping ordinary notes. */
    float a = gb_absf(y);
    if (a <= 0.6f) return y;
    a = 0.6f + 0.5f * gb_softclip((a - 0.6f) * 2.0f);
    return y < 0.0f ? -a : a;
}

static int jacquard_render(gb_voice *v, const gb_patch *p, const gb_mod *m, float *out)
{
    Jacquard z;
    memcpy(&z, v->s.raw, sizeof z);
    const float unit = 1.0f / 127.0f;
    float base[6] = {0}, val[6] = {0};
    for (int i = 1; i <= 5; ++i) base[i] = p->p[i] * 127.0f;
    mod_values(&z.mod, v->track, base, val, v->state == V_ON, GB_BLOCK);
    int table = gb_iv(p->p[0], ED[0].min, ED[0].max);
    int filter = gb_iv(p->p[6], ED[6].min, ED[6].max);
    float dt = gb_clampf(m->dt, 0.0f, 0.45f);
    LoomWave wave = loom_wave(dt * GB_SR, GB_ISR,
        gb_clampf(val[1] + (m->shape - 64.0f), 0.0f, 127.0f) * unit,
        gb_clampf(val[2], 0.0f, 127.0f) * unit,
        gb_clampf(val[3], 0.0f, 127.0f) * unit);
    float drive = gb_clampf(p->p[7], 0.0f, 1.0f);
    if (!z.ready) {
        z.wave = wave;
        z.drive = drive;
        z.table = table;
        z.filter = filter;
    }

    /* Only run filter branches in use (both sides of a mode switch for one block).
     * LP12 and LP24 share the first TPT stage, as in LOOM. */
    int run_sv = (filter == J_LP12 || filter == J_LP24 || z.filter == J_LP12 || z.filter == J_LP24);
    int run_flat = filter == J_LP24 || z.filter == J_LP24;
    int run_ld = filter == J_LADDER || z.filter == J_LADDER;
    LoomSVF svf = {0}, flat = {0};
    float ladder_g = 0, ladder_k = 0;
    if (run_sv || run_ld) {
        float hz = loom_cutoff(val[4] + m->cut);
        float res = gb_clampf(val[5], 0.0f, 127.0f) * unit;
        if (run_sv) {
            float g = fm_tanf(FM_PI * fm_minf(hz, 0.45f * GB_SR) * GB_ISR);
            svf = loom_svf(g, 2.0f * fm_exp2f(-res * 4.3f));
            flat = loom_svf(g, 1.41421356f);
            if (z.filter != J_LP12 && z.filter != J_LP24) z.svf = svf;
            if (z.filter != J_LP24) z.flat = flat;
        }
        if (run_ld) {
            ladder_g = fm_minf(1.0f - fm_expf(-FM_TWO_PI * hz * GB_ISR), 0.9f);
            ladder_k = res * 4.0f;
            if (z.filter != J_LADDER) { z.ladder_g = ladder_g; z.ladder_k = ladder_k; }
        }
    }
    if (!z.ready) {
        z.svf = svf; z.flat = flat;
        z.ladder_g = ladder_g; z.ladder_k = ladder_k;
    }

    for (int i = 0; i < GB_BLOCK; ++i) {
        float t = (float)(i + 1) * (1.0f / GB_BLOCK);
        LoomWave w = wave;
        w.pos = lerp(z.wave.pos, wave.pos, t);
        w.md = lerp(z.wave.md, wave.md, t);
        w.depth = lerp(z.wave.depth, wave.depth, t);
        if (z.wave.w != wave.w) {
            w.w = lerp(z.wave.w, wave.w, t);
            w.ka = 0.5f / w.w;
            w.kb = 0.5f / (1.0f - w.w);
        }
        float q = loom_phase(&z.osc, dt, w);
        float x = loom_read(table, w.pos, q);
        if (z.table != table) x = lerp(loom_read(z.table, w.pos, q), x, t);

        float lp12 = 0, lp24 = 0, ladder = 0;
        if (run_sv) lp12 = loom_svf_tick(svf_mix(z.svf, svf, t), z.sv, x);
        if (run_flat) lp24 = loom_svf_tick(svf_mix(z.flat, flat, t), z.sv + 2, lp12);
        if (run_ld) {
            float g = lerp(z.ladder_g, ladder_g, t), k = lerp(z.ladder_k, ladder_k, t);
            if (g > 0.8f) {
                /* At Nyquist the cascade magnitude is (g/(2-g))^4. Keep its
                 * one-sample feedback safely below unity at very open settings. */
                float ratio = (2.0f - g) / g, square = ratio * ratio;
                k = gb_minf(k, 0.96f * square * square);
            }
            ladder = loom_ladder(g, k, z.ld, x);
        }
        float y = select_filter(filter, x, lp12, lp24, ladder);
        if (z.filter != filter) y = lerp(select_filter(z.filter, x, lp12, lp24, ladder), y, t);

        /* Simple post-filter character drive, not LOOM's full tone stage:
         * 1x to 6x into its cubic, blended into dry as the control rises. */
        float d = lerp(z.drive, drive, t);
        if (d > 0.0f) y = lerp(y, loom_soft3(y * (1.0f + 5.0f * d)), d);
        out[i] = headroom(0.44f * y); /* balance against SLOOP's ANALOG INIT */
    }
    for (int i = 0; i < 4; ++i) {
        /* Stop inactive branches and bound stored integrators when swept hard. */
        int sv_active = filter == J_LP24 || (i < 2 && filter == J_LP12);
        z.sv[i] = sv_active ? gb_flush(gb_clampf(z.sv[i], -8.0f, 8.0f)) : 0.0f;
        z.ld[i] = filter == J_LADDER ? gb_flush(z.ld[i]) : 0.0f;
    }
    z.wave = wave; z.table = table;
    z.svf = svf; z.flat = flat; z.ladder_g = ladder_g; z.ladder_k = ladder_k;
    z.filter = filter; z.drive = drive; z.ready = 1;
    memcpy(v->s.raw, &z, sizeof z);
    return 1;
}

const gb_engine gb_jacquard = { "JACQUARD", ED, 0, 0, jacquard_start, jacquard_render, 0, jacquard_spread, 0 };
