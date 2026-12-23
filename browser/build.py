#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Build the standalone browser reactor from this firmware checkout."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
BROWSER = ROOT / 'browser'
BUILD = ROOT / 'build/browser'
WASM = BUILD / 'sloop3.wasm'
EXPORTS = 'init rate frames render preset param note hit panic voices master mix_gain limiter tempo transport fill position mixer pattern_buffer pattern'.split()
CFLAGS = ['-O2', '-std=c11', '-ffp-contract=off', '-I', ROOT]


def sources():
    engine = re.search(r'^ENGINE\s*=\s*(.+)$', (ROOT / 'Makefile').read_text(), re.M)[1]
    return [ROOT / f for f in engine.split() + ['app/presets.c', 'app/preset_data.c']]


def sample_include(tmp):
    data = (ROOT / 'assets/samples.bin').read_bytes()
    with (tmp / 'sample_bank.inc').open('w') as f:
        f.write('_Alignas(4) static const uint8_t sample_bank[] = {\n')
        for offset in range(0, len(data), 16):
            f.write('    ' + ', '.join(f'0x{b:02x}' for b in data[offset:offset + 16]) + ',\n')
        f.write('};\n')


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def build_native(output, *extra, adapter_include=None):
    """Compile firmware with extra sources/flags; include the adapter if requested."""
    adapter = []
    if adapter_include is not None:
        seq = ROOT / 'seq/seq.c'
        if sys.platform == 'darwin':
            # Firmware's flash section is ELF-only; leave the source untouched.
            local_seq = adapter_include / 'seq.c'
            local_seq.write_text(seq.read_text().replace('__attribute__((section(".xtext.seq")))', ''))
            seq = local_seq
        adapter = ['-I', adapter_include, '-I', ROOT / 'seq', BROWSER / 'adapter.c', seq]
    run(os.environ.get('CC', 'clang'), *CFLAGS, *sources(), *adapter, *extra, '-lm', '-o', output)


def main():
    BUILD.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        tmp = Path(temp)
        sample_include(tmp)
        wasm = tmp / WASM.name
        run(os.environ.get('EMCC', 'emcc'), *CFLAGS, '-I', tmp, *sources(), ROOT / 'seq/seq.c', BROWSER / 'adapter.c',
            '--no-entry', '-sSTANDALONE_WASM=1', '-sFILESYSTEM=0', '-sALLOW_MEMORY_GROWTH=0',
            '-sINITIAL_MEMORY=1048576', '-sSUPPORT_LONGJMP=0',
            '-sBINARYEN_EXTRA_PASSES=--remove-exports=__indirect_function_table',
            '-sEXPORTED_FUNCTIONS=' + json.dumps(['_' + e for e in EXPORTS]), '-lm', '-o', wasm)
        wasm.replace(WASM)


if __name__ == '__main__':
    main()
