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
void preset(int track, int id);
void param(int track, int id, int value);
void note(int track, int midi, int velocity);
void hit(int lane, int velocity);
void panic(void);
int voices(void);

/* Tempo clamps to 40..240 BPM. Nonzero play restarts at step zero. */
void tempo(int bpm);
void transport(int on);
void fill(int on);
int position(int track);
void mixer(int track, float level, float pan, int mute);
/* 128 records: tick LE16, length LE16, note, velocity, condition, 1. */
uint8_t *pattern_buffer(void);
int pattern(int track, int steps, int division, int count);
