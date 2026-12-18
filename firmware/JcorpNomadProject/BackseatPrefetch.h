// BackseatPrefetch.h - read films ahead on a task of their own.
//
// Every media fill runs on the one network task (async_tcp). Upstream reads the card from
// inside the fill, so while one film waits for the card the other five wait with it, and
// each read is a small one (8-16 KB a command).
//
// Here a film that has been playing for a moment gets a ring in PSRAM, and one low-priority
// task keeps every ring topped up ahead of its viewer with large reads (64 KB at a time; one card command where the clusters are that big)
// that go from the card straight into the ring: the P4's SD controller can DMA into PSRAM
// (SOC_SDMMC_PSRAM_DMA_CAPABLE), so there is no bounce buffer and no internal RAM in it.
// A fill is then a memcpy. When the ring doesn't have the bytes (a film just started, a
// slow card, the reader fell behind) the fill reads the card itself exactly as before, so
// this can only ever add a faster path, never take one away.
//
// A browser plays a film as a string of replies of at most 8 MB each. The ring and its open
// file outlive the reply: when a reply ends they wait a few seconds, and the next reply for
// the same file takes them over, already positioned and (when it carries straight on) still
// full. Opening the file afresh for every reply would cost a path lookup each time and, on
// FAT32, a walk of the cluster chain from the start of the file.
//
// Build switch NOMAD_PREFETCH (backseat_config.h), runtime switch g_nomadPrefetch
// (/bench/stream?prefetch=0|1 on a bench build). The ring logic is in
// BackseatPrefetchCore.h and has a desktop test, firmware/tests/prefetch_test.cpp.
//
// Included by the sketch after sdMutex, NomadFile64 and nomadCreateTask exist.

#ifndef BACKSEAT_PREFETCH_H
#define BACKSEAT_PREFETCH_H

#include "backseat_config.h"
#include "soc/soc_caps.h"

// Without PSRAM DMA (the S3) every read into the ring would go through ESP-IDF's
// one-sector bounce path, slower than what it replaces. So only where the chip can do it.
#if NOMAD_PREFETCH && !(defined(SOC_SDMMC_PSRAM_DMA_CAPABLE) && SOC_SDMMC_PSRAM_DMA_CAPABLE)
#undef NOMAD_PREFETCH
#define NOMAD_PREFETCH 0
#endif

struct NomadPrefetchStats {
  uint32_t started, adopted, noRoom, failed;   // rings begun / taken over by the next reply / refused / given up on
  uint32_t hits, misses, waits;          // fills served from a ring / by the card / after waiting for the reader
  uint32_t reads, busy;                  // card reads by the reader / skipped because the card lock was held
  uint64_t hitBytes, readBytes, readUs;
};
static NomadPrefetchStats g_pfStats = {};
static volatile bool g_nomadPrefetch = NOMAD_PREFETCH;

#if NOMAD_PREFETCH

#include <atomic>
#include <memory>
#include <new>
#include <esp_heap_caps.h>
#include <esp_timer.h>
#include "BackseatPrefetchCore.h"

static_assert(NOMAD_PF_CHUNK_KB >= 4 && (NOMAD_PF_CHUNK_KB & (NOMAD_PF_CHUNK_KB - 1)) == 0,
              "NOMAD_PF_CHUNK_KB must be a power of two, 4 or more");
static_assert(NOMAD_PF_RING_KB % NOMAD_PF_CHUNK_KB == 0 && NOMAD_PF_RING_KB >= 2 * NOMAD_PF_CHUNK_KB,
              "NOMAD_PF_RING_KB must be a multiple of NOMAD_PF_CHUNK_KB and at least twice it");

static portMUX_TYPE g_bsPfMux = portMUX_INITIALIZER_UNLOCKED;
struct BsPfLock {
  static inline void enter() { portENTER_CRITICAL(&g_bsPfMux); }
  static inline void exit() { portEXIT_CRITICAL(&g_bsPfMux); }
};

// One film's read-ahead. Shared by the reply that plays it and the reader task's table;
// whichever lets go last frees it. Only the reader task touches `file`, `opened`, `errors`.
struct BsPfState {
  BsPfRing<BsPfLock> ring;
  NomadFile64 file;
  String path;
  bool opened = false;
  uint8_t errors = 0;
  std::atomic<uint32_t> orphanAt{0}; // millis() | 1 when its reply went; 0 while a reply owns it
  std::atomic<bool> failed{false};   // the reader gave up: the fill uses the card itself
  ~BsPfState() { if (ring.buffer()) heap_caps_free(ring.buffer()); }
};

// The reply's end of it, kept alive by the fill callback and gone with the reply.
struct NomadPrefetchClient {
  std::shared_ptr<BsPfState> st;
  uint64_t served = 0;     // bytes this reply has sent so far
  bool tried = false;      // one attempt to start a ring per reply
  bool looked = false;     // one look for a ring left by the previous reply
  ~NomadPrefetchClient() { if (st) st->orphanAt.store(millis() | 1); }
};

// One per media slot: a ring waiting for its next reply holds its place, so six films
// never need more than six.
static const int BS_PF_SLOTS = NOMAD_MEDIA_SLOTS;
static const uint32_t BS_PF_KEEP_MS = 4000;      // how long a ring waits for the next reply
static std::shared_ptr<BsPfState> g_bsPfSlots[BS_PF_SLOTS];
static SemaphoreHandle_t g_bsPfReg = nullptr;    // guards g_bsPfSlots, never held over a card read
static TaskHandle_t g_bsPfTaskHandle = nullptr;

// One read for one film. True if the card was read.
static bool bsPfStep(BsPfState &s) {
  uint64_t off = 0;
  uint8_t *dst = nullptr;
  const size_t n = s.ring.plan(&off, &dst);
  if (!n) return false;
  if (sdMutex && xSemaphoreTake(sdMutex, pdMS_TO_TICKS(2000)) != pdTRUE) {
    s.ring.cancel();        // the index or an upload has the card: not this film's fault
    g_pfStats.busy++;
    return false;
  }
  s.ring.reading();
  const int64_t t0 = esp_timer_get_time();
  if (!s.opened) s.opened = s.file.open(s.path.c_str());
  const size_t got = s.opened ? s.file.readAt(off, dst, n) : 0;
  if (sdMutex) xSemaphoreGive(sdMutex);
  if (!got) {
    // plan() never asks past the end of the range, so nothing back is an error: the card
    // went away, or the file did. Twice and this film goes back to direct reads for good.
    s.ring.cancel();
    if (++s.errors >= 2) { s.failed.store(true); g_pfStats.failed++; }
    return false;
  }
  s.errors = 0;
  s.ring.produced(n, got);
  g_pfStats.reads++;
  g_pfStats.readBytes += got;
  g_pfStats.readUs += (uint64_t)(esp_timer_get_time() - t0);
  return true;
}

static void bsPfTask(void *) {
  for (;;) {
    bool worked = false;
    for (int i = 0; i < BS_PF_SLOTS; i++) {
      std::shared_ptr<BsPfState> s;
      xSemaphoreTake(g_bsPfReg, portMAX_DELAY);
      s = g_bsPfSlots[i];
      xSemaphoreGive(g_bsPfReg);
      if (!s) continue;
      const uint32_t orphan = s->orphanAt.load();
      if (s->failed.load() || (orphan && (uint32_t)(millis() - orphan) > BS_PF_KEEP_MS)) {
        // Out of the table first, and only if no reply took it over meanwhile (adoption
        // clears orphanAt under this same lock). After that nobody else can reach the file.
        bool mine = false;
        xSemaphoreTake(g_bsPfReg, portMAX_DELAY);
        if (g_bsPfSlots[i] == s && (s->failed.load() || s->orphanAt.load())) { g_bsPfSlots[i].reset(); mine = true; }
        xSemaphoreGive(g_bsPfReg);
        if (!mine) continue;
        // close the file here, under the card lock, so the last reference (which may be
        // dropped on the network task) has nothing left to do but free memory
        if (s->opened) {
          const bool locked = !sdMutex || xSemaphoreTake(sdMutex, pdMS_TO_TICKS(2000)) == pdTRUE;
          s->file.close();
          s->opened = false;
          if (locked && sdMutex) xSemaphoreGive(sdMutex);
        }
        continue;
      }
      if (orphan) continue;              // waiting for its next reply: nothing to read for
      if (!g_nomadPrefetch) continue;
      if (bsPfStep(*s)) worked = true;   // one read each per pass: the films take turns
    }
    if (!worked) ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(25));
  }
}

static inline void bsPfKick() {
  if (g_bsPfTaskHandle) xTaskNotifyGive(g_bsPfTaskHandle);
}

// Give this reply a ring. Called on the network task once the reply has shown it is a
// film being watched and not a player's probe.
static void bsPfStart(NomadPrefetchClient &c, const String &path, uint64_t pos, uint64_t lastByte) {
  c.tried = true;
  if (!g_bsPfReg) g_bsPfReg = xSemaphoreCreateMutex();
  if (!g_bsPfReg) { g_pfStats.noRoom++; return; }
  if (!g_bsPfTaskHandle &&
      nomadCreateTask(bsPfTask, "BsPrefetch", 6144, NULL, 5, &g_bsPfTaskHandle, tskNO_AFFINITY) != pdPASS) {
    g_bsPfTaskHandle = nullptr;
    g_pfStats.noRoom++;
    return;
  }
  const size_t ringBytes = (size_t)NOMAD_PF_RING_KB * 1024, chunk = (size_t)NOMAD_PF_CHUNK_KB * 1024;
  BsPfState *raw = new (std::nothrow) BsPfState();
  if (!raw) { g_pfStats.noRoom++; return; }
  std::shared_ptr<BsPfState> st(raw);
  // 64-byte aligned PSRAM: what the SD controller needs to DMA straight into it
  uint8_t *buf = (uint8_t *)heap_caps_aligned_alloc(64, ringBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!buf) { g_pfStats.noRoom++; return; }
  st->ring.init(buf, ringBytes, chunk, chunk, pos, lastByte + 1);
  st->path = path;
  bool placed = false;
  if (xSemaphoreTake(g_bsPfReg, pdMS_TO_TICKS(5)) == pdTRUE) {
    for (int i = 0; i < BS_PF_SLOTS && !placed; i++) {
      if (!g_bsPfSlots[i]) { g_bsPfSlots[i] = st; placed = true; }
    }
    xSemaphoreGive(g_bsPfReg);
  }
  if (!placed) { g_pfStats.noRoom++; return; }   // st and its ring are freed here
  c.st = st;
  g_pfStats.started++;
  bsPfKick();
}

// A reply's first fill: is the ring of the reply before it (same file) still waiting?
static void bsPfAdopt(NomadPrefetchClient &c, const String &path, uint64_t pos, uint64_t lastByte) {
  c.looked = true;
  if (!g_bsPfReg || xSemaphoreTake(g_bsPfReg, pdMS_TO_TICKS(2)) != pdTRUE) return;
  for (int i = 0; i < BS_PF_SLOTS && !c.st; i++) {
    const std::shared_ptr<BsPfState> &s = g_bsPfSlots[i];
    if (s && s->orphanAt.load() && !s->failed.load() && s->path == path) {
      s->orphanAt.store(0);
      c.st = s;
    }
  }
  xSemaphoreGive(g_bsPfReg);
  if (!c.st) return;
  c.tried = true;
  c.st->ring.rebind(pos, lastByte + 1);   // carries on if pos is where the ring is, else starts again there
  g_pfStats.adopted++;
  bsPfKick();
}

// The fill: up to want bytes at pos out of this reply's ring. 0 = read the card instead.
static size_t nomadPrefetchTake(NomadPrefetchClient &c, const String &path, uint64_t pos, uint64_t lastByte,
                                uint8_t *out, size_t want) {
  if (!c.st && !c.looked) bsPfAdopt(c, path, pos, lastByte);
  if (!c.st || c.st->failed.load()) return 0;
  BsPfState &s = *c.st;
  size_t n = s.ring.take(pos, out, want);
  if (!n && s.ring.producerBusy()) {
    // The reader is in the middle of a read, almost certainly of these bytes. Reading the
    // card from here would only queue behind it for the same sectors, so wait for it.
    g_pfStats.waits++;
    for (int i = 0; i < 40 && !n; i++) {
      vTaskDelay(1);
      n = s.ring.take(pos, out, want);
      if (!n && !s.ring.producerBusy()) { n = s.ring.take(pos, out, want); break; }
    }
  }
  if (n) {
    g_pfStats.hits++;
    g_pfStats.hitBytes += n;
    c.served += n;
  }
  if (s.ring.buffered() < s.ring.target()) bsPfKick();
  return n;
}

// The fill read the card itself and is now at pos. Starts the ring when the reply has
// earned one.
static void nomadPrefetchAdvance(NomadPrefetchClient &c, const String &path, uint64_t pos, size_t got,
                                 uint64_t lastByte) {
  c.served += got;
  if (c.st) {
    if (!c.st->failed.load()) { g_pfStats.misses++; c.st->ring.advance(pos, got); bsPfKick(); }
    return;
  }
  const uint64_t startAfter = (uint64_t)NOMAD_PF_START_KB * 1024;
  if (!c.tried && c.served >= startAfter && pos <= lastByte && lastByte - pos >= startAfter)
    bsPfStart(c, path, pos, lastByte);
}

#else   // !NOMAD_PREFETCH

struct NomadPrefetchClient {};
static inline size_t nomadPrefetchTake(NomadPrefetchClient &, const String &, uint64_t, uint64_t, uint8_t *, size_t) { return 0; }
static inline void nomadPrefetchAdvance(NomadPrefetchClient &, const String &, uint64_t, size_t, uint64_t) {}

#endif  // NOMAD_PREFETCH

static String nomadPrefetchJson() {
  const NomadPrefetchStats &p = g_pfStats;
  String j = "{\"built\":" + String((int)NOMAD_PREFETCH);
  j += ",\"on\":" + String(g_nomadPrefetch ? "true" : "false");
#if NOMAD_PREFETCH
  j += ",\"ringKb\":" + String((int)NOMAD_PF_RING_KB) + ",\"chunkKb\":" + String((int)NOMAD_PF_CHUNK_KB);
  j += ",\"startKb\":" + String((int)NOMAD_PF_START_KB);
#endif
  j += ",\"started\":" + String(p.started) + ",\"adopted\":" + String(p.adopted) + ",\"noRoom\":" + String(p.noRoom) + ",\"failed\":" + String(p.failed);
  j += ",\"hits\":" + String(p.hits) + ",\"misses\":" + String(p.misses) + ",\"waits\":" + String(p.waits);
  j += ",\"reads\":" + String(p.reads) + ",\"busy\":" + String(p.busy);
  j += ",\"hitBytes\":" + String((unsigned long long)p.hitBytes);
  j += ",\"readBytes\":" + String((unsigned long long)p.readBytes);
  j += ",\"readUs\":" + String((unsigned long long)p.readUs) + "}";
  return j;
}

#endif  // BACKSEAT_PREFETCH_H
