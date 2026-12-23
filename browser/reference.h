/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include "engine/engine.h"

/* The original POC saw, not a firmware factory preset. */
static inline void reference_patch(gb_patch *p)
{
    static const int e[] = {0, 0, 0, 0, 90, 0, 0, 0};
    static const int adsr[] = {10, 70, 90, 60};
    gb_patch_default(p, ENG_VA);
    for (int i = 0; i < 8; ++i) gb_patch_set(p, SP_E0 + i, e[i]);
    for (int i = 0; i < 4; ++i) gb_patch_set(p, SP_ATK + i, adsr[i]);
    gb_patch_set(p, SP_TRIM, 0);
}
