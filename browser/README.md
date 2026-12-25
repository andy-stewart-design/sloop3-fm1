# SLOOP 3 browser host

A standalone WebAssembly reactor and AudioWorklet for the existing engine and
sequencer. No FM-1, HAL, MIDI device, desktop simulator or external checkout
is needed. The `SLOOP_BROWSER` build flag enables eight assignable tracks
and Jacquard without changing the hardware track layout or engine list.

From the firmware root with Python 3, Emscripten, clang and Node 24:

```sh
python3 browser/build.py
python3 browser/test_native.py
python3 browser/test_jacquard.py
node --test browser/test_worklet.mjs browser/test_swap.mjs
```

Override `EMCC` or `CC` to select the compilers. The build takes the engine
sources from the root Makefile, adds preset loading, `seq/seq.c` and
the browser adapter, Jacquard and modulation, and embeds `assets/samples.bin`. Use the resulting
`build/browser/sloop3.wasm` with `browser/worklet.mjs` from the same revision.
Keep the [GPL license](../LICENSE), [sample credits](../assets/CREDITS-SAMPLES.txt),
[Loom notice](LOOM-NOTICE.txt) and [MPL license](MPL-2.0.txt) with distributed
assets and provide the corresponding source.

## Audio contract

Load the module with `audioWorklet.addModule`, then create a `sloop3` processor
with no inputs, one stereo output and `processorOptions: { module, master }`.
`module` is the compiled WebAssembly.Module; `master` is optional linear
pre-limiter gain (0–2, default +2 dB). Wait for the port's `"ready"` reply.
The processor owns its WASM instance. It pulls 64-frame stereo blocks at
44.1 kHz, converts interleaved signed 24-bit PCM to floats and carries leftover
frames to the next quantum. The native sequencer advances once per block.

The message port accepts arrays. Track indices are 0–7. Slots 0–6 start as
synths and slot 7 as a kit. Any slot can take either kind of preset. Load
sounds **before** patterns. A synth ↔ kit switch clears that slot's events and locks
but preserves length, division, swing, mixer and phase. A same-kind load keeps
events; the sender must supply a compatible lock list with the final pattern.
Both cut the slot's voices and stolen tails and cancel pending repeats, not
shared FX returns.
Drum notes are lane numbers 0–15, **not** MIDI pitches.

| Command                                                              | Meaning                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------- |
| `["preset", track, id]`                                              | Factory ID 0–193, ANALOG/INIT 194, or Jacquard 195–208.        |
| `["param", track, id, value]`                                        | Synth parameter in firmware units; see `controls.h`.           |
| `["note", track, midi, velocity]` / `["hit", track, lane, velocity]` | Live input, velocity 1–127. Synth velocity 0 releases the key. |
| `["sends", track, [chorus, delay, reverb]]`                          | Shared effect sends, each 0–127.                               |
| `["lfo", track, id, source]`                                         | Set a Jacquard LFO with independent rate, clock and phase.     |
| `["modulate", track, id, source]`                                    | Replace one Jacquard control's modulation (see below).         |
| `["tempo", bpm]` / `["transport", on]` / `["fill", on]`              | 40–240 BPM, restart or stop, and latched fill.                 |
| `["swing", value]`                                                   | Global swing, integer 0–100.                                   |
| `["pattern", track, { length, division, bytes, swing, locks }]`      | Immediately install one track pattern. See below.              |
| `["mixer", track, { level, pan, mute }]`                             | Level 0–100, pan −100…100, sequence mute (not live input).     |
| `["master", gain]` / `["resetLoudness"]` / `["panic"]`               | Adjust gain, reset measurement, or stop and silence voices.    |

Send `["batch", commands]` to apply validated main-thread edits in order in
one port callback, without rendering between commands. The allowed edits are
`tempo`, `swing`, `fill`, `master`, `preset`, `sends`, `mixer`, `param`, `lfo`,
`modulate` and `pattern`. Batches cannot contain live input, transport,
`panic`, `resetLoudness` or another batch. Live batches are not staged and
do not roll back or receive an acknowledgement.

If a renderer command throws (including during a render-time swap), the
processor sends `{ error: string }`, ignores later messages and stops
rendering rather than playing partially applied edits. The host should dispose of the failed node.

Synth presets supply their own sends; only send edited values afterwards.
Kit loads retain the previous sends. To start a kit dry, follow its preset
with `["sends", track, [0, 0, 0]]`.

Jacquard supports one source per target: Scan (1), Bend (2), Ripple (3),
Cut (4) and Res (5). A `param` write clears that target's motion. Presets
restore their own routes.

### Whole-score replacement

Send `["queue", version, score]` for the next global 4/4 bar, or
`["replace", version, score]` to apply immediately without restarting transport.
Versions are positive, increasing safe integers; the initial active version
is 0 and older or repeated score messages are ignored. Only one score can
wait: a newer queue or immediate replacement reports `{ discarded: version }`
for the superseded score. The port reports `{ applied: version }` when a score
takes effect. With transport stopped, a queue applies immediately; Stop and
Panic also promote a waiting score without restarting.

`score` is `{ bpm, swing, tracks }` (omitted swing defaults to 0) with eight ordered tracks. Each track is
`{ drums, edits, defaults }`. `edits` starts with `preset`, then includes only
parameter overrides (`param`, `lfo`, `modulate`) and any overridden `sends`
(always include sends for kits), and ends with `mixer` followed by `pattern`.
`defaults` contains the remaining factory parameter descriptions and default
sends when omitted from `edits`. These undo intervening edits to unchanged
presets, not replace factory values after a preset load. Master and fill are
live-only and are never part of a score.

The worklet stages all eight patterns on receipt and updates its diff as live
edits arrive. It checks the bar before each native block refill, not while
consuming cached PCM. At the crossing, it advances the old sequencer up to
the bar, applies the precomputed strip changes, commits the new patterns
together, then advances the rest of the block. Immediate edits use the same
pattern installer. Both preserve track phase and latched gate and ratchet
deadlines on unchanged sounds even across division changes. Deadlines follow
tempo; new events use the installed grid, and changed locks reconcile at the
current nominal step. Preset loads cut voices and repeats on that slot.
Mute and Stop release sequenced gates and cancel repeats; Panic also clears
voices and effects. This orders events, not PCM edits within a render block.

Append the active score version to live batches, notes and hits to protect
against races: `["batch", edits, baseVersion]`,
`["note", track, midi, velocity, baseVersion]` or
`["hit", track, lane, velocity, baseVersion]`. A mismatch drops score edits
and new triggers, but not master, fill or note-offs. Transport and Panic are
unversioned. Commands without a version still work as before.

### LFOs

Send `["lfo", track, id, [wave, from, to, period, mode, phase]]`.
The matching WASM export is `lfo(track, id, wave, from, to, period, mode, phase)`.
It returns 1 on success or 0 without changing the route on invalid input.

- Wave: 1 sine, 2 triangle, 3 **rising saw**, 4 square. Endpoints are
  integers 0–127. Reverse them to invert the waveform.
- Period: positive for bars per cycle, negative for −Hz (magnitude 0.01–32).
  Bar rates follow tempo changes; Hz rates do not.
- Mode: 1 transport (restart with the sequencer), 2 free (continuous),
  3 note (restart on each voice trigger, not pitch-only legato). Pass 0
  for the default: transport for bars, free for Hz.
- Phase: initial fraction of a cycle in [0, 1]; 1 wraps to 0. For example,
  `["lfo", 0, 4, [3, 100, 20, 2, 3, 0.25]]` starts each note's Cut at 80
  and sweeps down, repeating every two bars.

Clocks advance once per 64-frame block. While playing, bar rates follow
the sequencer's actual advance. While stopped, all clocks continue for
live keys and release tails. Each `transport(1)` restarts the sequencer
and the transport clock only. Rewriting a route does not reset a clock.

### Envelopes and legacy modulation

The original `modulate` command still accepts
`[kind, low, high, period, attack, decay, sustain, release, loop]`:

- Kind 0 clears. Kinds 1–4 use the default clock and zero phase. Kind 3
  here and in factory recipes is a **falling saw**. To replay it with
  `lfo`, reverse the endpoints: GROWL's Scan becomes
  `["lfo", 0, 1, [3, 123, 0, 0.0625, 1, 0]]`.
- Kind 5 is a per-note envelope with attack, decay and release in seconds
  (0–10), sustain 0–1 and loop 0 or 1. A loop repeats without a sustain hold.
- Range endpoints are absolute 0–127 values and may descend. Use zero for
  unused fields, e.g. `["modulate", 0, 1, [1, 20, 100, 4, 0, 0, 0, 0, 0]]`
  for a four-bar Scan sweep on slot 0.

### Patterns and reporting

The pattern length is 1–128 steps. Division is a `SEQ_DIV_*` index from
[seq.h](../seq/seq.h). `bytes` is a Uint8Array of up to 128 eight-byte records:
start tick and duration (unsigned little-endian 16-bit each), pitch or lane,
velocity, condition, and flags. A step is 96 local ticks. Wrap starts into the
loop before sending. In the flags byte, bits 0–2 encode the total ratchet
count (1–4), bit 4 enables outgoing slide (synth only), and bit 5 enables
accent. All other bits must be zero. Accent forces full velocity on the first attack;
repeats taper from the stored velocity. A slide needs a still-sounding sequenced mono
source, not a preceding event in the replacement pattern.

Per-track `swing` is an integer 0–100; add it to global swing and clamp to 100.
Sequenced swing delays odd steps on straight divisions by up to 48 local ticks;
triplet divisions ignore it. A launched ratchet keeps its original timing even
if later edits change the swing, division or source event.

Each track has **384 pending ratchet chains**. Dense replacements can fill the
pool because earlier chains keep playing. If no slot is free, the new event
still fires once, but none of its repeats are scheduled. Already scheduled
chains are not evicted. A completed or cancelled chain frees its slot.

`locks` is a Uint8Array of up to 32 three-byte records `[step, id, offset]`,
strictly sorted by step and then control ID, without duplicates. Step indices
are zero-based and must be within the visible loop. The offset is the integer
value minus the control minimum. Use synth control IDs 0–11 or 15 when supported
by the current engine (validated against the final preset for staged patterns).
Strip IDs 48–53 are level, pan, chorus, delay, reverb and bipolar strip filter,
respectively. Pan and strip filter have minimum −64; the other strip controls
have minimum 0. All six use byte offsets 0–127. In particular, strip filter ID
53 is not Jacquard's filter-mode control (ID 6).

Omitted pattern `swing` and `locks` default to 0 and empty. The matching native
entry points are `pattern(track, length, division, count, swing, nlocks)` and
`stage_pattern(track, length, division, count, drums, swing, nlocks)`, with
event records in `pattern_buffer()` and lock records in `lock_buffer()`
for both calls. Locks follow nominal steps, not event onsets
or conditions. They also work on rests and one-step loops. A numeric lock
masks modulation at render time without replacing the route or restarting it.

The port reports eight playheads in slot order while playing. A
`["transport", true, generation]` Play includes that nonnegative safe integer
in every playhead report as `{ positions, generation }` until Stop, Panic, or
another Play. Legacy `["transport", true]` reports only `{ positions }`, even
after a previous Play supplied a token. Meter reports are unchanged: voices,
render load, stereo peaks, limiter reduction, LUFS and true peak. Reports
describe rendered audio, never clock the sequencer.

## Tests

The native test builds the same adapter with the host compiler and compares
PCM, voices, playheads and limiter gain against the built WASM. It enumerates
factory sounds directly from the firmware, including all 16 lanes of each kit.
The worklet test runs the actual processor with simulated worklet globals under
Node. Set `SLOOP3_WORKLET` and `SLOOP3_WASM` to test packaged copies.

The Jacquard test checks modulation timing, envelopes, filters and sends.
For a separate raw oscillator and wavetable comparison, run
`python3 browser/test_jacquard.py /path/to/fm1-loom` against
[LOOM-8 at 1e1f17d](https://github.com/charlesvestal/fm1-loom/tree/1e1f17d47823bc87426d99e4fcecba262779bdd7)
with its pinned `base` submodule initialized. This does not compare full
patches: voice envelopes, drive, gain staging and effects differ.
