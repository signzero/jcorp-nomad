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
// Code: BackseatLog.h (logs, boot record) and BackseatStability.h (watchdogs, self-healing,
// /health). Every switch below at 0 leaves that part out and behaves as upstream.

// Watchdogs. 1 = the task watchdog's timeout becomes BACKSEAT_WDT_TIMEOUT_S (upstream keeps
// sdkconfig's 5 s; async_tcp and the CPU0 idle task are on it either way), a supervisor task
// joins it, and the supervisor restarts the board when loop() has not come round for
// BACKSEAT_LOOP_STALL_S. Upstream: 0.
#ifndef BACKSEAT_WDT
#define BACKSEAT_WDT BACKSEAT
#endif
#ifndef BACKSEAT_WDT_TIMEOUT_S
#define BACKSEAT_WDT_TIMEOUT_S 12        // a real hang still resets in seconds; a slow card doesn't
#endif
#ifndef BACKSEAT_WDT_IDLE_CPU1
#define BACKSEAT_WDT_IDLE_CPU1 0         // 1 = also watch CPU1's idle task (upstream doesn't)
#endif
#ifndef BACKSEAT_LOOP_STALL_S
#define BACKSEAT_LOOP_STALL_S 120        // loop() runs card recovery, so it may block for ~10 s
#endif

// Self-healing without a restart: the hotspot brought back after it stops or the radio
// co-processor resets, the hotspot's DHCP server restarted if it stops (issue #126).
// Upstream: 0 (checks DHCP once at boot only).
#ifndef BACKSEAT_SELFHEAL
#define BACKSEAT_SELFHEAL BACKSEAT
#endif

// Restart as the last resort, never while a film is moving bytes or firmware is being
// written: internal or DMA memory under its floor for BACKSEAT_HEAP_FLOOR_S, the hotspot
// down for BACKSEAT_AP_DOWN_S, or the web server not answering a request to itself
// (127.0.0.1) BACKSEAT_PROBE_FAILS times in a row. These restarts count towards
// NomadSupport's safe mode, and after BACKSEAT_RESTART_LIMIT in a row (each within
// 30 min of its start) they stop until a power cycle. Upstream: 0.
#ifndef BACKSEAT_AUTO_RESTART
#define BACKSEAT_AUTO_RESTART BACKSEAT
#endif
#ifndef BACKSEAT_HEAP_FLOOR_KB
#define BACKSEAT_HEAP_FLOOR_KB 12        // free internal RAM
#endif
#ifndef BACKSEAT_DMA_FLOOR_KB
#define BACKSEAT_DMA_FLOOR_KB 6          // largest free DMA-capable block
#endif
#ifndef BACKSEAT_HEAP_FLOOR_S
#define BACKSEAT_HEAP_FLOOR_S 120
#endif
#ifndef BACKSEAT_AP_DOWN_S
#define BACKSEAT_AP_DOWN_S 120
#endif
#ifndef BACKSEAT_PROBE_S
#define BACKSEAT_PROBE_S 30              // 0 = no self-request
#endif
#ifndef BACKSEAT_PROBE_FAILS
#define BACKSEAT_PROBE_FAILS 6
#endif
// How long a restart waits for the card to stop being written (index, covers, an upload).
#ifndef BACKSEAT_CARD_WAIT_S
#define BACKSEAT_CARD_WAIT_S 300
#endif
#ifndef BACKSEAT_RESTART_LIMIT
#define BACKSEAT_RESTART_LIMIT 4
#endif

// GET /health (open, nothing sensitive), /health?full=1 (admin), /health.html (a page that
// shows both). Upstream: 0 (has /api/health and the admin's /api/support).
#ifndef BACKSEAT_HEALTH
#define BACKSEAT_HEALTH BACKSEAT
#endif

// Logs over WiFi: Serial, ESP_LOG and the core's log_x output into a PSRAM ring
// (BACKSEAT_LOG_KB), served at /logs (admin). The last BACKSEAT_LOG_PREV_KB are mirrored
// into RTC memory, which a restart or crash keeps, and served at /logs?prev=1.
// BACKSEAT_LOG_SERIAL 0 leaves Serial alone (then only ESP_LOG and log_x are captured).
// Upstream: 0 (the admin's 50-line /console-logs only).
#ifndef BACKSEAT_LOGS
#define BACKSEAT_LOGS BACKSEAT
#endif
#ifndef BACKSEAT_LOG_KB
#define BACKSEAT_LOG_KB 64
#endif
#ifndef BACKSEAT_LOG_PREV_KB
#define BACKSEAT_LOG_PREV_KB 8           // RTC (LP) memory, 32 KB in all on the P4
#endif
#ifndef BACKSEAT_LOG_SERIAL
#define BACKSEAT_LOG_SERIAL 1
#endif

// ---- Section 5: bench build ---------------------------------------------------------

#endif  // BACKSEAT_CONFIG_H
