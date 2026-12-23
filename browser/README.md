# SLOOP 3 browser host

A standalone WebAssembly reactor and AudioWorklet for the existing engine and
sequencer. No FM-1, HAL, MIDI device, desktop simulator or external checkout
is needed. This directory does not change the hardware build.

From the firmware root with Python 3, Emscripten, clang and Node 24:

```sh
python3 browser/build.py
python3 browser/test_native.py
node --test browser/test_worklet.mjs
```

Override `EMCC` or `CC` to select the compilers. The build takes the engine
sources from the root Makefile, adds preset loading, `seq/seq.c` and
`browser/adapter.c`, and embeds `assets/samples.bin`. Use the resulting
`build/browser/sloop3.wasm` with `browser/worklet.mjs` from the same revision.
Keep the [GPL license](../LICENSE) and [sample credits](../assets/CREDITS-SAMPLES.txt)
with distributed assets and provide the corresponding source.

## Audio contract

Load the module with `audioWorklet.addModule`, then create a `sloop3` processor
with no inputs, one stereo output and `processorOptions: { module, master }`.
`module` is the compiled WebAssembly.Module; `master` is optional linear
pre-limiter gain (0–2, default +2 dB). Wait for the port's `"ready"` reply.
The processor owns its WASM instance. It pulls 64-frame stereo blocks at
44.1 kHz, converts interleaved signed 24-bit PCM to floats and carries leftover
frames to the next quantum. The native sequencer advances once per block.

The message port accepts arrays. Track indices are 0–3 for synths and 4 for
drums; drum notes are lane numbers 0–15, **not** MIDI pitches.

| Command                                                       | Meaning                                                                            |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `["preset", track, id]`                                       | Absolute factory preset or kit ID. The extra ANALOG/INIT patch uses `gb_npresets`. |
| `["param", track, id, value]`                                 | Synth parameter in firmware units; see `controls.h`.                               |
| `["note", track, midi, velocity]` / `["hit", lane, velocity]` | Live input, velocity 1–127. Synth velocity 0 releases the key.                     |
| `["tempo", bpm]` / `["transport", on]` / `["fill", on]`       | 40–240 BPM, restart or stop, and latched fill.                                     |
| `["pattern", track, { length, division, bytes }]`             | Immediately install one track pattern. See below.                                  |
| `["mixer", track, { level, pan, mute }]`                      | Level 0–100, pan −100…100, sequence mute (not live input).                         |
| `["master", gain]` / `["resetLoudness"]` / `["panic"]`        | Adjust gain, reset measurement, or stop and silence voices.                        |

The pattern length is 1–128 steps. Division is a `SEQ_DIV_*` index from
[seq.h](../seq/seq.h). `bytes` is a Uint8Array of up to 128 eight-byte records:
start tick and duration (unsigned little-endian 16-bit each), pitch or lane,
velocity, condition, and 1 (single trigger). A step is 96 local ticks.
Wrap starts into the loop before sending. A changed pattern releases that
track's sequenced notes; this is **not** a queued whole-score replacement.

The port reports playheads as `{ positions }` while playing and separately
reports voices, render load, stereo peaks, limiter reduction, LUFS and true
peak. Reports describe rendered audio, never clock the sequencer.

## Tests

The native test builds the same adapter with the host compiler and compares
PCM, voices, playheads and limiter gain against the built WASM. It enumerates
factory sounds directly from the firmware, including all 16 lanes of each kit.
The worklet test runs the actual processor with simulated worklet globals under
Node. Set `SLOOP3_WORKLET` and `SLOOP3_WASM` to test packaged copies.
