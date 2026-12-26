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
//
// 1 = compiled in (upstream), 0 = compiled out. Off means the feature registers no HTTP
// routes, starts no task and allocates nothing, its pages and folders answer 404, and
// the menu leaves its tile out (Section 2). Override any one with -DNOMAD_FEAT_X=0/1.
// With BACKSEAT=0 every one of these is 1, which is upstream Nomad.
//
// Kept on in Backseat: Movies and Shows (no switch, they are the point), Music, the
// admin panel and sign-in, health / support / storage health, firmware from a file,
// DNS / captive portal, the cover thumbnailer, DLNA, Ethernet and the USB drive.

// Media
#ifndef NOMAD_FEAT_MUSIC
#define NOMAD_FEAT_MUSIC      1           // Music page, songs, playlists, queue
#endif
#ifndef NOMAD_FEAT_BOOKS
#define NOMAD_FEAT_BOOKS      (!BACKSEAT) // Books, comics, PDF and EPUB readers, OPDS feed
#endif
// DLNA/UPnP MediaServer (SSDP on the hotspot). Kept on: it is media, the admin panel can
// already turn it off at run time without a reflash, and VLC/Kodi/TVs browsing over DLNA
// play the codecs a phone's browser can't (HEVC, AC-3/DTS in MKV).
#ifndef NOMAD_FEAT_DLNA
#define NOMAD_FEAT_DLNA       1
#endif
// Hardware JPEG + PPA cover thumbnails (P4 only). Runs only when the admin starts it.
#ifndef NOMAD_FEAT_THUMBS
#define NOMAD_FEAT_THUMBS     1
#endif

// Non-media extras
#ifndef NOMAD_FEAT_GALLERY
#define NOMAD_FEAT_GALLERY    (!BACKSEAT) // photo gallery page and its guest uploads
#endif
#ifndef NOMAD_FEAT_FILES
#define NOMAD_FEAT_FILES      (!BACKSEAT) // guest Files page and its uploads (admin file browser stays)
#endif
#ifndef NOMAD_FEAT_GAMES
#define NOMAD_FEAT_GAMES      (!BACKSEAT) // games, EmulatorJS, Play Together rooms (/api/mp)
#endif
#ifndef NOMAD_FEAT_CHAT
#define NOMAD_FEAT_CHAT       (!BACKSEAT) // chat page and its PSRAM message store
#endif
#ifndef NOMAD_FEAT_PARTY
#define NOMAD_FEAT_PARTY      (!BACKSEAT) // Watch Together (/api/party)
#endif
#ifndef NOMAD_FEAT_ARCHIVE
#define NOMAD_FEAT_ARCHIVE    (!BACKSEAT) // ZIM archives: /Archive, /zimview, its two tasks
#endif
#ifndef NOMAD_FEAT_MAPS
#define NOMAD_FEAT_MAPS       (!BACKSEAT) // offline maps
#endif
#ifndef NOMAD_FEAT_TRANSLATE
#define NOMAD_FEAT_TRANSLATE  (!BACKSEAT) // offline translate page
#endif
#ifndef NOMAD_FEAT_COOKBOOK
#define NOMAD_FEAT_COOKBOOK   (!BACKSEAT) // cookbook page
#endif
#ifndef NOMAD_FEAT_WORKSHOP
#define NOMAD_FEAT_WORKSHOP   (!BACKSEAT) // workshop (manuals) page
#endif
// Fetching updates from the internet: the interface updater (/api/update/*) and the
// firmware pull (/api/firmware/pull, TLS on the device). Firmware from a file stays.
#ifndef NOMAD_FEAT_NET_UPDATE
#define NOMAD_FEAT_NET_UPDATE (!BACKSEAT)
#endif
// USB card-reader (MSC device) boot mode. The P4 boards have no device port anyway
// (NOMAD_HAS_USB_MSC_DEV 0), so this only changes the S3 build.
#ifndef NOMAD_FEAT_USB_MSC_DEV
#define NOMAD_FEAT_USB_MSC_DEV (!BACKSEAT)
#endif
// Wired Ethernet on the P4-NANO. Kept on: idle with no cable, and the fast way to load a
// card's worth of films at home.
#ifndef NOMAD_FEAT_ETHERNET
#define NOMAD_FEAT_ETHERNET   1
#endif
// Headless: on a board with no screen (NOMAD_HAS_DISPLAY 0, the P4s) don't run LVGL at
// all. Upstream runs it into a sink: a 48 KB LVGL heap and draw buffers in internal RAM,
// a 5 ms tick timer and a 100 Hz pump task. A board with a screen is unaffected.
#ifndef NOMAD_FEAT_HEADLESS
#define NOMAD_FEAT_HEADLESS   BACKSEAT
#endif
// Derived, evaluated where used (NOMAD_HAS_DISPLAY comes from nomad_board.h, later).
#define NOMAD_USE_LVGL (NOMAD_HAS_DISPLAY || !NOMAD_FEAT_HEADLESS)

// ---- Section 2: media-only interface defaults --------------------------------------
//
// GET /api/ui-config also carries "featuresOff": the menu page keys compiled out above.
// nomad-utils.js folds them into hiddenPages, so the menu, search and the chat button
// leave them out, and the admin panel stops offering them. Never saved to the card.
// 0 = the answer is byte-for-byte upstream's.
#ifndef NOMAD_UI_FEATURES_OFF
#define NOMAD_UI_FEATURES_OFF BACKSEAT
#endif

// ---- Section 3: Wi-Fi and SD tuning ------------------------------------------------
//
// STARTING values for the ESP32-P4-NANO, not measured ones. Each is a -D override, each
// with BACKSEAT=0 is exactly what upstream's esp32-p4 branch ships, and the values in use
// are reported by GET /api/performance ("tuning") so a measurement can be tied to them.
// firmware/BENCH.md is the test that should replace these guesses with numbers.
//
// Facts these lean on, from the 3.3.13 core's esp32p4 sdkconfig (tools/esp32-arduino-libs/
// esp32p4/sdkconfig) and lwipopts.h:
//   CONFIG_LWIP_TCP_SND_BUF_DEFAULT=65534, CONFIG_LWIP_TCP_MSS=1436, no window scaling
//     (tcpwnd_size_t is 16 bits, so a send buffer can't exceed 65,535), TCP_SND_QUEUELEN
//     derived from the 64 KB buffer = 183 segments (the S3's 16-segment ~23 KB ceiling
//     doesn't exist here: the P4 caps at 65,534 per connection).
//   CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP is not set: every queued TCP byte is internal RAM,
//     and ESP-Hosted copies each frame into a DMA buffer for the SDIO link. Running out of
//     that panics transport_drv_ap_tx (see STREAM_DMA_FLOOR in the .ino).
//   CONFIG_LWIP_DHCPS_MAX_STATION_NUM=8 (the DHCP server runs on the P4, not the C6),
//   CONFIG_LWIP_MAX_ACTIVE_TCP=16, CONFIG_LWIP_MAX_SOCKETS=16.

// Per-film cap on the TCP send buffer (bytes). Upstream P4: 0 = the core's 5,744 B, which
// at a phone's ~100 ms dozing round trip holds a film to ~57 KB/s. 22,976 is upstream Mk5's
// measured S3 value (16 whole 1,436 B segments). Must stay <= 65,534 (checked at compile).
#ifndef NOMAD_MEDIA_SNDBUF
#define NOMAD_MEDIA_SNDBUF (BACKSEAT ? 22976 : 0)
#endif

// Shared send budget split evenly across the films in flight (bytes, internal RAM). This is
// the guard that keeps N players from emptying DMA-capable memory; only its size is a switch.
// Upstream: 40 KB, sized for the S3 (6 films get 6.8 KB each, barely above the core's 5,744).
// Backseat: 68,928, enough for five films with one of them on a double share. With NOMAD_SNDBUF_DMA_GUARD the
// pool is a real budget: a running total of what open films hold, never exceeded, so the
// worst case is the pool plus the core's 5,744 B for each film beyond it.
// Raise it only with /bench/stream?pool=N and a watch on dmaFree.
#ifndef NOMAD_MEDIA_SNDBUF_POOL
#define NOMAD_MEDIA_SNDBUF_POOL (BACKSEAT ? 68928 : 40960)
#endif

// How many films the pool is planned for, with the guard on. Each film still to come keeps a
// base share, and the spare goes to the one starting now (bsSendShare in BackseatPlan.h):
// with 5, a lone film gets 22,976 B and all five together 22,976 + 4 x 11,488 = the pool.
// Five because the sixth person in the car is driving.
#ifndef NOMAD_SNDBUF_PLAN_FILMS
#define NOMAD_SNDBUF_PLAN_FILMS 5
#endif

// 1 = round each share down to whole segments, and skip the raise (the film gets the core's
// 5,744 B) when DMA-capable free memory is under STREAM_DMA_FLOOR + the share. An extra
// guard on top of the admission floors, so a larger pool can't push the ESP-Hosted link
// into its panic. Upstream: 0 (no such check).
#ifndef NOMAD_SNDBUF_DMA_GUARD
#define NOMAD_SNDBUF_DMA_GUARD (BACKSEAT ? 1 : 0)
#endif

// Aligned card reads (NomadReadAhead.h): whole-sector reads into one internal DMA buffer,
// copied into a per-response PSRAM cache, instead of SdFat reading straight into the
// (PSRAM, unaligned) fill buffer and sdmmc bouncing one sector per command. Upstream P4:
// off (turned on only by /bench/stream). Mk5 (S3) turned it on by default after measuring
// 12.3 s -> 1.4 s of card time per 30 s with eight downloads. Backseat: on. The DMA buffer
// is taken at the first film, not at boot; if it can't be had the plain path is used.
#ifndef NOMAD_ALIGNED_READS
#define NOMAD_ALIGNED_READS (BACKSEAT ? 1 : 0)
#endif

// Bytes per aligned card read: the shared internal DMA buffer and each response's PSRAM
// cache. Multiple of 512. Upstream P4: 16,384. Mk5: 8,192 (no slower than 16 KB on the S3
// and 8 KB less internal RAM). Worth trying 16384/32768 on the P4 with /bench/sd, since
// six streams need ~6x the card reads of one; /bench/stream?chunk=N can only go lower.
#ifndef NOMAD_RA_BYTES
#define NOMAD_RA_BYTES (BACKSEAT ? 8192 : 16384)
#endif

// Live media responses admitted at once (see MEDIA_SLOTS in the .ino); a 7th+ request gets
// 503 + Retry-After: 1. 8 = six films plus two for seeks and players that briefly open a
// second range request (e.g. for the moov atom). Upstream: 8.
#ifndef NOMAD_MEDIA_SLOTS
#define NOMAD_MEDIA_SLOTS 8
#endif

// Hotspot max_connection. Upstream P4: 10 (the driver's ceiling). Backseat: 8, because the
// DHCP server on the P4 tracks 8 stations (CONFIG_LWIP_DHCPS_MAX_STATION_NUM) and a 9th
// pushes out an existing lease (Mk5 moved to 8 for the same reason). Six passengers + two.
#ifndef NOMAD_MAX_CLIENTS
#define NOMAD_MAX_CLIENTS (BACKSEAT ? 8 : 10)
#endif

// Hotspot channel, 1-13, or 0 to scan at start-up and take the quietest of 1, 6 and 11
// (adds about 2 s to the boot). Upstream: 1. In a house with loud routers on 1, moving to
// 11 took the total from about 7 to 10 Mbit/s.
#ifndef NOMAD_AP_CHANNEL
#define NOMAD_AP_CHANNEL (BACKSEAT ? 0 : 1)
#endif

// 1 = hotspot on 20 MHz. Upstream: 0 (40 MHz, the softAP default) although its own comment
// says 20 MHz was faster in testing and most phones won't use 40 MHz on 2.4 GHz.
// Backseat: 1. Goes through ESP-Hosted (rpc_wifi_set_bandwidth).
#ifndef NOMAD_AP_HT20
#define NOMAD_AP_HT20 (BACKSEAT ? 1 : 0)
#endif

// The rest are applied right after the hotspot starts, before anyone joins. Each goes over
// ESP-Hosted RPC to the C6 (esp_wifi_set_ps / set_config / set_max_tx_power are in the
// core's rpc_wrap.h). The result is logged; an error leaves the C6 default in place.

// 1 = esp_wifi_set_ps(WIFI_PS_NONE) on the C6. Modem sleep is a station feature and the AP
// shouldn't doze, but the C6 firmware's default isn't visible from here, so say it.
// Upstream: 0 (not called in hotspot mode).
#ifndef NOMAD_AP_PS_NONE
#define NOMAD_AP_PS_NONE (BACKSEAT ? 1 : 0)
#endif

// Beacon interval in TU (1 TU = 1.024 ms), 0 = leave the core's 100. esp_wifi_types_generic.h
// allows 100-60000 in multiples of 100, so 100 is already the shortest: a dozing phone
// can't be woken more often this way. Exposed for completeness. Upstream: 0.
#ifndef NOMAD_AP_BEACON_TU
#define NOMAD_AP_BEACON_TU 0
#endif

// DTIM period in beacons (1-10), 0 = leave the default of 1, already the minimum. Only
// broadcast/multicast to dozing clients (SSDP/mDNS) waits for it. Upstream: 0.
#ifndef NOMAD_AP_DTIM
#define NOMAD_AP_DTIM 0
#endif

// Max TX power in quarter-dBm (esp_wifi_set_max_tx_power, 8..84 = 2..20 dBm, stepped), 0 = leave the
// default (the max). A car cabin is ~2 m; lower power may help the C6 stay cool. Upstream: 0.
#ifndef NOMAD_AP_TX_QDBM
#define NOMAD_AP_TX_QDBM 0
#endif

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
//
// -DNOMAD_BENCH=1 adds the /bench/* measurement endpoints (NomadBench.h, test plan in
// firmware/BENCH.md). Never in a shipped build: they're unauthenticated and change the
// radio. Defaults to 0 here so every file agrees (the .ino keeps its own fallback).
#ifndef NOMAD_BENCH
#define NOMAD_BENCH 0
#endif

// ---- Section 6: runtime memory and CPU ------------------------------------------------
//
// Internal RAM and async_tcp time the default build gave away at run time. Each is a -D
// override and each at its upstream value (what BACKSEAT=0 gives) is upstream's code path.

// 1 = one directory walk where upstream does two or three. SdFat's exists() IS an open
// (ExFatVolume::exists: "tmp.open(this, path, O_RDONLY)"), and upstream asks exists() to
// pick the volume and then opens the same path again. With 1, NomadSDFS::fileStat64 and
// NomadFile64::open open the path once per volume, in the same volume order, and /media
// asks fileStat64 before exists() instead of after. Card lookups per /media range request
// (each one re-reads the folders on the way to the file through SdFat's one-sector cache,
// with sdMutex held, on async_tcp, so every other viewer waits):
//   film already open: 3 -> 1      first request / second handle: 5 -> 2
//   a cover or page off the card (sendSdFile + NomadPageBody): 4 -> 2
// Upstream: 0.
#ifndef NOMAD_SD_SINGLE_LOOKUP
#define NOMAD_SD_SINGLE_LOOKUP (BACKSEAT ? 1 : 0)
#endif

// 1 = the exFAT used-space count waits while a film is being served. SdFat's
// ExFatPartition::freeClusterCount() reads the whole allocation bitmap a 512-byte sector
// at a time (one bit per cluster: ceil(clusters / 4096) card reads, 477 for a 256 GB card
// at exFAT's usual 128 KB clusters, 3,815 if it was formatted with 16 KB ones) and NomadSD
// holds the volume lock for all of it. StorageMonitor redoes it every 5 minutes, films or
// no films, and every film's next card read waits on that lock inside async_tcp. With 1
// the last figure is reused while mediaStreamingActive is set (it clears 15 s after the
// last film byte), so the storage bar can lag an upload made during a film. FAT32 keeps a
// running count and is not affected. Upstream: 0.
#ifndef NOMAD_USED_SCAN_WAITS_FOR_FILMS
#define NOMAD_USED_SCAN_WAITS_FOR_FILMS (BACKSEAT ? 1 : 0)
#endif

// 1 = UiTask's 8,192-byte stack comes out of PSRAM instead of internal RAM. Only when
// there is no screen to drive (NOMAD_USE_LVGL 0): then the task's whole job is the hotspot
// up/down log line, the chip temperature every 12 s and the client count, none of which
// touch SPI, DMA or flash. With LVGL in the build it is ignored and the stack stays
// internal, as upstream has it. Upstream: 0.
#ifndef BACKSEAT_UITASK_PSRAM
#define BACKSEAT_UITASK_PSRAM (BACKSEAT ? 1 : 0)
#endif

// Serial that can't stall a task. The console is UART0 at 115,200 baud = 11,520 bytes/s
// (86.8 us a byte) with a 128-byte hardware FIFO and, as the core ships it, no software
// buffer: uart_write_bytes() then holds the caller until everything is in the FIFO, so a
// 100-byte line behind a full FIFO parks its task for 8.7 ms, and HardwareSerial's lock
// makes every other task that prints queue behind it. On async_tcp that is all six films.
// BACKSEAT_SERIAL_TXBUF > 0 gives the UART driver a TX ring of that many bytes (internal
// RAM, the one thing in this section that costs some) so a write is a memcpy.
// BACKSEAT_SERIAL_NONBLOCK 1 = once setup() has finished, a write the ring has no room for
// is left off the UART instead of waiting (counted: "serialDropped" in /health?full=1).
// Nothing is lost from /logs, which is fed before the UART. During setup() writes still
// wait, so a boot log on a serial cable is complete. Both need the Serial tee
// (BACKSEAT_LOGS and BACKSEAT_LOG_SERIAL) and a UART console (not USB CDC on boot).
// Upstream: 0 and 0.
#ifndef BACKSEAT_SERIAL_TXBUF
#define BACKSEAT_SERIAL_TXBUF (BACKSEAT ? 1024 : 0)
#endif
#ifndef BACKSEAT_SERIAL_NONBLOCK
#define BACKSEAT_SERIAL_NONBLOCK (BACKSEAT ? 1 : 0)
#endif

// ---- Section 7: interface delivery ---------------------------------------------------
//
// 1 = the interface in flash goes out smaller and is asked for less often:
//   - a flash file is sent as its pre-compressed "<name>.gz" sibling (Content-Encoding: gzip,
//     the original Content-Type) when the image has one and the request's Accept-Encoding
//     allows gzip, else as the plain file. firmware/build-p4.sh makes the siblings
//     (gzip -9 of html/css/js/json/svg/txt/ico) and keeps the plain files too: flash is the one
//     thing there is plenty of, a client that doesn't take gzip costs no RAM to inflate
//     for, and the code that reads interface files (the marker index.html, the updater's
//     hashes) reads what it always did.
//   - a flash file's ETag is the image's build id plus a stamp of what flash holds, so a
//     page's revalidation ("no-cache") is a 304 answered from RAM, without opening a file.
//   - a script or style the image's pages name by a content hash (build-p4.sh rewrites
//     "x.js?v=50" to "x.js?v=50-h1a2b3c4d" in the image's HTML) is "immutable" for a year:
//     no request at all on later pages. Any other ?v= keeps upstream's 10 minutes.
//   - the captive-portal pages (index.html, appleindex.html) go the same way.
// The image must be built to match (build-p4.sh reads -DNOMAD_UI_GZIP / -DBACKSEAT=0 from
// NOMAD_EXTRA_DEFS, or takes --ui-gzip / --no-ui-gzip). A mismatch is harmless: without
// siblings or hash tags in the image this firmware sends plain files with upstream's
// caching, and a 0 build never looks at a sibling.
// 0 = upstream: plain files, ETag from each file's size and time, 10 minutes for assets.
#ifndef NOMAD_UI_GZIP
#define NOMAD_UI_GZIP BACKSEAT
#endif

// ---- Section 8: background read-ahead -----------------------------------------------
//
// 1 = a film that has been playing for a moment is read ahead by a task of its own, into a
// ring in PSRAM, so the network task copies from memory instead of waiting on the card
// (BackseatPrefetch.h). Needs a chip whose SD controller can DMA into PSRAM (the P4); on
// any other it compiles out. Upstream: 0 (every fill reads the card itself).
// PSRAM used: NOMAD_PF_RING_KB per film being watched, at most NOMAD_MEDIA_SLOTS of them
// (8 x 512 KB = 4 MB of the NANO's 32 MB). Internal RAM: a few hundred bytes per film (the
// file handle and bookkeeping) and the task's control block; its stack is in PSRAM.
#ifndef NOMAD_PREFETCH
#define NOMAD_PREFETCH (BACKSEAT ? 1 : 0)
#endif
// The ring per film. 512 KB is about a second of a 4 Mbit/s film: enough to ride out a
// slow card moment without stalling the viewer.
#ifndef NOMAD_PF_RING_KB
#define NOMAD_PF_RING_KB 512
#endif
// Bytes per card read by the reader. A power of two; the ring must be a multiple of it.
// SdFat splits a read at each cluster boundary, so 64 KB is one card command only where
// clusters are 64 KB or more (a 256 GB exFAT card: 128 KB). Upstream reads 8-16 KB.
#ifndef NOMAD_PF_CHUNK_KB
#define NOMAD_PF_CHUNK_KB 64
#endif
// A reply gets a ring once it has sent this much and has at least this much left, so the
// short range requests players open to probe a file never trigger read-ahead.
#ifndef NOMAD_PF_START_KB
#define NOMAD_PF_START_KB 128
#endif

// ---- Section 9: the app --------------------------------------------------------------
//
// The Backseat app is one page, /app.html, in the interface image (docs/backseat-app.md).

// 1 = people, their places in films and My list are kept on the board: /api/people,
// /api/progress and /api/list, in a flash partition of their own (BackseatPeople.h). The
// partition comes with build-p4.sh --nano; without it the routes answer 503. Memory: about
// 14 KB of PSRAM a person plus the paths. No task, no internal RAM. Upstream: 0.
#ifndef BACKSEAT_PEOPLE
#define BACKSEAT_PEOPLE BACKSEAT
#endif

// 1 = "/", "/menu", the captive-portal probes and unknown addresses lead to /app.html when
// the interface in flash has it. Without it, and at 0, they answer as upstream does. The old
// pages stay under their own names (/menu.html, /admin.html).
#ifndef BACKSEAT_APP_START
#define BACKSEAT_APP_START BACKSEAT
#endif

#endif  // BACKSEAT_CONFIG_H
