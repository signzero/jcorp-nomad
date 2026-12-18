// BackseatLog.h - Backseat: the boot record, and logs that can be read over WiFi.
//
// Included by the sketch right after its system headers, before anything prints, so that
// the Serial tee below covers the whole sketch. Nothing here depends on the sketch.
//
// Boot record (RTC memory, kept through restarts and crashes, lost on power-off): starts
// and crashes since power-on, and whether this start was a restart Backseat asked for and
// why. NomadSupport's safe-mode counter asks bsAutoRestarted(), so a board Backseat keeps
// restarting falls into safe mode just as one that keeps crashing does.
//
// Logs (BACKSEAT_LOGS): three sources go into one ring in PSRAM,
//   Serial      the sketch's Serial.print*, through a tee (BACKSEAT_LOG_SERIAL),
//               each line stamped with uptime
//   ESP_LOG     through esp_log_set_vprintf, chained to the previous writer
//   log_x       the core's log_e/w/i, which go out through ets_printf: a second ROM
//               putc channel (channel 2; channel 1 is the UART) catches them
// and serial output carries on exactly as before. Writers take a spinlock only for the
// copy. From an interrupt the lock is only tried and the text dropped if it's busy, and
// with the flash cache off (PSRAM unreachable) only the RTC mirror is written.
//
// The RTC mirror holds the last BACKSEAT_LOG_PREV_KB of the same text, written as it
// comes, so a crash or a watchdog reset leaves the lines that led up to it. At the next
// start it is copied to PSRAM and served as the previous start's log. No flash writes.
#ifndef BACKSEAT_LOG_H
#define BACKSEAT_LOG_H

#include "backseat_config.h"
#include <Arduino.h>
#include <esp_attr.h>
#include <esp_system.h>
#include <esp_heap_caps.h>
#include <esp_log.h>
#include <esp_rom_sys.h>
#include "esp_private/cache_utils.h"   // spi_flash_cache_enabled

#define BACKSEAT_STABILITY_ANY (BACKSEAT_WDT || BACKSEAT_SELFHEAL || BACKSEAT_AUTO_RESTART || BACKSEAT_HEALTH || BACKSEAT_LOGS)

// ---- boot record ---------------------------------------------------------------------

static bool bsResetIsCrash(esp_reset_reason_t rr) {
  return rr == ESP_RST_PANIC || rr == ESP_RST_INT_WDT || rr == ESP_RST_TASK_WDT || rr == ESP_RST_WDT;
}

#if BACKSEAT_STABILITY_ANY
static const uint32_t BS_RTC_MAGIC = 0xB5EA7001;
struct BsRtcRecord {
  uint32_t magic;
  uint32_t boots;          // starts since power-on, this one included
  uint32_t crashes;        // of those, how many came from a crash or a watchdog
  uint32_t autoRun;        // Backseat restarts in a row (cleared after a long quiet run)
  uint32_t autoTotal;      // Backseat restarts since power-on
  uint32_t autoPending;    // set just before Backseat restarts
  char reason[64];         // why it did
};
RTC_NOINIT_ATTR static BsRtcRecord g_bsRtc;
static bool g_bsAutoRestarted = false;
static char g_bsLastAutoReason[64] = "";
static uint32_t g_bsAutoRunAtBoot = 0;

static void bsBootRecord() {
  static bool done = false;
  if (done) return;
  done = true;
  const esp_reset_reason_t rr = esp_reset_reason();
  if (g_bsRtc.magic != BS_RTC_MAGIC || rr == ESP_RST_POWERON) {
    memset(&g_bsRtc, 0, sizeof(g_bsRtc));
    g_bsRtc.magic = BS_RTC_MAGIC;
  }
  g_bsRtc.reason[sizeof(g_bsRtc.reason) - 1] = 0;
  g_bsRtc.boots++;
  if (bsResetIsCrash(rr)) g_bsRtc.crashes++;
  if (g_bsRtc.autoPending && rr == ESP_RST_SW) {
    g_bsAutoRestarted = true;
    strlcpy(g_bsLastAutoReason, g_bsRtc.reason, sizeof(g_bsLastAutoReason));
  }
  g_bsRtc.autoPending = 0;
  g_bsAutoRunAtBoot = g_bsRtc.autoRun;
}
#else
static void bsBootRecord() {}
#endif

// NomadSupport.h: count this start as a crash for safe mode
static bool bsAutoRestarted() {
#if BACKSEAT_STABILITY_ANY
  bsBootRecord();
  return g_bsAutoRestarted;
#else
  return false;
#endif
}

// ---- logs -----------------------------------------------------------------------------

#if BACKSEAT_LOGS
static const uint32_t BS_LOG_SIZE = (uint32_t)BACKSEAT_LOG_KB * 1024;
static char *g_bsLog = nullptr;                  // PSRAM ring
static volatile uint32_t g_bsLogHead = 0;        // bytes ever put in the ring
static volatile uint32_t g_bsLogDropped = 0;     // bytes an interrupt or a cache-off moment couldn't put in
static portMUX_TYPE g_bsLogMux = portMUX_INITIALIZER_UNLOCKED;
static const BaseType_t BS_LOG_SPIN = 200000;    // CPU cycles a task spins for the lock, ~0.5 ms

#if BACKSEAT_LOG_PREV_KB > 0
static const uint32_t BS_PREV_SIZE = (uint32_t)BACKSEAT_LOG_PREV_KB * 1024;
static const uint32_t BS_PREV_MAGIC = 0xB5E10601;
struct BsRtcLog {
  uint32_t magic;
  uint32_t head;
  char data[BS_PREV_SIZE];
};
RTC_NOINIT_ATTR static BsRtcLog g_bsRtcLog;
static char *g_bsPrev = nullptr;     // the previous start's tail, PSRAM, fixed after boot
static uint32_t g_bsPrevLen = 0;
#endif

// a byte loop in IRAM: this runs with the cache off too, and memcpy may live in flash
static void IRAM_ATTR bsCopy(char *dst, const char *src, uint32_t n) {
  while (n--) *dst++ = *src++;
}
static void IRAM_ATTR bsRingPut(char *ring, uint32_t size, uint32_t head, const char *s, uint32_t n) {
  if (n > size) { s += n - size; head += n - size; n = size; }
  const uint32_t at = head % size;
  uint32_t first = size - at;
  if (first > n) first = n;
  bsCopy(ring + at, s, first);
  if (n > first) bsCopy(ring, s + first, n - first);
}

// Every source ends up here. Short: a spinlock and two copies.
static void IRAM_ATTR bsLogWrite(const char *s, uint32_t n) {
  if (!n) return;
  const bool isr = xPortInIsrContext();
  if (isr) {
    if (portTRY_ENTER_CRITICAL_ISR(&g_bsLogMux, 0) != pdPASS) { g_bsLogDropped += n; return; }
  } else if (portTRY_ENTER_CRITICAL(&g_bsLogMux, BS_LOG_SPIN) != pdPASS) {
    g_bsLogDropped += n;   // never wait long: whoever holds it is copying a line, or is gone
    return;
  }
  if (g_bsLog) {
    if (spi_flash_cache_enabled()) {
      bsRingPut(g_bsLog, BS_LOG_SIZE, g_bsLogHead, s, n);
      g_bsLogHead += n;
    } else {
      g_bsLogDropped += n;
    }
  }
#if BACKSEAT_LOG_PREV_KB > 0
  if (g_bsRtcLog.magic == BS_PREV_MAGIC) {
    bsRingPut(g_bsRtcLog.data, BS_PREV_SIZE, g_bsRtcLog.head, s, n);
    g_bsRtcLog.head += n;
  }
#endif
  if (isr) portEXIT_CRITICAL_ISR(&g_bsLogMux);
  else portEXIT_CRITICAL(&g_bsLogMux);
}

// Copy up to max bytes starting at absolute position pos. Returns how many, and moves pos
// forward past anything already overwritten. Used by /logs, a piece at a time.
static uint32_t bsLogRead(uint32_t &pos, uint32_t end, char *out, uint32_t max) {
  if (!g_bsLog) return 0;
  portENTER_CRITICAL(&g_bsLogMux);
  const uint32_t head = g_bsLogHead;
  const uint32_t oldest = head > BS_LOG_SIZE ? head - BS_LOG_SIZE : 0;
  // fell behind (overwritten), or a position from another start: from the oldest kept
  if ((int32_t)(pos - oldest) < 0 || (int32_t)(head - pos) < 0) pos = oldest;
  if (end > head) end = head;
  uint32_t n = (int32_t)(end - pos) > 0 ? end - pos : 0;
  if (n > max) n = max;
  const uint32_t at = pos % BS_LOG_SIZE;
  uint32_t first = BS_LOG_SIZE - at;
  if (first > n) first = n;
  memcpy(out, g_bsLog + at, first);
  if (n > first) memcpy(out + first, g_bsLog, n - first);
  portEXIT_CRITICAL(&g_bsLogMux);
  pos += n;
  return n;
}

// core log_x (ets_printf) and early IDF prints, a character at a time
static void IRAM_ATTR bsLogPutc(char c) { bsLogWrite(&c, 1); }

// ESP_LOG: format once into a small buffer, keep it, and hand the same text on
static vprintf_like_t g_bsOrigVprintf = nullptr;
static int bsCallV(vprintf_like_t f, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  const int r = f(fmt, ap);
  va_end(ap);
  return r;
}
static int bsLogVprintf(const char *fmt, va_list ap) {
  char buf[160];
  va_list cp;
  va_copy(cp, ap);
  const int n = vsnprintf(buf, sizeof(buf), fmt, cp);
  va_end(cp);
  if (n > 0) bsLogWrite(buf, n < (int)sizeof(buf) ? n : sizeof(buf) - 1);
  if (!g_bsOrigVprintf) return n;
  if (n >= 0 && n < (int)sizeof(buf)) return bsCallV(g_bsOrigVprintf, "%s", buf);
  return g_bsOrigVprintf(fmt, ap);   // longer than the buffer: the original formats it whole
}

// Serial lines get an uptime stamp, the other two sources carry their own
static bool g_bsTeeLineStart = true;
static void bsLogTee(const char *s, size_t n) {
  while (n) {
    if (g_bsTeeLineStart) {
      char ts[20];
      const uint32_t ms = millis();
      const int k = snprintf(ts, sizeof(ts), "[%6lu.%03lu] ", (unsigned long)(ms / 1000), (unsigned long)(ms % 1000));
      bsLogWrite(ts, k);
      g_bsTeeLineStart = false;
    }
    const char *nl = (const char *)memchr(s, '\n', n);
    const size_t seg = nl ? (size_t)(nl - s) + 1 : n;
    bsLogWrite(s, seg);
    if (nl) g_bsTeeLineStart = true;
    s += seg;
    n -= seg;
  }
}

// Serial.begin() resets the ROM's second putc channel, so the supervisor puts it back now and then
static void bsLogHookRom() { esp_rom_install_channel_putc(2, bsLogPutc); }

static void bsLogBegin() {
  static bool done = false;
  if (done) return;
  done = true;
#if BACKSEAT_LOG_PREV_KB > 0
  // the previous start's tail, oldest first, then start the mirror again for this one
  if (g_bsRtcLog.magic == BS_PREV_MAGIC) {
    const uint32_t len = g_bsRtcLog.head < BS_PREV_SIZE ? g_bsRtcLog.head : BS_PREV_SIZE;
    g_bsPrev = (char *)heap_caps_malloc(len ? len : 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (g_bsPrev && len) {
      const uint32_t start = g_bsRtcLog.head - len;
      for (uint32_t i = 0; i < len; i++) g_bsPrev[i] = g_bsRtcLog.data[(start + i) % BS_PREV_SIZE];
      g_bsPrevLen = len;
    }
  }
  g_bsRtcLog.head = 0;
  g_bsRtcLog.magic = BS_PREV_MAGIC;
#endif
  g_bsLog = (char *)heap_caps_malloc(BS_LOG_SIZE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  g_bsOrigVprintf = esp_log_set_vprintf(bsLogVprintf);
  bsLogHookRom();
  const esp_reset_reason_t rr = esp_reset_reason();
  char line[96];
  const int k = snprintf(line, sizeof(line), "\n==== Backseat start: reset reason %d, previous log %lu bytes ====\n",
                         (int)rr,
#if BACKSEAT_LOG_PREV_KB > 0
                         (unsigned long)g_bsPrevLen
#else
                         0UL
#endif
  );
  bsLogWrite(line, k);
}

// The sketch's Serial, with a copy of every byte into the ring. The sketch uses begin,
// print, printf and println; anything else Serial has needs adding here.
#if BACKSEAT_LOG_SERIAL
static inline auto &bsRealSerial() { return Serial; }

// Serial that doesn't hold its caller (BACKSEAT_SERIAL_TXBUF / BACKSEAT_SERIAL_NONBLOCK in
// backseat_config.h say why). Only where Serial is UART0; with USB CDC on boot it is left be.
#if !ARDUINO_USB_CDC_ON_BOOT && (BACKSEAT_SERIAL_TXBUF > 0)
#define BS_SERIAL_RING 1
#else
#define BS_SERIAL_RING 0
#endif
#if BS_SERIAL_RING && BACKSEAT_SERIAL_NONBLOCK
#include <driver/uart.h>
static volatile bool g_bsSerialNoWait = false;     // set when setup() is done
static volatile uint32_t g_bsSerialDropped = 0;    // bytes left off the UART (they are in /logs)
static uint32_t g_bsTxBacklog = 0;                 // what the tee has put in the driver's ring and
static uint32_t g_bsTxAtUs = 0;                    // the UART can't have sent yet, at this time
static portMUX_TYPE g_bsTxMux = portMUX_INITIALIZER_UNLOCKED;
// Is there room for n bytes without waiting? The driver's ring is the no-split kind: a write
// goes in as two items (a 12-byte note and the data), each with an 8-byte header and padded
// to 4, so n bytes take up to n + 31. That's counted here, as a backlog that empties at
// 10,000 bytes/s (the wire does 11,520), and only half the ring is ever used, which leaves
// an item room to fit in one piece wherever the ring's write position is. The driver's own
// figure is asked as well: it knows of writers that don't come through the tee (the .cpp
// files' Serial). If either says no the bytes stay off the UART. If both are wrong the
// write waits for the wire, which is what it did before.
static bool bsSerialRoom(size_t n) {
  const uint32_t need = (uint32_t)n + 32;
  const uint32_t half = (uint32_t)BACKSEAT_SERIAL_TXBUF / 2;
  size_t drvFree = 0;
  // (the driver reports at most one item's worth, ~half the ring less 20, whenever the ring
  // isn't empty, so asking it for half the ring on top of the write refused nearly every
  // second write of a burst)
  if (uart_get_tx_buffer_free_size(UART_NUM_0, &drvFree) == ESP_OK && drvFree < need) return false;
  bool ok;
  portENTER_CRITICAL(&g_bsTxMux);
  const uint32_t now = micros();
  const uint32_t sent = (uint32_t)(now - g_bsTxAtUs) / 100;   // a byte per 100 us
  if (sent >= g_bsTxBacklog) { g_bsTxBacklog = 0; g_bsTxAtUs = now; }
  else { g_bsTxBacklog -= sent; g_bsTxAtUs += sent * 100; }
  ok = g_bsTxBacklog + need <= half;
  if (ok) g_bsTxBacklog += need;
  portEXIT_CRITICAL(&g_bsTxMux);
  return ok;
}
#define BS_SERIAL_NOWAIT 1
#else
#define BS_SERIAL_NOWAIT 0
#endif

class BsSerialTee : public Print {
 public:
  void begin(unsigned long baud) {
#if BS_SERIAL_RING
    bsRealSerial().setTxBufferSize(BACKSEAT_SERIAL_TXBUF);   // only takes effect before begin()
#endif
    bsRealSerial().begin(baud);
  }
  size_t write(uint8_t c) override { return write(&c, 1); }
  size_t write(const uint8_t *b, size_t n) override {
    bsLogTee((const char *)b, n);
#if BS_SERIAL_NOWAIT
    if (g_bsSerialNoWait && !bsSerialRoom(n)) { g_bsSerialDropped += n; return n; }
#endif
    return bsRealSerial().write(b, n);
  }
  void flush() override { bsRealSerial().flush(); }
  operator bool() const { return true; }
};
static BsSerialTee bsSerialTee;
#undef Serial
#define Serial bsSerialTee
#endif  // BACKSEAT_LOG_SERIAL
#endif  // BACKSEAT_LOGS

// the end of setup(): from here on a Serial write never waits for the UART
static void bsSerialSetupDone() {
#if BACKSEAT_LOGS && BACKSEAT_LOG_SERIAL && BS_SERIAL_NOWAIT
  g_bsSerialNoWait = true;
#endif
}

// setup(), straight after Serial.begin(): the boot record, then the log capture
static void bsEarlyBoot() {
  bsBootRecord();
#if BACKSEAT_LOGS
  bsLogBegin();
#endif
}

#endif  // BACKSEAT_LOG_H
