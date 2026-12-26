// BackseatPeople.h - people, progress and My list for the app: the "Board API" in
// docs/backseat-app.md.
//
//   GET /api/people    POST /api/people    DELETE /api/people?id=1
//   GET /api/progress?who=1    POST /api/progress
//   POST /api/list
//
// The rules and the log in flash are in BackseatPeopleCore.h (desktop test:
// firmware/tests/people_test.cpp). Here: the "people" partition, the routes, and who runs
// what. Everything is held in PSRAM. A request changes memory and answers; loop() writes it
// to flash afterwards, gathered over a few seconds, one short operation a pass. loop() and
// not a task of its own, because flash can only be written from a stack in internal RAM and
// that one is there already.
//
// While flash is erased or written both cores stop running code from flash (about 50 ms for
// a sector, 3 ms for 1 KB). A journal needs an erase only every few minutes, and they are
// spaced out while a film plays, so a phone's buffer never notices.
//
// No "people" partition (firmware updated over Wi-Fi onto the old layout, or another
// board): every route answers 503 and no flash is touched. The layout is partitions-nano.csv.
//
// Included by the sketch after NomadPageBody.h and mediaStreamingActive.

#ifndef BACKSEAT_PEOPLE_H
#define BACKSEAT_PEOPLE_H

#include "backseat_config.h"

#if BACKSEAT_PEOPLE

#include <Arduino.h>
#include <ArduinoJson.h>
#include <ESPAsyncWebServer.h>
#include <esp_heap_caps.h>
#include <esp_partition.h>
#include <esp_random.h>
#include <math.h>
#include <new>
#include "BackseatPeopleCore.h"
#include "NomadPageBody.h"

static const size_t BSP_BODY_MAX = 16 * 1024;     // 20 items with the longest paths are about 11 KB
static const int BSP_ITEMS_MAX = 20;
static const uint32_t BSP_HOLD_MS = 3000;         // changes wait this long for company before going to flash
static const uint32_t BSP_RETRY_MS = 60000;       // after flash has refused several writes in a row
static const uint32_t BSP_NUM_MAX = 10000000;     // seconds, for p and d

static void *bspPsram(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
static void bspFree(void *p) { heap_caps_free(p); }

// Through small buffers on the stack: ESP-IDF would otherwise borrow internal RAM for a
// read into PSRAM, and write from PSRAM 64 bytes at a time.
struct BspPartition {
  const esp_partition_t *part = nullptr;
  size_t size() const { return part->size; }
  uint32_t random() { return esp_random(); }
  bool read(size_t at, void *to, size_t n) {
    uint32_t t[128];
    for (size_t o = 0; o < n;) {
      const size_t k = n - o < sizeof(t) ? n - o : sizeof(t);
      if (esp_partition_read(part, at + o, t, k) != ESP_OK) return false;
      memcpy((uint8_t *)to + o, t, k);
      o += k;
    }
    return true;
  }
  bool write(size_t at, const uint8_t *from, size_t n) {
    uint32_t t[64];
    for (size_t o = 0; o < n;) {
      const size_t k = n - o < sizeof(t) ? n - o : sizeof(t);
      memcpy(t, from + o, k);
      if (esp_partition_write(part, at + o, t, k) != ESP_OK) return false;
      o += k;
    }
    return true;
  }
  bool erase(size_t at) { return esp_partition_erase_range(part, at, BSP_SECTOR) == ESP_OK; }
};
struct BspMutex {
  SemaphoreHandle_t m = nullptr;
  void take() { xSemaphoreTake(m, portMAX_DELAY); }
  bool take(uint32_t ms) { return xSemaphoreTake(m, pdMS_TO_TICKS(ms)) == pdTRUE; }
  void give() { xSemaphoreGive(m); }
};
struct BspStore {
  BspPartition flash;
  BspMutex lock;
  BspState st;
  BspLog<BspPartition, BspMutex> log;
  volatile bool soon = false;                     // a person was added, changed or removed: don't wait
  BspStore() : st(BspMem{ bspPsram, bspFree }), log(flash, lock, st, BspMem{ bspPsram, bspFree }) {}
};
static BspStore *g_bsp = nullptr;                 // nullptr: no storage, every route answers 503

// setup(), before the server starts. Only reads.
static void bsPeopleBegin() {
  const esp_partition_t *part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "people");
  if (!part) {
    Serial.println("[People] no \"people\" partition: flash once with build-p4.sh --nano --upload. Progress stays on the phones.");
    return;
  }
  void *at = bspPsram(sizeof(BspStore));
  BspStore *s = at ? new (at) BspStore() : nullptr;
  if (s) s->lock.m = xSemaphoreCreateMutex();
  if (!s || !s->lock.m) { Serial.println("[People] no memory, off"); return; }   // at boot, once
  s->flash.part = part;
  const uint32_t t0 = millis();
  if (!s->log.begin()) { Serial.println("[People] can't read the partition, off"); return; }
  s->st.skipRevs(1024 + (esp_random() & 0xFFF));
  g_bsp = s;
  Serial.printf("[People] %d people read back in %u ms\n", s->st.count(), (unsigned)(millis() - t0));
}

// loop(): at most one flash operation a pass
static void bsPeopleTick() {
  static uint32_t since = 0, brokenAt = 0, erasedAt = 0;
  if (!g_bsp) return;
  BspStore &s = *g_bsp;
  const uint32_t now = millis();
  if (s.log.broken()) {
    if (!brokenAt) {
      brokenAt = now | 1;
      Serial.println("[People] flash refuses writes; progress stays on the phones for now");
    }
    if (now - brokenAt < BSP_RETRY_MS) return;
    brokenAt = 0;
    s.log.retry();
  }
  if (!s.log.working()) {
    if (!s.st.pending()) since = 0;
    else {
      if (!since) since = now | 1;
      if (!s.soon && now - since < BSP_HOLD_MS) return;
      s.soon = false;
    }
  }
  s.log.step(now - erasedAt >= (mediaStreamingActive ? 400u : 60u));
  if (s.log.didErase()) erasedAt = millis();
}

// ---- requests

static void bspRefuse(AsyncWebServerRequest *r, int code, const char *why) {
  AsyncWebServerResponse *a = r->beginResponse(code, "application/json", String("{\"error\":\"") + why + "\"}");
  if (!a) { r->send(code); return; }
  a->addHeader("Cache-Control", "no-store");
  if (code == 503) a->addHeader("Retry-After", "2");
  r->send(a);
}
static void bspRefuse(AsyncWebServerRequest *r, BspResult why) {
  bspRefuse(r, (int)why, why == BSP_NOBODY ? "no such person" : why == BSP_FULL ? "full" : why == BSP_BUSY ? "busy" : "bad request");
}

// Storage there and the state ours for a moment, or a 503. Never waits on flash: the
// writer doesn't hold the lock over it.
struct BspTurn {
  bool ok = false;
  BspTurn(AsyncWebServerRequest *r, bool writes) {
    if (!g_bsp || (writes && g_bsp->log.broken())) { bspRefuse(r, 503, "storage"); return; }
    ok = g_bsp->lock.take(300);
    if (!ok) bspRefuse(r, BSP_BUSY);
  }
  void done() { if (ok) g_bsp->lock.give(); ok = false; }
  ~BspTurn() { done(); }
};

// The reply as written by `make`, counted first and then built in PSRAM, sent from there as
// the socket takes it. Gives the lock back before anything is sent.
template <class Make>
static void bspReply(AsyncWebServerRequest *r, BspTurn &turn, Make make) {
  BspJson count;
  make(count);
  auto b = std::make_shared<NomadPageBody>();
  b->blk = (uint8_t *)bspPsram(count.at);         // the body frees it, when the reply is done or dropped
  if (b->blk) { BspJson j((char *)b->blk, count.at); make(j); }
  turn.done();
  b->blkLen = b->size = count.at;                 // all of it is in memory: nothing to refill from a card
  AsyncWebServerResponse *a = b->blk ? new (std::nothrow) NomadBodyResponse(b, "application/json") : nullptr;
  if (!a) { bspRefuse(r, BSP_BUSY); return; }
  a->addHeader("Cache-Control", "no-store");
  r->send(a);
}

struct BspBody { size_t len; char data[]; };

// A POST body, piece by piece into one block of PSRAM. The request owns it (_tempObject) and
// frees it, whether it is answered or the phone goes away half way.
static void bspBody(AsyncWebServerRequest *r, uint8_t *data, size_t len, size_t index, size_t total) {
  if (!g_bsp || total > BSP_BODY_MAX) return;     // the handler sees no body, or refuses the length
  if (index == 0 && !r->_tempObject) {
    BspBody *b = (BspBody *)bspPsram(sizeof(BspBody) + total);
    if (!b) return;
    b->len = 0;
    r->_tempObject = b;
  }
  BspBody *b = (BspBody *)r->_tempObject;
  if (!b || index != b->len || len > total - index) return;    // out of step: never complete, so refused
  memcpy(b->data + index, data, len);
  b->len += len;
}

struct BspJsonMemory : ArduinoJson::Allocator {
  void *allocate(size_t n) override { return bspPsram(n); }
  void deallocate(void *p) override { bspFree(p); }
  void *reallocate(void *p, size_t n) override { return heap_caps_realloc(p, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
};
static BspJsonMemory g_bspJson;

// The body as a JSON object, or a refusal already sent
static bool bspParse(AsyncWebServerRequest *r, JsonDocument &d) {
  if (!g_bsp) { bspRefuse(r, 503, "storage"); return false; }
  BspBody *b = (BspBody *)r->_tempObject;
  if (!b && r->contentLength() && r->contentLength() <= BSP_BODY_MAX && !r->params()) { bspRefuse(r, BSP_BUSY); return false; }   // no memory
  if (!b || b->len != r->contentLength()) { bspRefuse(r, 400, "bad body"); return false; }
  const DeserializationError e = deserializeJson(d, (const char *)b->data, b->len);
  if (e == DeserializationError::NoMemory) { bspRefuse(r, BSP_BUSY); return false; }
  if (e || !d.is<JsonObject>()) { bspRefuse(r, 400, "bad JSON"); return false; }
  return true;
}

// A number in range, fractions dropped. A missing one, a string or a bool is not a number.
static bool bspNum(JsonVariantConst v, uint32_t most, uint32_t &out) {
  if (v.is<bool>() || !v.is<double>()) return false;
  const double n = v.as<double>();
  if (!isfinite(n) || n < 0 || n > (double)most) return false;
  out = (uint32_t)n;
  return true;
}
static bool bspPath(JsonVariantConst v, JsonString &f) {
  if (!v.is<JsonString>()) return false;
  f = v.as<JsonString>();
  return bspPathOk(f.c_str(), f.size());
}
// ?id= or ?who=, 1-255
static bool bspWho(AsyncWebServerRequest *r, const char *key, int &out) {
  if (!r->hasParam(key)) return false;
  const String &v = r->getParam(key)->value();
  if (!v.length() || v.length() > 3) return false;
  for (size_t i = 0; i < v.length(); i++) if (!isdigit((unsigned char)v[i])) return false;
  out = v.toInt();
  return out >= 1 && out <= 255;
}

static void bspSavePerson(AsyncWebServerRequest *r) {
  JsonDocument d(&g_bspJson);
  if (!bspParse(r, d)) return;
  uint32_t id = 0, face = 0, level = 0;
  char name[BSP_NAME_BYTES + 1];
  const JsonString typed = d["name"].as<JsonString>();
  if (!bspNum(d["id"], 255, id) || !bspNum(d["face"], 7, face) || !bspNum(d["level"], BSP_LEVELS - 1, level)) { bspRefuse(r, BSP_BAD); return; }
  if (typed.isNull() || !bspCleanName(typed.c_str(), typed.size(), name)) { bspRefuse(r, 400, "bad name"); return; }
  BspTurn turn(r, true);
  if (!turn.ok) return;
  int saved = 0;
  const BspResult res = g_bsp->st.save((int)id, name, (int)face, (int)level, saved);
  if (res != BSP_OK) { turn.done(); bspRefuse(r, res); return; }
  g_bsp->soon = true;
  bspReply(r, turn, [saved](BspJson &j) { g_bsp->st.peopleJson(j, saved); });
}

static void bspNotes(AsyncWebServerRequest *r) {
  JsonDocument d(&g_bspJson);
  if (!bspParse(r, d)) return;
  uint32_t who = 0;
  const JsonArrayConst items = d["items"].as<JsonArrayConst>();
  const size_t n = items.size();
  if (!bspNum(d["who"], 255, who) || !who || !n || n > BSP_ITEMS_MAX) { bspRefuse(r, BSP_BAD); return; }
  BspNote notes[BSP_ITEMS_MAX];                   // all of them good, or none taken
  int k = 0;
  for (JsonVariantConst it : items) {
    BspNote &o = notes[k++];
    JsonString f;
    uint32_t s = 0;
    o.p = o.d = 0;
    bool ok = bspPath(it["f"], f) && bspNum(it["s"], 2, s) && bspNum(it["t"], 0xFFFFFFFFu, o.t);
    if (ok && s != BSP_FORGOTTEN) ok = bspNum(it["p"], BSP_NUM_MAX, o.p) && bspNum(it["d"], BSP_NUM_MAX, o.d);
    if (!ok) { bspRefuse(r, 400, "bad item"); return; }
    o.f = f.c_str();
    o.len = f.size();
    o.s = (uint8_t)s;
  }
  BspTurn turn(r, true);
  if (!turn.ok) return;
  uint32_t rev = 0;
  const BspResult res = g_bsp->st.note((int)who, notes, k, rev);
  if (res != BSP_OK) { turn.done(); bspRefuse(r, res); return; }
  bspReply(r, turn, [rev](BspJson &j) { j.raw("{\"rev\":"); j.num(rev); j.raw("}"); });
}

static void bspListed(AsyncWebServerRequest *r) {
  JsonDocument d(&g_bspJson);
  if (!bspParse(r, d)) return;
  uint32_t who = 0, rev = 0;
  JsonString f;
  if (!bspNum(d["who"], 255, who) || !who || !bspPath(d["f"], f) || !d["on"].is<bool>()) { bspRefuse(r, BSP_BAD); return; }
  BspTurn turn(r, true);
  if (!turn.ok) return;
  const BspResult res = g_bsp->st.pick((int)who, f.c_str(), f.size(), d["on"].as<bool>(), rev);
  if (res != BSP_OK) { turn.done(); bspRefuse(r, res); return; }
  BspPerson *p = g_bsp->st.find((uint8_t)who);
  bspReply(r, turn, [p](BspJson &j) { g_bsp->st.listJson(j, *p); });
}

static void bsPeopleRegister(AsyncWebServer &server) {
  server.on("/api/people", HTTP_GET, [](AsyncWebServerRequest *r) {
    BspTurn turn(r, false);
    if (turn.ok) bspReply(r, turn, [](BspJson &j) { g_bsp->st.peopleJson(j); });
  });
  server.on("/api/people", HTTP_DELETE, [](AsyncWebServerRequest *r) {
    int id = 0;
    if (g_bsp && !bspWho(r, "id", id)) { bspRefuse(r, 400, "bad id"); return; }
    BspTurn turn(r, true);
    if (!turn.ok) return;
    const BspResult res = g_bsp->st.remove(id);
    if (res != BSP_OK) { turn.done(); bspRefuse(r, res); return; }
    g_bsp->soon = true;
    bspReply(r, turn, [](BspJson &j) { g_bsp->st.peopleJson(j); });
  });
  server.on("/api/people", HTTP_POST, bspSavePerson, nullptr, bspBody);
  server.on("/api/progress", HTTP_GET, [](AsyncWebServerRequest *r) {
    int who = 0;
    if (g_bsp && !bspWho(r, "who", who)) { bspRefuse(r, 400, "bad who"); return; }
    BspTurn turn(r, false);
    if (!turn.ok) return;
    BspPerson *p = g_bsp->st.find((uint8_t)who);
    if (!p) { turn.done(); bspRefuse(r, BSP_NOBODY); return; }
    bspReply(r, turn, [p](BspJson &j) { g_bsp->st.progressJson(j, *p); });
  });
  server.on("/api/progress", HTTP_POST, bspNotes, nullptr, bspBody);
  server.on("/api/list", HTTP_POST, bspListed, nullptr, bspBody);
}

#else   // BACKSEAT_PEOPLE 0: no routes, no memory, no flash

class AsyncWebServer;
static inline void bsPeopleBegin() {}
static inline void bsPeopleTick() {}
static inline void bsPeopleRegister(AsyncWebServer &) {}

#endif  // BACKSEAT_PEOPLE
#endif  // BACKSEAT_PEOPLE_H
