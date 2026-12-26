// BackseatStability.h - Backseat: watchdogs, self-healing, restart as a last resort, and
// the health page. Logs and the boot record are in BackseatLog.h.
//
// Included by the sketch after NomadSupport.h (it reads the sketch's globals: streams,
// card, firmware writes, the hotspot's DHCP helpers). The sketch calls three things:
//   bsStabilityRegister(server)   with the other routes, in setup(), after the network is up
//   bsLoopBeat()                  first thing in loop()
//   bsEarlyBoot()                 (BackseatLog.h) straight after Serial.begin()
//
// What watches what:
//   task watchdog (hardware timer, panics and restarts; NomadSupport records the hang):
//       async_tcp (the web server, which fills every film) - AsyncTCP subscribes itself
//       CPU0's idle task (sdkconfig), CPU1's too with BACKSEAT_WDT_IDLE_CPU1
//       the Backseat supervisor below
//     Nothing else is on it. Indexing, thumbnails, the card check and firmware writes run
//     on their own tasks and aren't subscribed, so a long job can't trip it unless it hogs
//     CPU0 for the whole timeout, which upstream's yields already prevent.
//   the supervisor (a task, once a second):
//       loop() not round for BACKSEAT_LOOP_STALL_S             restart  (BACKSEAT_WDT)
//       hotspot stopped, or the C6 reset under it                bring it back, then restart
//                                                                after BACKSEAT_AP_DOWN_S
//       hotspot DHCP server stopped (issue #126)                restart dhcps only
//       internal / DMA memory under its floor for a while       restart
//       the server not answering GET /health?probe=1 from
//       127.0.0.1, BACKSEAT_PROBE_FAILS times in a row           restart
//   Card errors are left to the sketch's own remount (sdErrorFlag, loop()); a restart
//   wouldn't bring back a card that's gone. ESP-Hosted restarts the host itself when the
//   SDIO link fails (CONFIG_ESP_HOSTED_TRANSPORT_RESTART_ON_FAILURE); its events are
//   counted here, and a C6 that resets under a running host gets its hotspot back.
//
// No restart while a film is moving bytes (a stream filled in the last 15 s) or while
// firmware or the interface partition is being written: those wait. Restarts are counted
// in RTC memory; NomadSupport's safe mode counts them like crashes, and after
// BACKSEAT_RESTART_LIMIT in a row the supervisor only logs until a power cycle (or 30 quiet
// minutes). The task watchdog is not limited, a real hang always resets.
//
//   GET /health              uptime, start, memory, streams, phones, card, temperature  (open)
//   GET /health?full=1       all of the above in detail, tasks, watchdogs, counters    (admin)
//   GET /health?probe=1      "ok", the supervisor's self-request                         (open)
//   GET /health.html         a page showing the two, and the logs for an admin          (open, no data in it)
//   GET /logs                this start's log, text. ?since=N from byte N (X-Log-Head
//                            says where it ended)                                       (admin)
//   GET /logs?prev=1         the end of the previous start's log                        (admin)
#ifndef BACKSEAT_STABILITY_H
#define BACKSEAT_STABILITY_H

#include "BackseatLog.h"

#if BACKSEAT_STABILITY_ANY
#include <ESPAsyncWebServer.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <esp_netif.h>
#include <esp_wifi.h>
#include <esp_event.h>
#include <esp_timer.h>
#include <esp_app_desc.h>
#include <lwip/sockets.h>
#include <fcntl.h>
#include <errno.h>
#include <unistd.h>
#include <memory>
#if NOMAD_HAS_HOSTED_RADIO
#include "esp_hosted_event.h"
#endif

// ---- state ----------------------------------------------------------------------------

static volatile uint32_t g_bsLoopBeat = 0;       // millis() of loop()'s last round, 0 before the first
static TaskHandle_t g_bsTask = nullptr;
static uint32_t g_bsWdtMs = CONFIG_ESP_TASK_WDT_TIMEOUT_S * 1000;
static bool g_bsWdtOk = false;                   // the reconfigure took

// hotspot
static volatile bool g_bsApArmed = false;        // running the hotspot, so it's watched
static volatile bool g_bsApUp = true;
static volatile uint32_t g_bsApDownSince = 0;
static volatile uint32_t g_bsApReapplyAt = 0;    // bring the hotspot back at this millis() (0 = no)
static uint32_t g_bsApRecoveries = 0, g_bsDhcpRestarts = 0, g_bsApStops = 0;
static wifi_config_t g_bsApConf;
static bool g_bsApConfOk = false;

// ESP-Hosted
static volatile uint32_t g_bsCpInits = 0, g_bsLinkFail = 0, g_bsLinkDown = 0, g_bsLinkUp = 0;

// memory
static uint32_t g_bsLowSince = 0;
static uint32_t g_bsMinDmaBlock = UINT32_MAX, g_bsMinIntBlock = UINT32_MAX;

// self-request
static uint32_t g_bsProbeFails = 0, g_bsProbeFailTotal = 0, g_bsProbeOk = 0, g_bsProbeLastMs = 0, g_bsProbeSkipped = 0, g_bsProbeSkipRun = 0;

// restarts
static bool g_bsHeld = false;                    // limit reached: log, don't restart
static char g_bsWaiting[64] = "";                // a restart that's waiting for streams to stop
static uint32_t g_bsNvsBoots = 0, g_bsNvsCrashes = 0;

// ---- helpers --------------------------------------------------------------------------

// Milliseconds from t to now, for a t another task writes: that task may stamp it after
// this one read the clock, and a plain unsigned subtraction would then wrap to 49 days.
static inline uint32_t bsSince(uint32_t now, uint32_t t) {
  const int32_t d = (int32_t)(now - t);
  return d > 0 ? (uint32_t)d : 0;
}

// A film is moving bytes: a media reply is open and a fill touched the card recently.
static bool bsStreamsFlowing() {
  const uint32_t io = lastStreamIoMs;
  return inFlightMediaResponses > 0 && bsSince(millis(), io) < 15000UL;
}

// Something is being written to the card that a restart would cut short: the index, covers,
// or an upload (nomadUploadsActive is in the sketch, beside the upload table). Unlike a film
// or a firmware write, these flags stay set if the task behind them is the thing that hung,
// so a restart only waits for them for BACKSEAT_CARD_WAIT_S, counted from when it first wanted to.
static bool nomadUploadsActive();
static uint32_t g_bsCardWaitSince = 0;
static bool bsCardWriting() {
  if (!(indexingInProgress || nomadThumbsBusy() || nomadUploadsActive())) { g_bsCardWaitSince = 0; return false; }
  const uint32_t now = millis();
  if (!g_bsCardWaitSince) g_bsCardWaitSince = now ? now : 1;
  return bsSince(now, g_bsCardWaitSince) < BACKSEAT_CARD_WAIT_S * 1000UL;
}

// Something is being written to flash that a restart would spoil.
static bool bsFlashBusy() {
  const FwState s = g_fw.state;
  return g_fwWriter != nullptr || g_fwPausingMedia || s == FW_RECEIVING || s == FW_CHECKING ||
         s == FW_PULLING || nomadUiSyncing();
}

static void bsWdtFeed() {
#if BACKSEAT_WDT
  esp_task_wdt_reset();
#endif
}

// Restart now if nothing forbids it. Returns false when it has to wait or is held back.
// key names the cause and is what "already said so" goes by; why may carry a counter.
static bool bsRestart(const char *key, const char *why) {
  if (bsStreamsFlowing() || bsFlashBusy() || bsCardWriting()) {
    if (strcmp(g_bsWaiting, key) != 0) {
      strlcpy(g_bsWaiting, key, sizeof(g_bsWaiting));
      webLogf("warning", "Backseat: would restart (%s), waiting while a film plays or the card or firmware is written", why);
    }
    return false;
  }
  if (g_bsRtc.autoRun >= BACKSEAT_RESTART_LIMIT) {
    if (!g_bsHeld) {
      g_bsHeld = true;
      webLogf("error", "Backseat: would restart (%s), but it has restarted %u times in a row already. "
              "Not restarting again until a power cycle or 30 quiet minutes.", why, (unsigned)g_bsRtc.autoRun);
    }
    return false;
  }
  strlcpy(g_bsRtc.reason, why, sizeof(g_bsRtc.reason));
  g_bsRtc.autoRun++;
  g_bsRtc.autoTotal++;
  g_bsRtc.autoPending = 1;
  webLogf("error", "Backseat: restarting, %s", why);
  vTaskDelay(pdMS_TO_TICKS(500));   // the line reaches serial and the RTC log
  // hold the card lock over the restart so no write is cut in half; if it can't be had in
  // 3 s whatever holds it is part of what's wrong, and the restart goes ahead
  if (sdMutex) xSemaphoreTake(sdMutex, pdMS_TO_TICKS(3000));
  esp_restart();
  return true;
}

static const char *bsResetName(esp_reset_reason_t rr) {
  switch (rr) {
    case ESP_RST_POWERON: return "power on";
    case ESP_RST_SW: return "restart";
    case ESP_RST_PANIC: return "crash";
    case ESP_RST_INT_WDT: return "hang (interrupt watchdog)";
    case ESP_RST_TASK_WDT: return "hang (task watchdog)";
    case ESP_RST_WDT: return "hang (watchdog)";
    case ESP_RST_BROWNOUT: return "power dip (brownout)";
    case ESP_RST_EXT: return "reset pin";
    case ESP_RST_USB: return "USB reset";
    default: return "other";
  }
}

// ---- hotspot --------------------------------------------------------------------------

#if BACKSEAT_SELFHEAL || BACKSEAT_AUTO_RESTART
static void bsApMarkDown() {
  if (!g_bsApArmed || !g_bsApUp) return;
  g_bsApUp = false;
  g_bsApDownSince = millis();
  g_bsApReapplyAt = millis() + 10000;   // give the driver a moment to bring it back itself
}

// Arduino's event task. Flags only, the supervisor does the work.
static void bsWiFiEvent(WiFiEvent_t event, WiFiEventInfo_t) {
  if (event == ARDUINO_EVENT_WIFI_AP_START) {
    g_bsApUp = true;
    g_bsApDownSince = 0;
    g_bsApReapplyAt = 0;
  } else if (event == ARDUINO_EVENT_WIFI_AP_STOP) {
    g_bsApStops++;
    bsApMarkDown();
  }
}

#if NOMAD_HAS_HOSTED_RADIO
// The default event loop's task has a 2 KB stack: count, and leave the rest to the supervisor.
static void bsHostedEvent(void *, esp_event_base_t, int32_t id, void *) {
  switch (id) {
    case ESP_HOSTED_EVENT_CP_INIT:
      g_bsCpInits++;
      // after start-up a co-processor that says hello again has reset and lost the hotspot
      if (millis() > 60000 && g_bsApArmed) { g_bsApUp = false; g_bsApDownSince = millis(); g_bsApReapplyAt = millis() + 3000; }
      break;
    case ESP_HOSTED_EVENT_TRANSPORT_FAILURE: g_bsLinkFail++; break;
    case ESP_HOSTED_EVENT_TRANSPORT_DOWN: g_bsLinkDown++; bsApMarkDown(); break;
    case ESP_HOSTED_EVENT_TRANSPORT_UP:
      g_bsLinkUp++;
      if (millis() > 60000 && g_bsApArmed && !g_bsApUp) g_bsApReapplyAt = millis() + 3000;
      break;
    default: break;
  }
}
#endif

// Bring the hotspot back as startNetwork() made it, then its DHCP and DNS option.
static void bsApRecover() {
  g_bsApRecoveries++;
  webLogf("warning", "Backseat: the hotspot is down, bringing it back (try %u)", (unsigned)g_bsApRecoveries);
  if (g_bsApConfOk) {
    esp_wifi_set_mode(WIFI_MODE_AP);
    esp_wifi_set_config(WIFI_IF_AP, &g_bsApConf);
    esp_wifi_start();
  } else {
    WiFi.softAP(settings.wifiSSID.c_str(), settings.wifiPassword.c_str(), g_nomadApChannel, 0, MAX_CLIENTS);
  }
#if NOMAD_AP_HT20
  esp_wifi_set_bandwidth(WIFI_IF_AP, WIFI_BW_HT20);
#endif
  ensureApDhcpServer("backseat");
  apAdvertiseDns();
}
#endif

#if BACKSEAT_SELFHEAL
// The hotspot's DHCP server can stop on its own (issue #126). Local, no radio round trip.
static void bsDhcpCheck() {
  esp_netif_t *ap = esp_netif_get_handle_from_ifkey("WIFI_AP_DEF");
  if (!ap) return;
  esp_netif_dhcp_status_t st = ESP_NETIF_DHCP_INIT;
  if (esp_netif_dhcps_get_status(ap, &st) != ESP_OK || st == ESP_NETIF_DHCP_STARTED) return;
  g_bsDhcpRestarts++;
  webLogf("warning", "Backseat: the hotspot's DHCP server had stopped, restarting it (%u)", (unsigned)g_bsDhcpRestarts);
  ensureApDhcpServer("backseat");
  apAdvertiseDns();
}
#endif

// ---- the self-request -----------------------------------------------------------------

#if BACKSEAT_AUTO_RESTART && BACKSEAT_PROBE_S > 0
// GET /health?probe=1 from 127.0.0.1. Each wait is a few seconds and the watchdog is fed
// between them, so the probe can't trip it.
// 1 = answered, 0 = no answer, -1 = couldn't ask (no socket or connection slot free on this
// side: lwIP has 16 of each and paused players hold them, which says nothing about the server).
static int bsProbe() {
  int s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s < 0) return -1;
  int ok = 0;
  struct sockaddr_in a = {};
  a.sin_family = AF_INET;
  a.sin_port = htons(80);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
  int r = connect(s, (struct sockaddr *)&a, sizeof(a));
  if (r != 0 && (errno == ENOBUFS || errno == ENOMEM || errno == ENFILE || errno == EMFILE)) ok = -1;
  if (r == 0 || errno == EINPROGRESS) {
    fd_set w;
    FD_ZERO(&w);
    FD_SET(s, &w);
    struct timeval tv = { 3, 0 };
    if (r == 0 || select(s + 1, nullptr, &w, nullptr, &tv) > 0) {
      int err = 0;
      socklen_t len = sizeof(err);
      getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &len);
      if (err == 0) {
        fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) & ~O_NONBLOCK);
        struct timeval to = { 3, 0 };
        setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &to, sizeof(to));
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &to, sizeof(to));
        bsWdtFeed();
        static const char req[] = "GET /health?probe=1 HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n";
        if (send(s, req, sizeof(req) - 1, 0) == (int)sizeof(req) - 1) {
          bsWdtFeed();
          char buf[16] = {};
          int got = 0;
          for (int i = 0; i < 2 && got < 12; i++) {   // the status line may come in two pieces
            const int n = recv(s, buf + got, 12 - got, 0);
            if (n <= 0) break;
            got += n;
            bsWdtFeed();
          }
          ok = (got >= 12 && strncmp(buf, "HTTP/1.", 7) == 0 && strncmp(buf + 9, "200", 3) == 0) ? 1 : 0;
        }
      }
    }
  }
  close(s);
  return ok;
}
#endif

// ---- the supervisor -------------------------------------------------------------------

static void bsSupervisorTask(void *) {
#if BACKSEAT_WDT
  if (g_bsWdtOk) esp_task_wdt_add(NULL);
#endif
  uint32_t lastDhcp = 0, lastHook = 0;
  bool wasLow = false;
  for (;;) {
    bsWdtFeed();
    vTaskDelay(pdMS_TO_TICKS(1000));
    bsWdtFeed();
    const uint32_t now = millis();

    // memory: the lowest largest-block is what the health page can't get later. Finding the
    // largest block walks the whole heap with interrupts off, so that part is every 5 s.
    const uint32_t intFree = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    static uint32_t intBlock = UINT32_MAX, dmaBlock = UINT32_MAX, lastWalk = 0;
    if (!lastWalk || now - lastWalk >= 5000) {
      lastWalk = now ? now : 1;
      intBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL);
      dmaBlock = heap_caps_get_largest_free_block(MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    }
    if (dmaBlock < g_bsMinDmaBlock) g_bsMinDmaBlock = dmaBlock;
    if (intBlock < g_bsMinIntBlock) g_bsMinIntBlock = intBlock;
    const bool low = intFree < BACKSEAT_HEAP_FLOOR_KB * 1024UL || dmaBlock < BACKSEAT_DMA_FLOOR_KB * 1024UL;
    if (low && !wasLow) {
      g_bsLowSince = now ? now : 1;
      webLogf("warning", "Backseat: memory low, internal %u free, largest DMA block %u", (unsigned)intFree, (unsigned)dmaBlock);
    } else if (!low && wasLow) {
      g_bsLowSince = 0;
      webLogf("info", "Backseat: memory back, internal %u free, largest DMA block %u", (unsigned)intFree, (unsigned)dmaBlock);
    }
    wasLow = low;

    // a long quiet run: earlier restarts stop counting towards the limit
    if (now > 30UL * 60 * 1000 && g_bsRtc.autoRun) { g_bsRtc.autoRun = 0; g_bsHeld = false; }
    if (!bsStreamsFlowing() && !bsFlashBusy() && !g_bsCardWaitSince) g_bsWaiting[0] = 0;

#if BACKSEAT_LOGS
    if (now - lastHook > 10000) { lastHook = now; bsLogHookRom(); }
#endif

#if BACKSEAT_SELFHEAL
    if (g_bsApArmed && g_bsApReapplyAt && (int32_t)(now - g_bsApReapplyAt) >= 0) {
      g_bsApReapplyAt = g_bsApUp ? 0 : now + 30000;   // still down: try again in 30 s
      if (!g_bsApUp) {
        // a few calls to the C6, each of which may wait for an answer that never comes:
        // off the watchdog meanwhile, the AP-down restart is the remedy for a dead radio
#if BACKSEAT_WDT
        if (g_bsWdtOk) esp_task_wdt_delete(NULL);
#endif
        bsApRecover();
#if BACKSEAT_WDT
        if (g_bsWdtOk) esp_task_wdt_add(NULL);
#endif
      }
    }
    if (g_bsApArmed && g_bsApUp && now > 60000 && now - lastDhcp > 30000) {
      lastDhcp = now;
      bsDhcpCheck();
    }
#endif

#if BACKSEAT_AUTO_RESTART
    if (g_bsLowSince && now - g_bsLowSince > BACKSEAT_HEAP_FLOOR_S * 1000UL) {
      char why[64];
      snprintf(why, sizeof(why), "memory under its floor for %us", (unsigned)((now - g_bsLowSince) / 1000));
      bsRestart("memory", why);
    }
    // the event tasks stamp g_bsApDownSince, possibly after now was read: bsSince, not a bare subtraction
    const uint32_t apDown = g_bsApDownSince;
    if (g_bsApArmed && !g_bsApUp && apDown && bsSince(millis(), apDown) > BACKSEAT_AP_DOWN_S * 1000UL)
      bsRestart("hotspot", "the hotspot stayed down");
#if BACKSEAT_PROBE_S > 0
    if (now > 120000 && now - g_bsProbeLastMs > BACKSEAT_PROBE_S * 1000UL) {
      g_bsProbeLastMs = now;
      if (!bsFlashBusy()) {
        const int probe = bsProbe();
        if (probe < 0) {
          g_bsProbeSkipped++;   // couldn't ask: neither a pass nor a failure...
          // ...unless it goes on and on: no free connection for ten minutes means nobody
          // new can reach the server either
          if (++g_bsProbeSkipRun >= 20) { g_bsProbeSkipRun = 0; g_bsProbeFails = BACKSEAT_PROBE_FAILS; }
        } else if (probe) {
          g_bsProbeSkipRun = 0;
          if (g_bsProbeFails >= 2) webLogf("info", "Backseat: the web server answers again");
          g_bsProbeFails = 0;
          g_bsProbeOk++;
        } else {
          g_bsProbeFails++;
          g_bsProbeFailTotal++;
          if (g_bsProbeFails == 2) webLogf("warning", "Backseat: the web server didn't answer twice in a row");
        }
        bsWdtFeed();
      }
    }
    if (g_bsProbeFails >= BACKSEAT_PROBE_FAILS) bsRestart("probe", "the web server stopped answering");
#endif
#endif

#if BACKSEAT_WDT
    // loop() stamps its beat every pass on another task, usually after `now` above was read
    // (the probe alone can take seconds). Read the beat first, then the clock, and take the
    // difference signed, or a healthy board looks stuck for 49 days.
    const uint32_t beat = g_bsLoopBeat;
    const uint32_t stalled = bsSince(millis(), beat);
    if (beat && stalled > BACKSEAT_LOOP_STALL_S * 1000UL) {
      char why[64];
      snprintf(why, sizeof(why), "loop() stuck for %us", (unsigned)(stalled / 1000));
      bsRestart("loop", why);
    }
#endif
  }
}

// ---- health ---------------------------------------------------------------------------

#if BACKSEAT_HEALTH
static void bsBuildId(char out[9]) {
  const esp_app_desc_t *app = esp_app_get_description();
  for (int i = 0; i < 4; i++) snprintf(out + i * 2, 3, "%02x", app->app_elf_sha256[i]);
}

static void bsPool(JsonObject o, uint32_t caps) {
  o["free"] = heap_caps_get_free_size(caps);
  o["min"] = heap_caps_get_minimum_free_size(caps);
  o["largest"] = heap_caps_get_largest_free_block(caps);
  o["total"] = heap_caps_get_total_size(caps);
}

static String bsHealthJson(bool full) {
  JsonDocument d;
  const esp_reset_reason_t rr = esp_reset_reason();
  const bool cardOk = !sdErrorFlag && (SD_MMC.volumeMounted(NOMAD_VOL_SD) || SD_MMC.usbMounted());
  const uint32_t intFree = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
  const uint32_t dmaBlock = heap_caps_get_largest_free_block(MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
  const bool memOk = !g_bsLowSince;
  const bool apOk = !g_bsApArmed || g_bsApUp;
  char build[9];
  bsBuildId(build);

  d["ok"] = cardOk && memOk && apOk;
  d["up"] = (uint32_t)(esp_timer_get_time() / 1000000);
  d["fw"] = NOMAD_FW_VERSION;
  d["build"] = build;
  d["reset"] = bsResetName(rr);
  d["boots"] = g_bsRtc.boots;            // since power-on
  d["crashes"] = g_bsRtc.crashes;        // since power-on
  d["restarts"] = g_bsRtc.autoTotal;     // Backseat's own, since power-on
  d["safe"] = g_safeMode;
  d["streams"] = (int)inFlightMediaResponses;
  d["phones"] = getConnectedUserCount();
  d["card"] = cardOk;
  JsonObject h = d["heap"].to<JsonObject>();
  h["internal"] = intFree;
  h["internalMin"] = heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL);
  h["dmaBlock"] = dmaBlock;
  h["psram"] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
  const float t = temperatureRead();
  if (isnan(t)) d["tempC"] = nullptr; else d["tempC"] = roundf(t * 10) / 10;

  if (full) {
    d["built"] = __DATE__ " " __TIME__;
    d["board"] = NOMAD_BOARD_NAME;
    d["mode"] = g_staMode ? "wifi" : "hotspot";

    JsonObject start = d["start"].to<JsonObject>();
    start["reason"] = bsResetName(rr);
    start["code"] = (int)rr;
    start["crashesInARow"] = g_crashRunAtBoot;          // NomadSupport's safe-mode count
    start["backseatRestart"] = g_bsAutoRestarted;
    start["backseatReason"] = g_bsLastAutoReason;
    start["restartsInARow"] = g_bsRtc.autoRun;
    start["restartsHeld"] = g_bsHeld;
    if (g_bsWaiting[0]) start["restartWaiting"] = g_bsWaiting;
    start["bootsTotal"] = g_bsNvsBoots;                 // since first flashed
    start["crashesTotal"] = g_bsNvsCrashes;
    if (g_crash.stored) {
      JsonObject c = start["storedCrash"].to<JsonObject>();
      c["task"] = g_crash.task;
      if (g_crash.hung[0]) c["hung"] = g_crash.hung;
      char hex[11];
      snprintf(hex, sizeof(hex), "0x%08x", (unsigned)g_crash.pc);
      c["pc"] = hex;
    }

    JsonObject mem = d["mem"].to<JsonObject>();
    bsPool(mem["internal"].to<JsonObject>(), MALLOC_CAP_INTERNAL);
    bsPool(mem["dma"].to<JsonObject>(), MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    bsPool(mem["psram"].to<JsonObject>(), MALLOC_CAP_SPIRAM);
    mem["minInternalBlock"] = g_bsMinIntBlock == UINT32_MAX ? 0 : g_bsMinIntBlock;
    mem["minDmaBlock"] = g_bsMinDmaBlock == UINT32_MAX ? 0 : g_bsMinDmaBlock;
    mem["floorInternal"] = BACKSEAT_HEAP_FLOOR_KB * 1024;
    mem["floorDmaBlock"] = BACKSEAT_DMA_FLOOR_KB * 1024;
    mem["lowFor"] = g_bsLowSince ? (millis() - g_bsLowSince) / 1000 : 0;

    JsonObject media = d["media"].to<JsonObject>();
    media["inFlight"] = (int)inFlightMediaResponses;
    media["flowing"] = bsStreamsFlowing();
    media["lastIoAgoMs"] = lastStreamIoMs ? millis() - lastStreamIoMs : 0;
    media["indexing"] = (bool)indexingInProgress;
    media["thumbs"] = nomadThumbsBusy();
    media["flashBusy"] = bsFlashBusy();

    JsonObject net = d["net"].to<JsonObject>();
    net["stations"] = (int)g_apStations;
    net["apWatched"] = (bool)g_bsApArmed;
    net["apUp"] = (bool)g_bsApUp;
    net["apDownFor"] = (!g_bsApUp && g_bsApDownSince) ? (millis() - g_bsApDownSince) / 1000 : 0;
    net["apStops"] = g_bsApStops;
    net["apRecoveries"] = g_bsApRecoveries;
    net["dhcpRestarts"] = g_bsDhcpRestarts;
#if NOMAD_HAS_HOSTED_RADIO
    JsonObject hosted = net["hosted"].to<JsonObject>();
    hosted["cpInit"] = g_bsCpInits;
    hosted["linkFail"] = g_bsLinkFail;
    hosted["linkDown"] = g_bsLinkDown;
    hosted["linkUp"] = g_bsLinkUp;
#endif

    NomadSDStats st;
    nomadSDStats(st);
    JsonObject card = d["storage"].to<JsonObject>();
    card["sd"] = SD_MMC.volumeMounted(NOMAD_VOL_SD);
    card["usb"] = SD_MMC.usbMounted();
    card["recovering"] = (bool)sdErrorFlag;
    card["readErrors"] = st.readErrors;
    card["writeErrors"] = st.writeErrors;
    card["slowReads"] = st.slowReads;
    card["lastErrorAgo"] = st.lastErrorMs ? (long)((millis() - st.lastErrorMs) / 1000) : -1L;

    JsonObject wd = d["watchdog"].to<JsonObject>();
    wd["taskWdtS"] = g_bsWdtMs / 1000;
    wd["taskWdtSet"] = g_bsWdtOk;
    wd["loopAgoMs"] = g_bsLoopBeat ? millis() - g_bsLoopBeat : 0;
    wd["loopStallS"] = BACKSEAT_LOOP_STALL_S;
    wd["probeOk"] = g_bsProbeOk;
    wd["probeFails"] = g_bsProbeFails;
    wd["probeFailTotal"] = g_bsProbeFailTotal;
    wd["probeSkipped"] = g_bsProbeSkipped;

#if BACKSEAT_LOGS
    JsonObject lg = d["logs"].to<JsonObject>();
    lg["size"] = g_bsLog ? BS_LOG_SIZE : 0;
    lg["written"] = g_bsLogHead;
    lg["dropped"] = g_bsLogDropped;
#if BACKSEAT_LOG_SERIAL && BS_SERIAL_NOWAIT
    lg["serialDropped"] = g_bsSerialDropped;   // bytes kept off a busy UART; they are in /logs
#endif
#if BACKSEAT_LOG_PREV_KB > 0
    lg["prev"] = g_bsPrevLen;
#endif
#endif

    // every task's stack high-water mark, in bytes (the IDF counts stacks in bytes)
    const UBaseType_t n = uxTaskGetNumberOfTasks() + 4;
    TaskStatus_t *ts = (TaskStatus_t *)heap_caps_malloc(n * sizeof(TaskStatus_t), MALLOC_CAP_SPIRAM);
    if (ts) {
      const UBaseType_t got = uxTaskGetSystemState(ts, n, nullptr);
      JsonArray tasks = d["tasks"].to<JsonArray>();
      for (UBaseType_t i = 0; i < got; i++) {
        JsonObject o = tasks.add<JsonObject>();
        o["name"] = ts[i].pcTaskName;
        o["stackFree"] = (uint32_t)ts[i].usStackHighWaterMark;
        o["prio"] = (uint32_t)ts[i].uxCurrentPriority;
      }
      heap_caps_free(ts);
    }
  }
  String out;
  serializeJson(d, out);
  return out;
}

static const char BS_HEALTH_PAGE[] PROGMEM = R"HTML(<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Health</title><style>
body{font:14px system-ui,sans-serif;margin:12px;background:#111;color:#ddd}
h1{font-size:18px}table{border-collapse:collapse;margin:4px 0 12px}td{padding:2px 8px;border-bottom:1px solid #333;vertical-align:top}
td:first-child{color:#999}.bad{color:#f66}.good{color:#6c6}pre{white-space:pre-wrap;font:12px monospace;background:#000;padding:8px;max-height:60vh;overflow:auto}
button{margin:0 6px 6px 0}
</style></head><body>
<h1>Health <span id="ok"></span></h1><div id="h">Loading…</div>
<div id="lg" hidden><button id="cur">This start's log</button><button id="prev">Previous start's log</button><button id="tail">Follow</button><pre id="log"></pre></div>
<script>
var tok='';try{tok=sessionStorage.getItem('nomad_admin_token')||localStorage.getItem('nomad_admin_token')||''}catch(e){}
var hd=tok?{'X-Admin-Token':tok}:{},full=true,since=0,follow=null;
function el(t,x){var e=document.createElement(t);if(x!=null)e.textContent=x;return e}
function tbl(o){var t=el('table');for(var k in o){var r=t.insertRow(),v=o[k];r.insertCell().textContent=k;var c=r.insertCell();
if(v&&typeof v==='object'){if(Array.isArray(v)){v.forEach(function(x){c.appendChild(typeof x==='object'?tbl(x):el('div',x))})}else c.appendChild(tbl(v))}
else{c.textContent=String(v);if(v===false&&k!=='safe')c.className='bad'}}return t}
function load(){fetch(full?'/health?full=1':'/health',{headers:hd,cache:'no-store'}).then(function(r){
if(r.status==401&&full){full=false;return load()}return r.json()}).then(function(j){if(!j)return;
var h=document.getElementById('h');h.textContent='';h.appendChild(tbl(j));var ok=document.getElementById('ok');
ok.textContent=j.ok?'OK':'needs a look';ok.className=j.ok?'good':'bad';document.getElementById('lg').hidden=!full}).catch(function(){})}
function logs(q,append){return fetch('/logs'+q,{headers:hd,cache:'no-store'}).then(function(r){
var n=r.headers.get('X-Log-Head');if(n)since=+n;return r.text()}).then(function(t){var p=document.getElementById('log');
if(append){p.textContent+=t}else p.textContent=t;p.scrollTop=p.scrollHeight})}
document.getElementById('cur').onclick=function(){logs('',false)};
document.getElementById('prev').onclick=function(){if(follow){clearInterval(follow);follow=null}logs('?prev=1',false)};
document.getElementById('tail').onclick=function(){if(follow){clearInterval(follow);follow=null;return}
logs('',false).then(function(){follow=setInterval(function(){logs('?since='+since,true)},2000)})};
load();setInterval(load,5000);
</script></body></html>)HTML";
#endif  // BACKSEAT_HEALTH

// ---- routes and start -----------------------------------------------------------------

static void bsStabilityRegister(AsyncWebServer &server) {
  bsBootRecord();

#if BACKSEAT_HEALTH
  // totals since the board was first flashed: one small NVS write a start
  {
    Preferences p;
    if (p.begin("backseat", false)) {
      g_bsNvsBoots = p.getUInt("boots", 0) + 1;
      g_bsNvsCrashes = p.getUInt("crashes", 0) + (bsResetIsCrash(esp_reset_reason()) ? 1 : 0);
      p.putUInt("boots", g_bsNvsBoots);
      p.putUInt("crashes", g_bsNvsCrashes);
      p.end();
    }
  }

  server.on("/health", HTTP_GET, [](AsyncWebServerRequest *r) {
    if (r->hasParam("probe")) { r->send(200, "text/plain", "ok"); return; }
    const bool full = r->hasParam("full");
    if (full && !checkAdminAuth(r)) { r->send(401, "application/json", "{\"error\":\"Unauthorized\"}"); return; }
    AsyncWebServerResponse *res = r->beginResponse(200, "application/json", bsHealthJson(full));
    res->addHeader("Cache-Control", "no-store");
    r->send(res);
  });
  server.on("/health.html", HTTP_GET, [](AsyncWebServerRequest *r) {
    AsyncWebServerResponse *res = r->beginResponse(200, "text/html", (const uint8_t *)BS_HEALTH_PAGE, strlen_P(BS_HEALTH_PAGE));
    res->addHeader("Cache-Control", "no-store");
    r->send(res);
  });
#elif BACKSEAT_AUTO_RESTART && BACKSEAT_PROBE_S > 0
  server.on("/health", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/plain", "ok"); });
#endif

#if BACKSEAT_LOGS
  server.on("/logs", HTTP_GET, [](AsyncWebServerRequest *r) {
    // the log names files, networks and the build: admin only
    if (!checkAdminAuth(r)) { r->send(401, "application/json", "{\"error\":\"Unauthorized\"}"); return; }
    if (r->hasParam("prev")) {
#if BACKSEAT_LOG_PREV_KB > 0
      if (g_bsPrev && g_bsPrevLen) {
        AsyncWebServerResponse *res = r->beginResponse(200, "text/plain; charset=utf-8", (const uint8_t *)g_bsPrev, g_bsPrevLen);
        res->addHeader("Cache-Control", "no-store");
        r->send(res);
        return;
      }
#endif
      r->send(404, "text/plain", "No log kept from the previous start (it was a power-on, or this build keeps none)\n");
      return;
    }
    if (!g_bsLog) { r->send(503, "text/plain", "No log: no PSRAM for it\n"); return; }
    struct Pos { uint32_t pos, end; };
    auto p = std::make_shared<Pos>();
    p->end = g_bsLogHead;
    p->pos = p->end > BS_LOG_SIZE ? p->end - BS_LOG_SIZE : 0;
    if (r->hasParam("since")) p->pos = (uint32_t)strtoul(r->getParam("since")->value().c_str(), nullptr, 10);
    AsyncWebServerResponse *res = r->beginChunkedResponse("text/plain; charset=utf-8", [p](uint8_t *buf, size_t maxLen, size_t) -> size_t {
      size_t total = 0;
      while (total < maxLen) {
        const uint32_t want = maxLen - total > 1024 ? 1024 : maxLen - total;   // short spinlock holds
        const uint32_t n = bsLogRead(p->pos, p->end, (char *)buf + total, want);
        if (!n) break;
        total += n;
      }
      return total;
    });
    res->addHeader("Cache-Control", "no-store");
    res->addHeader("X-Log-Head", String(p->end));
    r->send(res);
  });
#endif

#if BACKSEAT_WDT
  {
    // keep sdkconfig's idle-task choice, add CPU1's if asked
    uint32_t mask = 0;
#if CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0
    mask |= 1 << 0;
#endif
#if CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1 || BACKSEAT_WDT_IDLE_CPU1
    if (portNUM_PROCESSORS > 1) mask |= 1 << 1;
#endif
    esp_task_wdt_config_t c = {};
    c.timeout_ms = BACKSEAT_WDT_TIMEOUT_S * 1000UL;
    c.idle_core_mask = mask;
    c.trigger_panic = true;   // panic, core dump, restart; NomadSupport shows which task hung
    const esp_err_t e = esp_task_wdt_reconfigure(&c);
    g_bsWdtOk = e == ESP_OK;
    if (g_bsWdtOk) g_bsWdtMs = c.timeout_ms;
    webLogf(g_bsWdtOk ? "info" : "warning", "Backseat: task watchdog %us%s", (unsigned)(g_bsWdtMs / 1000),
            g_bsWdtOk ? "" : " (couldn't change it, left as built)");
  }
#endif

#if BACKSEAT_SELFHEAL || BACKSEAT_AUTO_RESTART
#ifndef NOMAD_RADIO_OFF
  if (!g_staMode) {
    // the hotspot as startNetwork() left it, to put back the same if it goes. The same
    // read startNetwork() makes at boot, the radio is settled by now.
    g_bsApConfOk = esp_wifi_get_config(WIFI_IF_AP, &g_bsApConf) == ESP_OK && g_bsApConf.ap.ssid_len > 0;
    g_bsApArmed = true;
    g_bsApUp = true;
    WiFi.onEvent(bsWiFiEvent);
#if NOMAD_HAS_HOSTED_RADIO
    esp_event_handler_register(ESP_HOSTED_EVENT, ESP_EVENT_ANY_ID, bsHostedEvent, nullptr);
#endif
  }
#endif
#endif

  // internal stack: the supervisor may call into the WiFi driver
  if (xTaskCreatePinnedToCore(bsSupervisorTask, "BsSuper", 6144, nullptr, 4, &g_bsTask, tskNO_AFFINITY) != pdPASS)
    webLog("Backseat: couldn't start the supervisor task", "error");
}

static inline void bsLoopBeat() { g_bsLoopBeat = millis(); }

#else  // !BACKSEAT_STABILITY_ANY: upstream

static inline void bsStabilityRegister(AsyncWebServer &) {}
static inline void bsLoopBeat() {}

#endif  // BACKSEAT_STABILITY_ANY
#endif  // BACKSEAT_STABILITY_H
