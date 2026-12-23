/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stdint.h>

/* One independent signal for each continuous Jacquard knob (IDs 1..5).
 * Positive period = bars per cycle, negative = -Hz. Envelope times in seconds. */
enum { MOD_STATIC, MOD_SINE, MOD_TRIANGLE, MOD_SAW, MOD_SQUARE, MOD_ENV };
typedef struct {
    int kind;
    float low, high, period, attack, decay, sustain, release;
    int loop;
} Modulation;
typedef struct {
    uint64_t age, released;
    float release_value[5];
} ModVoice;

void mod_reset(int track);
void mod_set(int track, int id, Modulation source);
void mod_clock(double played_bars, float bpm);
void mod_play(void);
/* Call once per voice per render block. Knobs indexed 1..5 in raw 0..127
 * units, filled in with static or modulated targets. Reset ModVoice to
 * zero on each note start. */
void mod_values(ModVoice *voice, int track, const float base[6], float values[6],
                int gate, int frames);
