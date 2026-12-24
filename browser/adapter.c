/* SPDX-License-Identifier: GPL-3.0-only */
#include "adapter.h"
#include "controls.h"
#include "jacquard_presets.h"
#include "reference.h"
#include "app/presets.h"
#include "engine/sample.h"
#include "seq/seq.h"
#include "sample_bank.inc"

_Static_assert(GB_BLOCK == 64, "the adapter ABI renders 64 frames");
_Static_assert(SP_ATK == 8 && SP_DEC == 9 && SP_SUS == 10 && SP_REL == 11 && SP_TRIM == 15,
               "the adapter ABI uses firmware parameter IDs");

enum { DEFAULT_KIT_TRACK = 7, RECORD_BYTES = 8, STAGED_PATTERN = 1 };
_Static_assert(SEQ_NTRK == 8 && GB_NTRACK == SEQ_NTRK && GB_NVOICE == 32, "track and voice layout");
static gb_sound sound;
static seq_t sequencer;
static uint8_t records[SEQ_PATEV * RECORD_BYTES];
static int16_t fx_mem[GB_FX_MEM], punch_mem[GB_PUNCH_MEM];
static int32_t output[2 * GB_BLOCK];
static int initialized, rendering;
static uint8_t staged, staged_div[SEQ_NTRK], staged_drums[SEQ_NTRK];
static const uint64_t bar_pos = (uint64_t)SEQ_BAR << 16;
static uint64_t split_start, split_rest;
static int split_pending;  /* A zero remainder is still a split. */

static void sequence_on(seq_t *s, int track, int midi, int velocity)
{
    (void)s;
    snd_note_on(&sound, GB_OWNER(OWN_SEQ, track), track, midi, (float)velocity / 127.0f);
}

static void sequence_off(seq_t *s, int track, int midi)
{
    (void)s;
    snd_note_off(&sound, GB_OWNER(OWN_SEQ, track), track, midi);
}

/* Use note-off rather than owner-off so mono sounds can return to held live keys. */
static void release_track(int track)
{
    seq_track *t = &sequencer.t[track];
    for (size_t i = 0; i < sizeof t->sounding / sizeof *t->sounding; ++i)
        if (t->sounding[i].on) sequence_off(&sequencer, track, t->sounding[i].note);
    memset(t->sounding, 0, sizeof t->sounding);
}

void init(void)
{
    if (initialized) return;
    snd_init(&sound, fx_mem, punch_mem);
    smp_bank_set(sample_bank);
    sound.beat = GB_SR * 0.5f;
    sound.grid = -1.0f;
    seq_init(&sequencer, GB_SR, 120.0f, NULL);  /* No history; quant defaults to 0. */
    sequencer.note_on = sequence_on;
    sequencer.note_off = sequence_off;
    gb_patch_default(&sound.trk[DEFAULT_KIT_TRACK].patch, ENG_DRUM);
    initialized = 1;
}

int rate(void) { return (int)GB_SR; }
int frames(void) { return GB_BLOCK; }
int bar_due(void)
{
    return sequencer.playing && !split_pending &&
           seq_block_inc(&sequencer, GB_BLOCK) >= bar_pos - sequencer.pos % bar_pos;
}

int split_bar(void)
{
    if (!sequencer.playing || split_pending) return 0;
    uint64_t inc = seq_block_inc(&sequencer, GB_BLOCK);
    uint64_t before_bar = bar_pos - sequencer.pos % bar_pos;
    if (inc < before_bar) return 0;
    split_start = sequencer.pos;
    split_rest = inc - before_bar;
    split_pending = 1;
    /* Same integer end as an ordinary advance, but stop before the downbeat.
     * A split necessarily dispatches all pre-bar events before any post-bar
     * events, rather than visiting both sides together for each track. */
    seq_advance_by(&sequencer, before_bar);
    return 1;
}

const int32_t *render(void)
{
    if (initialized) {
        rendering = 1;
        if (sequencer.playing) {
            /* Effects render the whole block, so their phase starts where
             * the unsplit block would have started, not on the bar line. */
            uint64_t start = split_pending ? split_start : sequencer.pos;
            sound.bar = (uint32_t)(start / bar_pos);
            sound.grid = (float)(start % bar_pos) * (sound.beat / (65536.0f * 4 * SEQ_TPS));
            if (split_pending) seq_advance_by(&sequencer, split_rest);
            else seq_advance(&sequencer, GB_BLOCK);
        }
        split_pending = 0;
        snd_render(&sound, output);
        mod_clock(sequencer.playing ? (double)sequencer.pos / (65536.0 * SEQ_BAR) : -1.0, sequencer.bpm);
    }
    return output;
}

void tempo(int bpm)
{
    if (!initialized) return;
    bpm = gb_clampi(bpm, 40, 240);
    seq_set_bpm(&sequencer, (float)bpm);
    sound.beat = (60.0f * GB_SR) / (float)bpm;
}

void transport(int on)
{
    if (!initialized) return;
    split_pending = 0;
    if (on) mod_play();
    seq_play(&sequencer, on != 0);
    sound.playing = (uint8_t)sequencer.playing;
    sound.bar = 0;
    sound.grid = on ? 0.0f : -1.0f;
}

void fill(int on)
{
    if (initialized) seq_fill(&sequencer, on);
}

int position(int track)
{
    return sequencer.playing && (unsigned)track < SEQ_NTRK ? (int)seq_step_of(&sequencer, track) : -1;
}

void mixer(int track, float level, float pan, int mute)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK ||
        !(level >= 0.0f && level <= 1.0f && pan >= -1.0f && pan <= 1.0f)) return;
    gb_track *t = &sound.trk[track];
    if (rendering) {
        sm_set(&t->level, level);
        sm_set(&t->pan, (pan + 1.0f) * 0.5f);
    } else {
        sm_jump(&t->level, level);
        sm_jump(&t->pan, (pan + 1.0f) * 0.5f);
    }
    if (mute && !sequencer.t[track].mute) release_track(track);
    seq_mute(&sequencer, track, mute);
}

int sends(int track, int chorus, int delay, int reverb)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK ||
        (unsigned)chorus > 127 || (unsigned)delay > 127 || (unsigned)reverb > 127) return 0;
    gb_track *t = &sound.trk[track];
    sm_set(&t->send_cho, (float)chorus * (1.0f / 127.0f));
    sm_set(&t->send_dly, (float)delay * (1.0f / 127.0f));
    sm_set(&t->send_rev, (float)reverb * (1.0f / 127.0f));
    return 1;
}

uint8_t *pattern_buffer(void) { return records; }

static int is_kit(int track) { return sound.trk[track].patch.engine == ENG_DRUM; }

static int le16(const uint8_t *p) { return p[0] | p[1] << 8; }

static int valid_condition(int c)
{
    int cycle = (c >> 3) & 7;
    return c <= SEQ_NOFILL || (c > SEQ_CHANCE && c <= SEQ_CHANCE + 9) ||
           ((c & 0xc0) == SEQ_CYCLE && cycle >= 2 && (c & 7) < cycle);
}

static int pattern_order(int track, int steps, int division, int count, int drums, uint8_t *order)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || steps < 1 || steps > SEQ_MAXSTEPS ||
        (unsigned)division >= SEQ_NDIV || (unsigned)count > SEQ_PATEV || (unsigned)drums > 1) return 0;
    for (int i = 0; i < count; ++i) {
        const uint8_t *r = records + i * RECORD_BYTES;
        int tick = le16(r), len = le16(r + 2);
        if (tick >= steps * SEQ_TPS || len < 1 || len > SEQ_MAXSTEPS * SEQ_TPS ||
            r[4] > (drums ? 15 : 127) || r[5] < 1 || r[5] > 127 ||
            !valid_condition(r[6]) || r[7] != 1) return 0;
        int j = i;
        while (j > 0 && le16(records + order[j - 1] * RECORD_BYTES) > tick) { order[j] = order[j - 1]; --j; }
        order[j] = (uint8_t)i;
    }
    return 1;
}

int pattern(int track, int steps, int division, int count)
{
    /* Match the loader's stable tick order and retain exact lengths. */
    uint8_t order[SEQ_PATEV];
    if ((unsigned)track >= SEQ_NTRK || !pattern_order(track, steps, division, count, is_kit(track), order)) return 0;

    seq_track *t = &sequencer.t[track];
    seq_pat *p = &t->pat[0];
    int same = p->steps == steps && p->n == count;
    for (int i = 0; same && i < count; ++i) {
        const uint8_t *r = records + order[i] * RECORD_BYTES;
        const seq_ev *e = &p->ev[i];
        same = e->tick == le16(r) && e->len == le16(r + 2) && e->note == r[4] &&
               e->vel == r[5] && e->cond == r[6];
    }
    if (!same) {
        release_track(track);
        seq_pat_put2(&sequencer, track, 0, 0, steps, records, count, RECORD_BYTES);
        for (int i = 0; i < count; ++i) p->ev[i].len = (uint16_t)le16(records + order[i] * RECORD_BYTES + 2);
    }
    if (t->div != division) seq_set_div_keep_ends(&sequencer, track, division);
    return 1;
}

int stage_pattern(int track, int steps, int division, int count, int drums)
{
    uint8_t order[SEQ_PATEV];
    if (!pattern_order(track, steps, division, count, drums, order)) return 0;
    /* The browser always plays slot 0. Preset changes clear only that slot. */
    seq_pat *p = &sequencer.t[track].pat[STAGED_PATTERN];
    p->steps = (uint16_t)steps;
    p->n = (uint16_t)count;
    for (int i = 0; i < count; ++i) {
        const uint8_t *r = records + order[i] * RECORD_BYTES;
        p->ev[i] = (seq_ev){ (uint16_t)le16(r), (uint16_t)le16(r + 2), r[4], r[5], r[6], r[7] };
    }
    staged_div[track] = (uint8_t)division;
    staged_drums[track] = (uint8_t)drums;
    staged |= 1u << track;
    return 1;
}

int commit_patterns(void)
{
    if (staged != (1u << SEQ_NTRK) - 1u) return 0;
    for (int i = 0; i < SEQ_NTRK; ++i) if (staged_drums[i] != is_kit(i)) return 0;
    for (int i = 0; i < SEQ_NTRK; ++i) {
        seq_track *t = &sequencer.t[i];
        seq_pat *live = &t->pat[0], *next = &t->pat[STAGED_PATTERN];
        live->steps = next->steps;
        live->n = next->n;
        memcpy(live->ev, next->ev, next->n * sizeof(seq_ev));
        if (t->div != staged_div[i]) seq_set_div_keep_ends(&sequencer, i, staged_div[i]);
    }
    staged = 0;
    return 1;
}

void master(float value)
{
    if (!initialized || !(value >= 0.0f && value <= 1.0f)) return;
    /* Don't fade from the engine default if the browser starts muted. */
    if (rendering) sm_set(&sound.master, value);
    else sm_jump(&sound.master, value);
}

void mix_gain(float value)
{
    if (initialized && value >= 1.0f && value <= 2.0f) sound.mix_gain = value;
}

float limiter(void) { return initialized ? sound.lim_gain : 1.0f; }

void preset(int track, int id)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK) return;
    int reference = id == gb_npresets;
    const jacquard_recipe *recipe = jacquard_preset(id);
    if ((unsigned)id >= (unsigned)gb_npresets && !reference && !recipe) return;
    int engine = recipe ? ENG_JACQUARD : reference ? ENG_VA : gb_presets[id].engine;
    mod_reset(track);
    seq_track *seq = &sequencer.t[track];
    if ((engine == ENG_DRUM) != is_kit(track)) {
        /* Clear events, not the track clock: lane numbers are not MIDI notes. */
        seq_clear(&sequencer, track);
        memset(seq->rat, 0, sizeof seq->rat);
    }
    memset(seq->sounding, 0, sizeof seq->sounding);

    /* Drop this track's voices and stolen tails before replacing their patch.
     * They cannot safely keep reading it after the switch. Shared send FX
     * keep decaying so the other tracks' returns are not interrupted. */
    for (int i = 0; i < GB_NVOICE + GB_NTAIL; ++i)
        if (sound.v[i].track == track) sound.v[i].state = V_FREE;
    gb_track *t = &sound.trk[track];
    t->fx_tail = 0;
    t->last_pitch = -1.0f;
    memset(t->dist_st, 0, sizeof t->dist_st);
    memset(t->filt_st, 0, sizeof t->filt_st);
    if (recipe) {
        jacquard_patch(&t->patch, recipe);
        for (int j = 0; j < JACQUARD_MAX_ROUTES; ++j) {
            const jacquard_route *r = &recipe->routes[j];
            if (r->id) mod_set(track, r->id, r->source);
        }
        sm_set(&t->send_cho, (float)recipe->chorus / 127.0f);
        sm_set(&t->send_dly, (float)recipe->delay / 127.0f);
        sm_set(&t->send_rev, (float)recipe->reverb / 127.0f);
    } else if (reference) {
        reference_patch(&t->patch);
        sm_jump(&t->send_cho, 0.0f);
        sm_jump(&t->send_dly, 0.0f);
        sm_jump(&t->send_rev, 0.0f);
    } else {
        preset_apply(&sound, track, id);
        return;
    }
    t->mono_n = 0;
    t->mono_cur = -1;
    memset(t->mono_note, 0, sizeof t->mono_note);
    memset(t->mono_own, 0, sizeof t->mono_own);
    memset(t->mono_vel, 0, sizeof t->mono_vel);
    t->lfo_ph = 0;
    t->lfo = t->lfo_rnd = t->bend = 0.0f;
    t->lfo_fade = 1.0f;
    t->slide = 0;
}

void param(int track, int id, int value)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || is_kit(track)) return;
    gb_patch *p = &sound.trk[track].patch;
    gb_pd d = control_range(p->engine, id);
    if (d.min >= d.max || value < d.min || value > d.max) return;
    if (p->engine == ENG_JACQUARD && id >= 1 && id <= 5) mod_set(track, id, (Modulation){0});
    gb_patch_set(p, id, value);
}

static int modulation_target(int track, int id)
{
    return initialized && (unsigned)track < SEQ_NTRK &&
           sound.trk[track].patch.engine == ENG_JACQUARD && id >= 1 && id <= 5;
}

static int valid_period(float period)
{
    return gb_absf(period) >= 0.01f && gb_absf(period) <= 32.0f;
}

int lfo(int track, int id, int wave, float from, float to, float period, int mode, float phase)
{
    if (!modulation_target(track, id) || wave < MOD_SINE || wave > MOD_SQUARE ||
        !valid_period(period) || (unsigned)mode > MOD_NOTE || !(phase >= 0 && phase <= 1) ||
        !(from >= 0 && from <= 127 && to >= 0 && to <= 127) ||
        from != (int)from || to != (int)to) return 0;

    /* Use the original falling-saw arithmetic with swapped endpoints. This
     * makes [from,to] rise and reproduces GROWL exactly for [123,0]. */
    mod_set(track, id, (Modulation){
        .kind = wave, .low = wave == MOD_SAW ? to : from, .high = wave == MOD_SAW ? from : to,
        .period = period, .mode = mode, .phase = phase == 1 ? 0 : phase,
    });
    return 1;
}

int modulate(int track, int id, int kind, float low, float high, float period,
             float attack, float decay, float sustain, float release, int loop)
{
    if (!modulation_target(track, id) || (unsigned)kind > MOD_ENV ||
        !(low >= 0 && low <= 127 && high >= 0 && high <= 127)) return 0;
    if (kind == MOD_ENV) {
        if (!(attack >= 0 && attack <= 10 && decay >= 0 && decay <= 10 &&
              sustain >= 0 && sustain <= 1 && release >= 0 && release <= 10 &&
              (unsigned)loop <= 1)) return 0;
    } else if (kind && !valid_period(period)) return 0;
    mod_set(track, id, (Modulation){kind, low, high, period, attack, decay, sustain, release, loop, MOD_AUTO, 0});
    return 1;
}

void note(int track, int midi, int velocity)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || is_kit(track) ||
        (unsigned)midi > 127 || (unsigned)velocity > 127) return;
    gb_owner owner = GB_OWNER(OWN_KEY, track);
    if (velocity) snd_note_on(&sound, owner, track, midi, (float)velocity / 127.0f);
    else snd_note_off(&sound, owner, track, midi);
}

void hit(int track, int lane, int velocity)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || !is_kit(track) ||
        (unsigned)lane >= 16 || velocity < 1 || velocity > 127) return;
    snd_note_on(&sound, GB_OWNER(OWN_KEY, track), track, lane, (float)velocity / 127.0f);
}

void panic(void)
{
    if (!initialized) return;
    transport(0);
    snd_kill(&sound);
    for (int i = GB_NVOICE; i < GB_NVOICE + GB_NTAIL; ++i) sound.v[i].state = V_FREE;
    sound.panic_quiet = 0;
    snd_panic(&sound);
}

int voices(void) { return snd_voices(&sound); }
