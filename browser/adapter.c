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

enum { DEFAULT_KIT_TRACK = 7, RECORD_BYTES = 8, LOCK_BYTES = 3, STAGED_PATTERN = 1 };
_Static_assert(SEQ_NTRK == 8 && GB_NTRACK == SEQ_NTRK && GB_NVOICE == 32, "track and voice layout");
static gb_sound sound;
static seq_t sequencer;
static uint8_t records[SEQ_PATEV * RECORD_BYTES], lock_records[SEQ_LOCKS * LOCK_BYTES];
_Static_assert(sizeof lock_records == 96, "the adapter ABI exposes 32 lock records");
static int16_t fx_mem[GB_FX_MEM], punch_mem[GB_PUNCH_MEM];
static int32_t output[2 * GB_BLOCK];
static int initialized, rendering;
static uint8_t staged, staged_div[SEQ_NTRK], staged_drums[SEQ_NTRK], staged_swing[SEQ_NTRK];
static const uint64_t bar_pos = (uint64_t)SEQ_BAR << 16;
static uint64_t split_start, split_rest;
static int split_pending;  /* A zero remainder is still a split. */

enum { MIX_LOCKS = SEQ_LK_END - SEQ_LK_LEVEL };
static struct {
    float param[SP_TRIM + 1], mix[MIX_LOCKS];
    unsigned param_mask, mix_mask;
} assigned[SEQ_NTRK];

static gb_smooth *mix_control(int track, int id)
{
    gb_track *t = &sound.trk[track];
    switch (id) {
    case SEQ_LK_LEVEL: return &t->level;
    case SEQ_LK_PAN: return &t->pan;
    case SEQ_LK_CHO: return &t->send_cho;
    case SEQ_LK_DLY: return &t->send_dly;
    case SEQ_LK_REV: return &t->send_rev;
    default: return &t->filt;
    }
}

static void assign_mix(int track, int id, float value, int jump)
{
    int k = id - SEQ_LK_LEVEL;
    assigned[track].mix[k] = value;
    if (assigned[track].mix_mask & (1u << k)) return;
    gb_smooth *control = mix_control(track, id);
    if (jump) sm_jump(control, value);
    else sm_set(control, value);
}

static void sequence_locks(seq_t *s, int track, const seq_lock *lk, int n)
{
    (void)s;
    gb_patch *p = &sound.trk[track].patch;
    unsigned params = 0, mix = 0;
    for (int i = 0; i < n; ++i) {
        int id = lk[i].param, value = lk[i].value;
        if (id < SEQ_LK_LEVEL) {
            gb_pd d = control_range(p->engine, id);
            if (p->engine == ENG_DRUM || d.min >= d.max || value > d.max - d.min) continue;
            gb_patch_set(p, id, d.min + value);
            params |= 1u << id;
        } else {
            float target = (float)value / 127.0f;
            if (id == SEQ_LK_PAN || id == SEQ_LK_FILT) {
                int bipolar = value - 64;
                target = (float)bipolar / (bipolar < 0 ? 64 : 63);
                if (id == SEQ_LK_PAN) target = (target + 1.0f) * 0.5f;
            }
            sm_set(mix_control(track, id), target);
            mix |= 1u << (id - SEQ_LK_LEVEL);
        }
    }
    unsigned released = assigned[track].param_mask & ~params;
    for (int id = 0; released && id <= SP_TRIM; ++id)
        if (released & (1u << id)) p->p[id] = assigned[track].param[id];
    released = assigned[track].mix_mask & ~mix;
    for (int k = 0; released && k < MIX_LOCKS; ++k)
        if (released & (1u << k)) sm_set(mix_control(track, SEQ_LK_LEVEL + k), assigned[track].mix[k]);
    assigned[track].param_mask = params;
    assigned[track].mix_mask = mix;
    mod_lock_mask(track, params);
}

static void reconcile_locks(int track)
{
    seq_track *t = &sequencer.t[track];
    const seq_pat *p = &t->pat[0];
    int step = sequencer.playing ? (int)seq_step_of(&sequencer, track) : -1;
    int start = 0, end;
    while (start < p->nlock && p->lk[start].step < step) ++start;
    end = start;
    while (end < p->nlock && p->lk[end].step == step) ++end;
    sequence_locks(&sequencer, track, p->lk + start, end - start);
    t->lock_step = (int16_t)(end > start ? step : -1);
    t->empty_lock_step = (uint8_t)(end > start ? 0 : step + 1);
}

static int owns_mono_note(seq_t *s, int track, int note)
{
    (void)s;
    gb_owner owner = GB_OWNER(OWN_SEQ, track);
    const gb_track *t = &sound.trk[track];
    if (note < 0 || t->mono_cur != note || gb_vmode(t->patch.p) == VM_POLY) return 0;
    for (int i = 0; i < GB_NVOICE; ++i) {
        const gb_voice *v = &sound.v[i];
        if (v->state == V_ON && v->track == track && v->note == note && v->owner == owner) return 1;
    }
    return 0;
}

static void sequence_on(seq_t *s, int track, int midi, int velocity)
{
    gb_owner owner = GB_OWNER(OWN_SEQ, track);
    int slide = (velocity & SEQ_ON_SLID) && owns_mono_note(s, track, seq_slide_source(s, track));
    /* Match the firmware's full-scale accent after snd_note_on clamps velocity. */
    float level = (velocity & SEQ_ON_ACC) ? 1.0f : (float)(velocity & 127) / 127.0f;
    if (slide) snd_slide(&sound, track, 1);
    snd_note_on(&sound, owner, track, midi, level);
    if (slide) snd_slide(&sound, track, 0);
}

static void sequence_off(seq_t *s, int track, int midi)
{
    (void)s;
    snd_note_off(&sound, GB_OWNER(OWN_SEQ, track), track, midi);
}

void init(void)
{
    if (initialized) return;
    snd_init(&sound, fx_mem, punch_mem);
    smp_bank_set(sample_bank);
    sound.beat = GB_SR * 0.5f;
    sound.grid = -1.0f;
    seq_init(&sequencer, GB_SR, 120.0f, NULL);  /* No history; quant defaults to 0. */
    sequencer.owns_note = owns_mono_note;
    sequencer.note_on = sequence_on;
    sequencer.note_off = sequence_off;
    gb_patch_default(&sound.trk[DEFAULT_KIT_TRACK].patch, ENG_DRUM);
    sequencer.locks = sequence_locks;
    for (int track = 0; track < SEQ_NTRK; ++track) {
        memcpy(assigned[track].param, sound.trk[track].patch.p, sizeof assigned[track].param);
        for (int k = 0; k < MIX_LOCKS; ++k)
            assigned[track].mix[k] = mix_control(track, SEQ_LK_LEVEL + k)->tgt;
    }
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
    /* Step zero is active even if the first render advances less than one tick. */
    if (on) {
        for (int track = 0; track < SEQ_NTRK; ++track) reconcile_locks(track);
    }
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
    assign_mix(track, SEQ_LK_LEVEL, level, !rendering);
    assign_mix(track, SEQ_LK_PAN, (pan + 1.0f) * 0.5f, !rendering);
    seq_mute(&sequencer, track, mute);  /* Releases sequenced gates and cancels repeats, not live keys. */
}

int sends(int track, int chorus, int delay, int reverb)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK ||
        (unsigned)chorus > 127 || (unsigned)delay > 127 || (unsigned)reverb > 127) return 0;
    assign_mix(track, SEQ_LK_CHO, (float)chorus * (1.0f / 127.0f), 0);
    assign_mix(track, SEQ_LK_DLY, (float)delay * (1.0f / 127.0f), 0);
    assign_mix(track, SEQ_LK_REV, (float)reverb * (1.0f / 127.0f), 0);
    return 1;
}

uint8_t *pattern_buffer(void) { return records; }
uint8_t *lock_buffer(void) { return lock_records; }

static void update_strip_swing(int track)
{
    sound.trk[track].swing = (uint8_t)gb_clampi(sequencer.swing + sequencer.t[track].swing, 0, 100);
}

void swing(int value)
{
    if (!initialized || (unsigned)value > 100) return;
    seq_set_swing(&sequencer, -1, value);
    for (int track = 0; track < SEQ_NTRK; ++track) update_strip_swing(track);
}

static int is_kit(int track) { return sound.trk[track].patch.engine == ENG_DRUM; }

static int le16(const uint8_t *p) { return p[0] | p[1] << 8; }

static int valid_condition(int c)
{
    int cycle = (c >> 3) & 7;
    return c <= SEQ_NOFILL || (c > SEQ_CHANCE && c <= SEQ_CHANCE + 9) ||
           ((c & 0xc0) == SEQ_CYCLE && cycle >= 2 && (c & 7) < cycle);
}

/* Staging knows the future kind but not its engine. Validate specific raw
 * control ranges once the final preset is installed, before committing. */
static int valid_lock_value(int engine, int id, int value)
{
    if (id >= SEQ_LK_LEVEL) return id < SEQ_LK_END && value <= 127;
    if (!(id <= SP_REL || id == SP_TRIM)) return 0;
    if (engine < 0) return 1;
    if (engine == ENG_DRUM) return 0;
    gb_pd d = control_range(engine, id);
    return d.min < d.max && value <= d.max - d.min;
}

int validate_pattern_locks(int preset_id, int nlocks)
{
    if (!initialized || (unsigned)nlocks > SEQ_LOCKS) return 0;
    int engine;
    if ((unsigned)preset_id < (unsigned)gb_npresets) engine = gb_presets[preset_id].engine;
    else if (preset_id == gb_npresets) engine = ENG_VA;
    else if (jacquard_preset(preset_id)) engine = ENG_JACQUARD;
    else return 0;
    for (int i = 0; i < nlocks; ++i) {
        const uint8_t *r = lock_records + i * LOCK_BYTES;
        if (!valid_lock_value(engine, r[1], r[2])) return 0;
    }
    return 1;
}

static int decode_pattern(int track, int steps, int division, int count, int drums,
                          int track_swing, int nlocks, int engine, seq_pat *p)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || steps < 1 || steps > SEQ_MAXSTEPS ||
        (unsigned)division >= SEQ_NDIV || (unsigned)count > SEQ_PATEV || (unsigned)drums > 1 ||
        (unsigned)track_swing > 100 || (unsigned)nlocks > SEQ_LOCKS) return 0;
    p->steps = (uint16_t)steps;
    p->n = (uint16_t)count;
    p->nlock = (uint8_t)nlocks;
    for (int i = 0; i < count; ++i) {
        const uint8_t *r = records + i * RECORD_BYTES;
        int tick = le16(r), len = le16(r + 2), rat = r[7] & 7;
        if (tick >= steps * SEQ_TPS || len < 1 || len > SEQ_MAXSTEPS * SEQ_TPS ||
            r[4] > (drums ? 15 : 127) || r[5] < 1 || r[5] > 127 || !valid_condition(r[6]) ||
            rat < 1 || rat > 4 || (r[7] & ~(7 | SEQ_ACCENT | (drums ? 0 : SEQ_SLIDE)))) return 0;
        int j = i;
        while (j > 0 && p->ev[j - 1].tick > tick) { p->ev[j] = p->ev[j - 1]; --j; }
        p->ev[j] = (seq_ev){ (uint16_t)tick, (uint16_t)len, r[4], r[5], r[6], r[7] };
    }
    int prev = -1;
    for (int i = 0; i < nlocks; ++i) {
        const uint8_t *r = lock_records + i * LOCK_BYTES;
        int key = (r[0] << 8) | r[1];
        if (r[0] >= steps || key <= prev || !valid_lock_value(engine, r[1], r[2])) return 0;
        p->lk[i] = (seq_lock){ r[0], r[1], r[2] };
        prev = key;
    }
    return 1;
}

static void install_pattern(int track, const seq_pat *next, int division, int track_swing)
{
    seq_track *t = &sequencer.t[track];
    seq_pat *p = &t->pat[0];
    /* Byte comparison includes all event flags. Preserve already triggered
     * notes and repeats even if their source events are removed or altered. */
    size_t event_bytes = next->n * sizeof(seq_ev), lock_bytes = next->nlock * sizeof(seq_lock);
    int same_grid = p->steps == next->steps && t->div == division;
    int same_locks = p->nlock == next->nlock && !memcmp(p->lk, next->lk, lock_bytes);
    if (p->n != next->n || memcmp(p->ev, next->ev, event_bytes)) memcpy(p->ev, next->ev, event_bytes);
    if (!same_locks) memcpy(p->lk, next->lk, lock_bytes);
    p->steps = next->steps;
    p->n = next->n;
    p->nlock = next->nlock;
    if (t->div != division) seq_set_div_keep_ends(&sequencer, track, division);
    if (t->swing != track_swing) {
        seq_set_swing(&sequencer, track, track_swing);
        update_strip_swing(track);
    }
    if (!same_grid || !same_locks) reconcile_locks(track);
}

int pattern(int track, int steps, int division, int count, int track_swing, int nlocks)
{
    seq_pat next;
    if ((unsigned)track >= SEQ_NTRK ||
        !decode_pattern(track, steps, division, count, is_kit(track), track_swing, nlocks,
                        sound.trk[track].patch.engine, &next)) return 0;
    install_pattern(track, &next, division, track_swing);
    return 1;
}

int stage_pattern(int track, int steps, int division, int count, int drums, int track_swing, int nlocks)
{
    seq_pat next;
    if (!decode_pattern(track, steps, division, count, drums, track_swing, nlocks,
                        drums ? ENG_DRUM : -1, &next)) return 0;
    /* Preset changes clear only the live slot. Publish only valid uploads. */
    seq_pat *p = &sequencer.t[track].pat[STAGED_PATTERN];
    p->steps = next.steps;
    p->n = next.n;
    p->nlock = next.nlock;
    memcpy(p->ev, next.ev, next.n * sizeof(seq_ev));
    memcpy(p->lk, next.lk, next.nlock * sizeof(seq_lock));
    staged_div[track] = (uint8_t)division;
    staged_drums[track] = (uint8_t)drums;
    staged_swing[track] = (uint8_t)track_swing;
    staged |= 1u << track;
    return 1;
}

int commit_patterns(void)
{
    if (staged != (1u << SEQ_NTRK) - 1u) return 0;
    for (int i = 0; i < SEQ_NTRK; ++i) {
        if (staged_drums[i] != is_kit(i)) return 0;
        const seq_pat *next = &sequencer.t[i].pat[STAGED_PATTERN];
        for (int j = 0; j < next->nlock; ++j)
            if (!valid_lock_value(sound.trk[i].patch.engine, next->lk[j].param, next->lk[j].value)) return 0;
    }
    for (int i = 0; i < SEQ_NTRK; ++i) {
        const seq_pat *next = &sequencer.t[i].pat[STAGED_PATTERN];
        install_pattern(i, next, staged_div[i], staged_swing[i]);
        if (next->nlock && sequencer.t[i].lock_step != (int)seq_step_of(&sequencer, i)) reconcile_locks(i);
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
    unsigned held_mix = assigned[track].mix_mask;
    float old_cur[MIX_LOCKS];
    for (int k = 0; k < MIX_LOCKS; ++k) {
        gb_smooth *m = mix_control(track, SEQ_LK_LEVEL + k);
        old_cur[k] = m->cur;
        if (held_mix & (1u << k)) sm_set(m, assigned[track].mix[k]);
    }
    assigned[track].param_mask = assigned[track].mix_mask = 0;
    if ((engine == ENG_DRUM) != is_kit(track)) {
        /* Clear events, not the track clock: lane numbers are not MIDI notes. */
        seq_clear(&sequencer, track);
    }
    memset(seq->rat, 0, sizeof seq->rat);
    seq->rat_used = 0;
    seq->slide_slot = seq->slide_source = 0;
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
        goto restore_locks;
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
restore_locks:
    memcpy(assigned[track].param, t->patch.p, sizeof assigned[track].param);
    for (int k = 0; k < MIX_LOCKS; ++k) {
        gb_smooth *m = mix_control(track, SEQ_LK_LEVEL + k);
        assigned[track].mix[k] = m->tgt;
        if (held_mix & (1u << k)) m->cur = old_cur[k];
    }
    reconcile_locks(track);
}

void param(int track, int id, int value)
{
    if (!initialized || (unsigned)track >= SEQ_NTRK || is_kit(track)) return;
    gb_patch *p = &sound.trk[track].patch;
    gb_pd d = control_range(p->engine, id);
    if (d.min >= d.max || value < d.min || value > d.max) return;
    if (p->engine == ENG_JACQUARD && id >= 1 && id <= 5) mod_set(track, id, (Modulation){0});
    float effective = p->p[id];
    gb_patch_set(p, id, value);
    assigned[track].param[id] = p->p[id];
    if (assigned[track].param_mask & (1u << id)) p->p[id] = effective;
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
    if (velocity) {
        snd_note_on(&sound, owner, track, midi, (float)velocity / 127.0f);
        /* A displaced voice no longer carries slide intent, even if mono
         * priority later returns to its still-held key. */
        seq_track *t = &sequencer.t[track];
        if (t->slide_slot && !owns_mono_note(&sequencer, track, t->sounding[t->slide_slot - 1].note))
            t->slide_slot = 0;
    } else snd_note_off(&sound, owner, track, midi);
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
