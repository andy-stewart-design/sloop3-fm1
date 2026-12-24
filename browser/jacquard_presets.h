/* SPDX-License-Identifier: MPL-2.0
 * Preset recipes adapted from LOOM-8 tools/presets/jacquard.py (1e1f17d).
 * Copyright (C) 2026 Charles Vestal (LOOM-8 preset recipes).
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at https://mozilla.org/MPL/2.0/.
 */
#pragma once
#include "engine/engine.h"
#include "modulation.h"

enum { JACQUARD_FIRST = 195, JACQUARD_COUNT = 14, JACQUARD_MAX_ROUTES = 2 };

typedef struct {
    int id;
    Modulation source;
} jacquard_route;

typedef struct {
    const char *name;
    uint8_t knobs[8], amp[4];
    int8_t trim;
    uint8_t mode, glide, chorus, delay, reverb;
    int8_t vibrato, pitch_env;
    jacquard_route routes[JACQUARD_MAX_ROUTES];
} jacquard_recipe;

/* ATK uses the same 1 ms .. 10 s curve; DEC/REL are shortened by six
 * steps to match LOOM's steeper exponential. SUS is converted to /128.
 * TRIM approximates recipe loudness relative to JACQUARD, not track level.
 * Filter type/knobs keep their nominal settings; filter envelopes target CUT
 * directly, at a representative velocity and MIDI 60 (no key tracking).
 * Mod envelope peaks are clamped to 127. Drift becomes a gentle triangle;
 * tape color is approximated with a touch of drive and chorus. */
#define ENV(id, lo, hi, a, d, s, r, loop) { id, { MOD_ENV, lo, hi, 0, a, d, s, r, loop, MOD_AUTO, 0 } }
#define LFO(id, kind, lo, hi, period) { id, { kind, lo, hi, period, 0, 0, 0, 0, 0, MOD_AUTO, 0 } }
static const jacquard_recipe jacquard_presets[JACQUARD_COUNT] = {
    {"JACQUARD", {0, 40, 0, 0, 80, 5, 2, 0}, {0, 74, 101, 54}, 0,
     .routes = {ENV(4, 80, 100, 0.001f, 0.18523f, 0.1575f, 0.0776f, 0)}},
    {"VOWEL PAD", {3, 40, 0, 10, 86, 0, 1, 0}, {80, 84, 121, 90}, -1,
     .reverb = 40, .routes = {LFO(1, MOD_SINE, 0, 92, -0.1956f)}},
    {"GLASS KEYS", {7, 50, 0, 0, 92, 0, 1, 0}, {0, 78, 30, 58}, 0,
     .delay = 10, .reverb = 25,
     .routes = {ENV(4, 92, 117, 0.001f, 0.11988f, 0.0787f, 0.0776f, 0)}},
    {"GROWL", {5, 30, 20, 0, 74, 40, 3, 90}, {0, 64, 121, 24}, -3,
     .mode = VM_MONO, .routes = {LFO(1, MOD_SAW, 0, 123, 0.0625f),
                                ENV(4, 74, 99, 0.001f, 0.0776f, 0.3150f, 0.0182f, 0)}},
    {"WOBBLE", {0, 20, 0, 0, 70, 20, 2, 0}, {0, 64, 127, 24}, 0,
     .mode = VM_MONO, .routes = {LFO(1, MOD_SINE, 0, 113, 0.25f)}},
    {"OCTAVE PAD", {6, 45, 0, 0, 82, 0, 1, 12}, {90, 84, 121, 94}, -1,
     .chorus = 14, .reverb = 45, .routes = {LFO(4, MOD_SINE, 58, 106, -0.1615f)}},
    {"SPIRAL PAD", {4, 50, 10, 20, 80, 0, 1, 0}, {96, 90, 121, 98}, -1,
     .delay = 15, .reverb = 50, .routes = {LFO(1, MOD_TRIANGLE, 50, 120, -0.2870f)}},
    {"CHIP LEAD", {2, 30, 0, 0, 92, 0, 1, 0}, {0, 64, 111, 34}, -2,
     .mode = VM_LEGATO, .glide = 51, .delay = 20, .reverb = 10, .vibrato = 1},
    {"SHIMMER", {7, 100, 0, 20, 96, 0, 1, 0}, {0, 94, 0, 84}, -1,
     .reverb = 45},
    {"NASAL LEAD", {1, 50, 0, 0, 86, 10, 2, 0}, {10, 64, 116, 44}, 3,
     .mode = VM_MONO, .delay = 20, .reverb = 15, .vibrato = 1},
    {"DIGI PLUCK", {2, 70, 30, 40, 76, 10, 1, 0}, {0, 60, 0, 46}, 1,
     .delay = 35, .reverb = 20, .routes = {ENV(4, 76, 122, 0.001f, 0.0502f, 0, 0.0376f, 0)}},
    {"SCAN PLUCK", {3, 20, 0, 0, 90, 5, 1, 0}, {0, 80, 0, 54}, 0,
     .delay = 30, .reverb = 20, .routes = {ENV(1, 20, 113, 0.001f, 0.33089f, 0, 0.0376f, 0)}},
    {"MORPH PAD", {4, 15, 0, 10, 70, 0, 1, 0}, {90, 84, 121, 94}, -1,
     .reverb = 50, .routes = {ENV(1, 15, 104, 1.41126f, 2.91452f, 1, 1.05590f, 0),
                              ENV(4, 70, 118, 1.05590f, 1.41126f, 1, 0.68335f, 0)}},
    {"LOOP SCAN", {8, 30, 0, 0, 84, 15, 2, 0}, {0, 64, 121, 34}, -1,
     .mode = VM_MONO, .delay = 30, .reverb = 10, .pitch_env = 12,
     .routes = {ENV(1, 30, 127, 0.0088f, 0.1602f, 0, 0.0376f, 1)}},
};
#undef ENV
#undef LFO

static inline const jacquard_recipe *jacquard_preset(int id)
{
    if (id < JACQUARD_FIRST || id >= JACQUARD_FIRST + JACQUARD_COUNT) return NULL;
    return &jacquard_presets[id - JACQUARD_FIRST];
}

static inline void jacquard_patch(gb_patch *patch, const jacquard_recipe *recipe)
{
    gb_patch_default(patch, ENG_JACQUARD);
    for (int i = 0; i < 8; ++i) gb_patch_set(patch, i, recipe->knobs[i]);
    for (int i = 0; i < 4; ++i) gb_patch_set(patch, SP_ATK + i, recipe->amp[i]);
    gb_patch_set(patch, SP_TRIM, recipe->trim);
    gb_patch_set(patch, SP_VOICE, recipe->mode);
    gb_patch_set(patch, SP_GLIDE, recipe->glide);
    gb_patch_set(patch, SP_GLMODE, 1);
    if (recipe->vibrato) {
        /* LOOM Wobble: ~5.6 Hz, ±16 cents. SLOOP's minimum depth is ±18.75 cents. */
        gb_patch_set(patch, SP_LRATE, 90);
        gb_patch_set(patch, SP_LFADE, 105); /* ~2.06 s fade-in */
        gb_patch_set(patch, SP_LPIT, recipe->vibrato);
    }
    /* SLOOP's fixed pitch decay approximates LOOP SCAN's initial blip. */
    gb_patch_set(patch, SP_EPIT, recipe->pitch_env);
    patch->gain = 1.0f;
}
