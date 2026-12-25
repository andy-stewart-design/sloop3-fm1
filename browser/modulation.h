/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stdint.h>

/* One independent signal for each continuous Jacquard knob (IDs 1..5).
 * Positive period = bars per cycle, negative = -Hz. Envelope times in seconds. */
enum { MOD_STATIC, MOD_SINE, MOD_TRIANGLE, MOD_SAW, MOD_SQUARE, MOD_ENV };
enum { MOD_AUTO, MOD_TRANSPORT, MOD_FREE, MOD_NOTE };
typedef struct {
    int kind;
    float low, high, period, attack, decay, sustain, release;
    int loop, mode;
    float phase;
} Modulation;

typedef struct {
    uint64_t frames;
    double bars;
} ModTime;

typedef struct {
    ModTime start;
    uint64_t age, released;
    float release_value[5];
} ModVoice;

void mod_reset(int track);
/* Locked knobs render their patch value, but their routes still advance. */
void mod_lock_mask(int track, unsigned ids);
void mod_set(int track, int id, Modulation source);
void mod_clock(double played_bars, float bpm);
void mod_play(void);
void mod_start(ModVoice *voice);
/* Call once per voice per render block. Knobs indexed 1..5 in raw 0..127
 * units, filled in with static or modulated targets. */
void mod_values(ModVoice *voice, int track, const float base[6], float values[6],
                int gate, int frames);
