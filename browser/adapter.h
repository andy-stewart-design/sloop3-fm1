/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stdint.h>

void init(void);
int rate(void);
int frames(void);
const int32_t *render(void);
/* Invalid values are ignored. Set mix gain at setup, before rendering. */
void master(float value);
void mix_gain(float value);
float limiter(void);
/* Tracks are 0..7. Either preset kind can be loaded on any track. */
void preset(int track, int id);
void param(int track, int id, int value);
int modulate(int track, int id, int kind, float low, float high, float period,
             float attack, float decay, float sustain, float release, int loop);
/* LFO waves 1..4 use a rising saw, unlike legacy modulate. Positive
 * periods are bars; negative periods are -Hz. Modes in modulation.h. */
int lfo(int track, int id, int wave, float from, float to, float period, int mode, float phase);
void note(int track, int midi, int velocity);
void hit(int track, int lane, int velocity);
void panic(void);
int voices(void);

/* Tempo clamps to 40..240 BPM. Nonzero play restarts at step zero. */
void tempo(int bpm);
void transport(int on);
void fill(int on);
int position(int track);
void mixer(int track, float level, float pan, int mute);
/* Sends are 0..127 for either preset kind; invalid calls leave targets unchanged. */
int sends(int track, int chorus, int delay, int reverb);
/* 128 records: tick LE16, length LE16, note, velocity, condition, 1. */
uint8_t *pattern_buffer(void);
int pattern(int track, int steps, int division, int count);
/* Check for the next bar without changing dispatch order on a no-op swap. */
int bar_due(void);
/* Split the next playing block at the global bar; render consumes its remainder. */
int split_bar(void);
/* Stage against the future kind (0 synth, 1 drums). Commit all eight after
 * installing the final sounds, without releasing sequenced notes. */
int stage_pattern(int track, int steps, int division, int count, int drums);
int commit_patterns(void);
