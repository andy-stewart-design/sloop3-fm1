/* SPDX-License-Identifier: GPL-3.0-only */
#include "app/engdesc.h"
#include "app/presets.h"
#include "browser/jacquard_presets.h"
#include <stdio.h>

/* Enumerate only the identities needed to audition presets in the parity test. */
int main(void)
{
    for (int e = 0; e < ENG_N; ++e) {
        for (int i = 0; i < gb_npresets; ++i) {
            if (gb_presets[i].engine == e)
                printf("%d\t%s\t%s\n", i, e == ENG_DRUM ? "DRUM" : gb_edesc[e].name, gb_presets[i].name);
        }
        if (e == ENG_VA) printf("%d\t%s\tINIT\n", gb_npresets, gb_edesc[e].name);
    }
    for (int i = 0; i < JACQUARD_COUNT; ++i)
        printf("%d\tJACQUARD\t%s\n", JACQUARD_FIRST + i, jacquard_presets[i].name);
    return 0;
}
