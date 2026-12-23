/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include "engine/engine.h"
#include "engine/fm6.h"

/* Factory-only choices for hardware slots that would otherwise be empty.
 * SLICE is different: the engine falls back to BREAK for empty USR slots,
 * so keep its original options and the exact USR SLICE preset value. */
static inline gb_pd control_range(int engine, int id)
{
    gb_pd none = {0, 0, 0};
    if (id == SP_TRIM || (id >= SP_ATK && id <= SP_REL)) return gb_sp[id];
    if ((unsigned)id >= SP_ATK) return none;
    gb_pd d = gb_engines[engine]->ed[id];
    if ((engine == ENG_SAMPLE || engine == ENG_GRAIN) && id == SP_E0) d.max = 7;
    if (engine == ENG_FM6 && id == SP_E7) d.max = FM6_NFACTORY - 1;
    return d;
}
