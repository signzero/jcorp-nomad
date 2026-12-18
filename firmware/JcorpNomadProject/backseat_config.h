// backseat_config.h: build switches for Backseat, the media-only, stability-first fork
// of Jcorp Nomad for the ESP32-P4-NANO. ("Backseat" is a provisional working name.)
//
// Every switch here is a compile-time default that can be overridden with -D on the
// command line (build-p4.sh passes NOMAD_EXTRA_DEFS through). Nothing upstream is
// deleted: a switch set to its upstream value gives upstream behaviour.
//
// Included first by nomad_board.h, so every translation unit sees the same values.

#ifndef BACKSEAT_CONFIG_H
#define BACKSEAT_CONFIG_H

// Master switch. 1 = Backseat defaults below. 0 = every feature and tuning value as
// upstream Nomad ships it (useful to bisect a regression against stock behaviour).
#ifndef BACKSEAT
#define BACKSEAT 1
#endif

// ---- Section 1: feature switches (non-media extras) --------------------------------

// ---- Section 2: media-only interface defaults --------------------------------------

// ---- Section 3: Wi-Fi and SD tuning ------------------------------------------------

// ---- Section 4: stability ----------------------------------------------------------

// ---- Section 5: bench build ---------------------------------------------------------

#endif  // BACKSEAT_CONFIG_H
