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

// ---- Section 4: stability ----------------------------------------------------------

// ---- Section 5: bench build ---------------------------------------------------------

#endif  // BACKSEAT_CONFIG_H
