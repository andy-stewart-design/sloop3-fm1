/* SPDX-License-Identifier: GPL-3.0-only
 * Stand-alone: cc -DSLOOP_BROWSER seq/seq.c seq/test_gestures.c -o /tmp/test_gestures && /tmp/test_gestures
 */
#include "seq.h"
#include <assert.h>
#include <stdio.h>

static seq_t s;
static struct { int note, vel, source, lock_value; uint32_t tick; } events[1024];
static uint32_t offs[1024];
static int ons, releases, locks, value, owner;

static void on(seq_t *seq, int trk, int note, int vel)
{
    assert(trk == 0 && ons < 1024);
    events[ons].note = note;
    events[ons].vel = vel;
    events[ons].lock_value = value;
    if (note != 61) owner = note;
    events[ons].source = seq_slide_source(seq, trk);
    events[ons++].tick = seq->tick;
}
static void off(seq_t *seq, int trk, int note)
{
    if (owner == note) owner = -1;
    assert(trk == 0 && releases < 1024);
    offs[releases++] = seq->tick;
}
static void lock(seq_t *seq, int trk, const seq_lock *lk, int n)
{
    (void)seq;
    assert(trk == 0);
    locks++;
    value = n ? lk[0].value : -1;
}
static void play(void)
{
    seq_init(&s, 44100, 120, NULL);
    s.note_on = on;
    s.note_off = off;
    s.locks = lock;
    ons = releases = locks = 0;
    value = owner = -1;
    seq_play(&s, 1);
}
static void to(uint32_t tick)
{
    while (s.tick < tick) seq_advance_by(&s, 1u << 16);
}
static void put(int at, int note, int flags, int cond)
{
    uint8_t data[] = {at & 255, at >> 8, 96, 0, note, 80, cond, flags};
    assert(seq_pat_put2(&s, 0, 0, seq_count(&s, 0), 16, data, 1, 8) > 0);
}
static void ratchet(void)
{
    play();
    seq_set_swing(&s, -1, 25);
    seq_set_swing(&s, 0, 25);
    put(96, 60, 4 | SEQ_ACCENT, SEQ_ALWAYS);
    to(121);
    assert(ons == 1 && events[0].tick == 120);
    seq_pat_put2(&s, 0, 0, 0, 1, NULL, 0, 8);
    seq_set_div_keep_ends(&s, 0, SEQ_DIV_2BAR);
    to(200);
    const unsigned at[] = {120, 138, 156, 174};
    assert(ons == 4 && releases == 4);
    for (int i = 0; i < 4; i++) {
        assert(events[i].tick == at[i] && events[i].note == 60);
        assert(events[i].vel == ((80 - i * 10) | (i == 0 ? SEQ_ON_ACC : 0)));
        assert(offs[i] == at[i] + 13); /* 3/4 of the original swung gap of 18 */
    }
    play();
    for (int i = 0; i < 12; i++) put(0, i + 60, 4, SEQ_ALWAYS);
    to(96);
    assert(ons == 48);
    for (int i = 0; i < 48; i++) assert(events[i].tick == (uint32_t)(i / 12 * 24));
}
static void ratchet_across_bar(void)
{
    play();
    s.rate = 384;
    seq_set_bpm(&s, 60); /* one global tick per frame */
    put(SEQ_BAR - 8, 60, 4, SEQ_ALWAYS);
    seq_advance(&s, SEQ_BAR);
    assert(ons == 1 && releases == 0);
    seq_clear(&s, 0);
    seq_set_div_keep_ends(&s, 0, SEQ_DIV_2BAR);
    seq_set_bpm(&s, 120); /* two global ticks per frame */
    seq_advance(&s, 8);
    assert(s.tick == SEQ_BAR + 16 && ons == 1 && releases == 1);
    seq_advance(&s, 1);
    assert(ons == 2 && events[1].tick == SEQ_BAR + 16);
    seq_advance(&s, 50);
    assert(ons == 4 && releases == 4);
}
static void early_step_zero(void)
{
    play();
    seq_set_swing(&s, -1, 50);
    put(3 * SEQ_TPS - 1, 60, 2, SEQ_ALWAYS);
    seq_set_len(&s, 0, 3);
    to(3 * SEQ_TPS - 1);
    assert(ons == 0);
    to(3 * SEQ_TPS);
    assert(ons == 1 && events[0].tick == 287);
    to(348);
    assert(ons == 2 && events[1].tick == 347); /* even step gap: (96 + 24) / 2 */
}
static void cancel(void)
{
    play();
    put(0, 60, 4 | SEQ_SLIDE, SEQ_ALWAYS);
    to(1);
    seq_mute(&s, 0, 1);
    seq_mute(&s, 0, 0);
    to(96);
    assert(ons == 1 && releases == 1);
    seq_play(&s, 1);
    to(1);
    seq_play(&s, 0);
    seq_clear(&s, 0);
    seq_play(&s, 1);
    to(96);
    assert(ons == 2 && releases == 2);
}
static void slide(void)
{
    play();
    put(0, 60, 1 | SEQ_SLIDE, SEQ_ALWAYS);
    put(96, 61, 1, SEQ_ALWAYS);
    to(90);
    seq_clear(&s, 0);
    seq_set_div_keep_ends(&s, 0, SEQ_DIV_8);
    put(48, 65, 1 | SEQ_ACCENT, SEQ_ALWAYS);
    to(100);
    assert(ons == 2 && events[1].note == 65 && events[1].source == 60);
    assert(events[1].vel == (80 | SEQ_ON_ACC | SEQ_ON_SLID));
    assert(seq_slide_source(&s, 0) == -1);

    play();
    put(0, 60, 1 | SEQ_SLIDE, SEQ_FILL); /* not triggered */
    put(96, 65, 1, SEQ_ALWAYS);
    to(100);
    assert(ons == 1 && events[0].source == -1 && events[0].vel == 80);

    play();
    put(0, 60, 1 | SEQ_SLIDE, SEQ_ALWAYS);
    put(96, 61, 1, SEQ_FILL); /* no destination yet */
    put(109, 65, 1, SEQ_ALWAYS); /* after outgoing overlap */
    to(110);
    assert(ons == 2 && events[1].source == -1);
}
static int owns_note(seq_t *seq, int trk, int note)
{
    (void)seq;
    assert(trk == 0);
    return owner == note;
}
static void slide_priority(void)
{
    play();
    s.owns_note = owns_note;
    put(0, 60, 1 | SEQ_SLIDE, SEQ_ALWAYS);
    put(96, 61, 1 | SEQ_SLIDE, SEQ_ALWAYS); /* rejected by the test voice */
    put(100, 65, 1, SEQ_ALWAYS);
    to(101);
    assert(ons == 3 && events[1].source == 60);
    assert(events[2].note == 65 && events[2].source == 60);
}
static void repeat_boundary_locks(void)
{
    play();
    uint8_t lk[] = {0, SEQ_LK_LEVEL, 23, 1, SEQ_LK_LEVEL, 42};
    seq_locks_put(&s, 0, 0, lk, 2);
    put(168, 60, 4, SEQ_ALWAYS);
    to(169);
    assert(ons == 1 && events[0].lock_value == 42);
    seq_set_div_keep_ends(&s, 0, SEQ_DIV_8);
    to(192);
    assert(ons == 1 && value == 23);
    to(193);
    assert(ons == 2 && events[1].tick == 192 && events[1].lock_value == 42);
}
static void rest_locks(void)
{
    play();
    uint8_t lk[] = {1, SEQ_LK_LEVEL, 23};
    seq_locks_put(&s, 0, 0, lk, 1);
    seq_set_swing(&s, -1, 100);
    to(96);
    assert(locks == 0 && ons == 0);
    to(97);
    assert(locks == 1 && value == 23);
    to(193);
    assert(locks == 2 && value == -1 && ons == 0);
}
int main(void)
{
    ratchet();
    ratchet_across_bar();
    early_step_zero();
    cancel();
    slide();
    slide_priority();
    repeat_boundary_locks();
    rest_locks();
    puts("browser sequencer gestures passed");
}
