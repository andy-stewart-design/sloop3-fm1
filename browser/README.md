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
node --test browser/test_worklet.mjs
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
sounds **before** patterns. A synth ↔ kit switch clears that slot's events
but preserves length, division, mixer and phase. A same-kind change keeps
events. Both cut the slot's voices and stolen tails, not shared FX returns.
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
| `["pattern", track, { length, division, bytes }]`                    | Immediately install one track pattern. See below.              |
| `["mixer", track, { level, pan, mute }]`                             | Level 0–100, pan −100…100, sequence mute (not live input).     |
| `["master", gain]` / `["resetLoudness"]` / `["panic"]`               | Adjust gain, reset measurement, or stop and silence voices.    |

Send `["batch", commands]` to apply validated main-thread edits in order in
one port callback, without rendering between commands. The allowed edits are
`tempo`, `fill`, `master`, `preset`, `sends`, `mixer`, `param`, `lfo`,
`modulate` and `pattern`. Batches cannot contain live input, transport,
`panic`, `resetLoudness` or another batch. There is no staging, bar alignment,
acknowledgement or rollback.

If a renderer command throws (inside or outside a batch), the processor sends
`{ error: string }`, ignores later messages and stops rendering rather than
playing partially applied edits. The host should dispose of the failed node.

Synth presets supply their own sends; only send edited values afterwards.
Kit loads retain the previous sends. To start a kit dry, follow its preset
with `["sends", track, [0, 0, 0]]`.

Jacquard supports one source per target: Scan (1), Bend (2), Ripple (3),
Cut (4) and Res (5). A `param` write clears that target's motion. Presets
restore their own routes.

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
velocity, condition, and 1 (single trigger). A step is 96 local ticks.
Wrap starts into the loop before sending. A changed pattern releases that
track's sequenced notes; this is **not** a queued whole-score replacement.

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
