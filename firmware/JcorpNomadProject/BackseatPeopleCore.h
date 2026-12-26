// BackseatPeopleCore.h - who watches in the car: people, their places in films, My list.
// The state, its rules and the log that keeps it in flash, free of Arduino and ESP-IDF so
// firmware/tests/people_test.cpp can cut the power at every flash step on a desktop.
// The web and flash glue is in BackseatPeople.h. The API is in docs/backseat-app.md.
//
// Everything lives in memory; flash only has to bring it back. The partition is two halves.
// One is live: a snapshot of everything, then a journal of small records, only ever added
// to. When it is nearly full, a new snapshot goes into the other half while the journal
// carries on in the old one, and the other half counts only once its DONE record is in,
// after every byte before it has been read back. So whatever moment the power goes:
//   - during a journal write: the torn record fails its CRC, everything before it stands
//   - during a snapshot: no DONE, so the old half, journal and all, is still the live one
// Nothing that is still needed is ever erased or rewritten. A sector is erased right before
// its first use and written front to back; after a restart the log carries on in the next
// sector, never in one that a power cut may have left half written.
//
// Records are at most one per file changed, so what decides the wear is bytes, not how
// often they are flushed. See the figures the desktop test prints.

#ifndef BACKSEAT_PEOPLE_CORE_H
#define BACKSEAT_PEOPLE_CORE_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const int BSP_PEOPLE = 8;            // people at most
static const int BSP_FILES = 400;           // files remembered per person
static const int BSP_LIST = 60;             // My list per person
static const int BSP_LIST_ROOM = BSP_LIST + 40;   // with entries taken off but not yet logged as such
static const size_t BSP_PATH = 512;         // bytes in a path or title key
static const int BSP_LEVELS = 4;             // 0 little kids, 1 kids, 2 everyone, 3 admin
static const int BSP_NAME_CHARS = 14;
static const size_t BSP_NAME_BYTES = 56;
static const uint8_t BSP_WATCHING = 0, BSP_WATCHED = 1, BSP_FORGOTTEN = 2;

static const size_t BSP_SECTOR = 4096;      // the flash's erase size
static const size_t BSP_CHUNK = 1024;       // most bytes per write

enum BspResult { BSP_OK = 200, BSP_BAD = 400, BSP_NOBODY = 404, BSP_FULL = 409, BSP_BUSY = 503 };

// Where the memory comes from: PSRAM on the board, malloc on a desktop.
struct BspMem {
  void *(*get)(size_t);
  void (*put)(void *);
};
static inline BspMem bspHeap() { return BspMem{ malloc, free }; }

// ---- records -----------------------------------------------------------------------

// 12 bytes, then `len` bytes, then padding to 4. The CRC covers all but itself and starts
// from the half's own number, so a record left from the half's previous life never counts.
struct BspRec {
  uint8_t magic, type, who, aux;
  uint16_t len, zero;
  uint32_t crc;
};
static_assert(sizeof(BspRec) == 12, "BspRec is a flash format");
static const uint8_t BSP_MAGIC = 0xB5;
enum BspType : uint8_t {
  BSP_HEAD = 1,     // {format, gen, salt}: the first record of a half
  BSP_DONE = 2,     // {last id, rev, rev of the people}: the snapshot before it is complete
  BSP_PERSON = 3,   // who, {rev, rev of the people, face, level}, name
  BSP_GONE = 4,     // who, {rev}
  BSP_NOTE = 5,     // who, aux = s, {p, d, t, rev}, path
  BSP_PICK = 6,     // who, aux = on, {seq, rev}, key
};
static const uint32_t BSP_FORMAT = 1;

static inline uint32_t bspCrc(uint32_t crc, const void *data, size_t n) {   // CRC-32, 4 bits at a time
  static const uint32_t t[16] = {
    0x00000000, 0x1db71064, 0x3b6e20c8, 0x26d930ac, 0x76dc4190, 0x6b6b51f4, 0x4db26158, 0x5005713c,
    0xedb88320, 0xf00f9344, 0xd6d6a3e8, 0xcb61b38c, 0x9b64c2b0, 0x86d3d2d4, 0xa00ae278, 0xbdbdf21c };
  const uint8_t *p = (const uint8_t *)data;
  crc = ~crc;
  while (n--) {
    crc ^= *p++;
    crc = (crc >> 4) ^ t[crc & 15];
    crc = (crc >> 4) ^ t[crc & 15];
  }
  return ~crc;
}
static inline size_t bspRecSize(size_t len) { return (sizeof(BspRec) + len + 3) & ~(size_t)3; }
static inline size_t bspNoteSize(size_t path) { return bspRecSize(16 + path); }
static inline size_t bspPickSize(size_t key) { return bspRecSize(8 + key); }
static inline uint32_t bspRecCrc(uint32_t seed, const uint8_t *rec) {
  BspRec h;
  memcpy(&h, rec, sizeof(h));
  return bspCrc(bspCrc(seed, rec, 8), rec + sizeof(h), h.len);
}
// The record at rec, with `room` bytes left in its sector: its size, or 0 if there is none.
static inline size_t bspRecAt(uint32_t seed, const uint8_t *rec, size_t room, BspRec &h) {
  if (room < sizeof(BspRec)) return 0;
  memcpy(&h, rec, sizeof(h));
  if (h.magic != BSP_MAGIC || h.zero || bspRecSize(h.len) > room || h.crc != bspRecCrc(seed, rec)) return 0;
  return bspRecSize(h.len);
}

// Lays records out for flash: none crosses a sector, the rest of a sector stays 0xFF.
// With no buffer it only counts. The CRCs go in later (bspSeal), outside the lock.
struct BspWriter {
  uint8_t *buf;
  size_t cap, at = 0;
  bool wrap;            // carry on in the next sector, or refuse what doesn't fit
  BspWriter(uint8_t *b, size_t c, bool w) : buf(b), cap(c), wrap(w) {}
  bool put(uint8_t type, uint8_t who, uint8_t aux, const void *head, size_t hn, const char *text = nullptr, size_t tn = 0) {
    const size_t size = bspRecSize(hn + tn);
    size_t to = at;
    if (wrap && to % BSP_SECTOR + size > BSP_SECTOR) to += BSP_SECTOR - to % BSP_SECTOR;
    if (to + size > cap) return false;
    if (buf) {
      memset(buf + at, 0xFF, to + size - at);
      const BspRec h = { BSP_MAGIC, type, who, aux, (uint16_t)(hn + tn), 0, 0 };
      memcpy(buf + to, &h, sizeof(h));
      memcpy(buf + to + sizeof(h), head, hn);
      if (tn) memcpy(buf + to + sizeof(h) + hn, text, tn);
    }
    at = to + size;
    return true;
  }
};
static inline void bspSeal(uint8_t *buf, size_t n, uint32_t seed) {
  for (size_t at = 0; at + sizeof(BspRec) <= n;) {
    BspRec h;
    memcpy(&h, buf + at, sizeof(h));
    if (h.magic != BSP_MAGIC) { at += BSP_SECTOR - at % BSP_SECTOR; continue; }   // the end of a sector
    h.crc = bspRecCrc(seed, buf + at);
    memcpy(buf + at, &h, sizeof(h));
    at += bspRecSize(h.len);
  }
}

// ---- text --------------------------------------------------------------------------

// The well-formed UTF-8 character at s: its length in bytes, or 0.
static inline int bspUtf8(const char *s, size_t n) {
  const uint8_t *p = (const uint8_t *)s;
  if (!n) return 0;
  if (p[0] < 0x80) return 1;
  const int k = p[0] >= 0xC2 && p[0] <= 0xDF ? 2 : (p[0] >> 4) == 0xE ? 3 : p[0] >= 0xF0 && p[0] <= 0xF4 ? 4 : 0;
  if (!k || n < (size_t)k) return 0;
  for (int i = 1; i < k; i++) if ((p[i] & 0xC0) != 0x80) return 0;
  if ((p[0] == 0xE0 && p[1] < 0xA0) || (p[0] == 0xED && p[1] > 0x9F) ||      // overlong, surrogates
      (p[0] == 0xF0 && p[1] < 0x90) || (p[0] == 0xF4 && p[1] > 0x8F)) return 0;
  return k;
}

// A name as typed: control characters go, outer spaces go. False if nothing is left, or
// more than 14 characters or 56 bytes are, or it isn't UTF-8. out: BSP_NAME_BYTES + 1.
static inline bool bspCleanName(const char *in, size_t n, char *out) {
  size_t o = 0, end = 0;
  int chars = 0;
  for (size_t i = 0; i < n;) {
    const int k = bspUtf8(in + i, n - i);
    if (!k) return false;
    const uint8_t c = (uint8_t)in[i];
    const bool control = c < 0x20 || c == 0x7F || (c == 0xC2 && (uint8_t)in[i + 1] < 0xA0);
    if (control || (c == ' ' && !o)) { i += k; continue; }
    if (c != ' ' && chars >= BSP_NAME_CHARS) return false;
    if (o + (size_t)k <= BSP_NAME_BYTES) memcpy(out + o, in + i, k);
    else if (c != ' ') return false;
    else { i += k; continue; }
    o += k; chars++; i += k;
    if (c != ' ') end = o;
  }
  out[end] = 0;
  return end > 0;
}

// A path or key: starts with '/', at most 512 bytes, UTF-8. Nothing else is assumed of it.
static inline bool bspPathOk(const char *f, size_t n) {
  if (!f || n < 2 || n > BSP_PATH || f[0] != '/') return false;
  for (size_t i = 0; i < n;) {
    const int k = bspUtf8(f + i, n - i);
    if (!k) return false;
    i += k;
  }
  return true;
}

// JSON into a buffer, or only its length without one.
struct BspJson {
  char *buf;
  size_t cap, at = 0;
  BspJson(char *b = nullptr, size_t c = 0) : buf(b), cap(c) {}
  void raw(const char *s, size_t n) { if (buf && at + n <= cap) memcpy(buf + at, s, n); at += n; }
  void raw(const char *s) { raw(s, strlen(s)); }
  void num(uint32_t v) { char t[12]; raw(t, (size_t)snprintf(t, sizeof(t), "%lu", (unsigned long)v)); }
  void text(const char *s, size_t n) {
    raw("\"", 1);
    size_t from = 0;
    for (size_t i = 0; i < n; i++) {
      const uint8_t c = (uint8_t)s[i];
      if (c >= 0x20 && c != '"' && c != '\\' && c != 0x7F) continue;
      raw(s + from, i - from);
      from = i + 1;
      char e[8];
      if (c == '"' || c == '\\') { e[0] = '\\'; e[1] = (char)c; raw(e, 2); }
      else raw(e, (size_t)snprintf(e, sizeof(e), "\\u%04x", c));
    }
    raw(s + from, n - from);
    raw("\"", 1);
  }
};

// ---- the state -----------------------------------------------------------------------

// What a change still has to reach: the live half's journal, and the snapshot being made.
static const uint8_t BSP_TO_LOG = 1, BSP_TO_SNAP = 2, BSP_CHANGED = 3;
static const uint8_t BSP_CROWDED = 4;      // a list entry that made way for a newer one, not taken off by hand

struct BspItem {
  char *f;
  uint32_t hash, p, d, t;
  uint16_t len;
  uint8_t s, dirty;
};
struct BspPick {
  char *f;
  uint32_t hash, seq;      // a higher seq is newer
  uint16_t len;
  uint8_t on, dirty;       // off: taken off, kept until that is in flash
};
struct BspPerson {
  uint8_t id, face, level, dirty;   // id 0: a free place
  char name[BSP_NAME_BYTES + 1];
  uint32_t rev, order, seq;
  BspItem *items;
  int nItems;
  size_t itemBytes;
  BspPick *picks;
  int nPicks;
};

struct BspNote {                    // one item of POST /api/progress
  const char *f;
  size_t len;
  uint32_t p, d, t;
  uint8_t s;
};

class BspState {
public:
  explicit BspState(BspMem m = bspHeap()) : mem(m) { memset(ppl, 0, sizeof(ppl)); }
  ~BspState() { clear(); }
  BspState(const BspState &) = delete;
  BspState &operator=(const BspState &) = delete;

  // Room in flash per person, from the size of a half (BspLog::begin). With 1 MB halves:
  // 68 KB of places (400 files with paths up to about 146 bytes on average) and 15 KB of
  // list (60 titles up to about 240). Past it the oldest goes, as past 400 and 60.
  void setRoom(size_t half) {
    const size_t each = half / 32 * 21 / BSP_PEOPLE;
    listRoom = each / 16 * 3;
    itemRoom = each - listRoom;
  }

  void clear() {
    for (BspPerson &p : ppl) drop(p);
    memset(goneLog, 0, sizeof(goneLog));
    memset(goneSnap, 0, sizeof(goneSnap));
    rev = peopleRev = 0;
    lastId = 0;
    lastOrder = 0;
    changed = false;
  }

  int count() const { int n = 0; for (const BspPerson &p : ppl) n += p.id != 0; return n; }
  bool pending() const { return changed; }
  uint32_t revision() const { return rev; }
  // After a restart: changes that never reached flash used up some numbers. Skip past them,
  // so a phone never sees one number stand for two states.
  void skipRevs(uint32_t n) { rev += n; }

  // POST /api/people. id 0 adds; outId is who was saved.
  BspResult save(int id, const char *cleanName, int face, int level, int &outId) {
    if (id < 0 || id > 255 || face < 0 || face > 7 || level < 0 || level >= BSP_LEVELS) return BSP_BAD;
    BspPerson *p = nullptr;
    if (id) {
      p = find((uint8_t)id);
      if (!p) return BSP_NOBODY;
      outId = id;
      if (p->face == face && p->level == level && !strcmp(p->name, cleanName)) return BSP_OK;
    } else {
      if (count() >= BSP_PEOPLE) return BSP_FULL;
      p = add(freeId());
      if (!p) return BSP_BUSY;
      outId = p->id;
    }
    snprintf(p->name, sizeof(p->name), "%s", cleanName);
    p->face = (uint8_t)face;
    p->level = (uint8_t)level;
    p->dirty = BSP_CHANGED;
    p->rev = peopleRev = ++rev;
    changed = true;
    return BSP_OK;
  }

  BspResult remove(int id) {
    BspPerson *p = id >= 1 && id <= 255 ? find((uint8_t)id) : nullptr;
    if (!p) return BSP_NOBODY;
    drop(*p);
    goneLog[id >> 3] |= (uint8_t)(1 << (id & 7));
    goneSnap[id >> 3] |= (uint8_t)(1 << (id & 7));
    peopleRev = ++rev;
    changed = true;
    return BSP_OK;
  }

  // POST /api/progress, already checked. The newest t wins per file; forgetting is an entry
  // of its own (s 2), so a phone that was away can't bring a file back with an older one.
  BspResult note(int who, const BspNote *n, int count_, uint32_t &outRev) {
    BspPerson *p = find((uint8_t)who);
    if (!p) return BSP_NOBODY;
    bool any = false;
    BspResult r = BSP_OK;
    for (int i = 0; i < count_ && r == BSP_OK; i++) {
      const int did = setItem(*p, n[i], BSP_CHANGED);
      if (did < 0) r = BSP_BUSY;
      any = any || did > 0;
    }
    if (any) { p->rev = ++rev; changed = true; }
    outRev = p->rev;
    return r;
  }

  // POST /api/list. Adding what is there already changes nothing, so a repeat is harmless.
  BspResult pick(int who, const char *f, size_t len, bool on, uint32_t &outRev) {
    BspPerson *p = find((uint8_t)who);
    if (!p) return BSP_NOBODY;
    BspPick *k = findPick(*p, f, len);
    if (k ? (bool)k->on != on : on) {
      if (!k && !(k = addPick(*p, f, len))) return BSP_BUSY;
      k->on = on;
      if (on) k->seq = ++p->seq;
      k->dirty = BSP_CHANGED;
      for (BspPick *old; (old = trimPick(*p)) != nullptr;) { old->on = 0; old->dirty = BSP_CHANGED | BSP_CROWDED; }
      p->rev = ++rev;
      changed = true;
    }
    outRev = p->rev;
    return BSP_OK;
  }

  BspPerson *find(uint8_t id) {
    if (id) for (BspPerson &p : ppl) if (p.id == id) return &p;
    return nullptr;
  }

  // ---- replies
  void peopleJson(BspJson &j, int savedId = 0) const {
    j.raw("{\"rev\":"); j.num(peopleRev);
    if (savedId) { j.raw(",\"id\":"); j.num((uint32_t)savedId); }
    j.raw(",\"people\":[");
    uint32_t after = 0;
    for (int n = 0;; n++) {                          // in the order they were added
      const BspPerson *next = nullptr;
      for (const BspPerson &p : ppl) if (p.id && p.order > after && (!next || p.order < next->order)) next = &p;
      if (!next) break;
      after = next->order;
      j.raw(n ? ",{\"id\":" : "{\"id\":"); j.num(next->id);
      j.raw(",\"name\":"); j.text(next->name, strlen(next->name));
      j.raw(",\"face\":"); j.num(next->face);
      j.raw(",\"level\":"); j.num(next->level);
      j.raw("}");
    }
    j.raw("]}");
  }
  // Newest first, forgotten ones left out. Sorts the person's items in place.
  void progressJson(BspJson &j, BspPerson &p) {
    if (p.nItems > 1) qsort(p.items, (size_t)p.nItems, sizeof(BspItem), newer);
    j.raw("{\"rev\":"); j.num(p.rev);
    j.raw(",\"items\":[");
    bool first = true;
    for (int i = 0; i < p.nItems; i++) {
      const BspItem &it = p.items[i];
      if (it.s == BSP_FORGOTTEN) continue;
      j.raw(first ? "{\"f\":" : ",{\"f\":"); first = false;
      j.text(it.f, it.len);
      j.raw(",\"p\":"); j.num(it.p);
      j.raw(",\"d\":"); j.num(it.d);
      j.raw(",\"s\":"); j.num(it.s);
      j.raw(",\"t\":"); j.num(it.t);
      j.raw("}");
    }
    j.raw("],\"list\":");
    picks(j, p);
    j.raw("}");
  }
  void listJson(BspJson &j, const BspPerson &p) const {
    j.raw("{\"rev\":"); j.num(p.rev);
    j.raw(",\"list\":");
    picks(j, p);
    j.raw("}");
  }

  // ---- for the log
  // Everything, as one image: HEAD, the snapshot, no DONE. Marks nothing as written.
  bool image(BspWriter &w, uint32_t gen, uint32_t salt) const {
    const uint32_t head[3] = { BSP_FORMAT, gen, salt };
    bool ok = w.put(BSP_HEAD, 0, 0, head, sizeof(head));
    uint32_t after = 0;
    for (;;) {
      const BspPerson *p = nullptr;
      for (const BspPerson &q : ppl) if (q.id && q.order > after && (!p || q.order < p->order)) p = &q;
      if (!p) break;
      after = p->order;
      ok = ok && putPerson(w, *p);
      for (int i = 0; i < p->nItems; i++) ok = ok && putItem(w, *p, p->items[i]);
      for (int i = 0; i < p->nPicks; i++) if (p->picks[i].on) ok = ok && putPick(w, *p, p->picks[i]);
    }
    return ok;
  }
  bool putDone(BspWriter &w) const {
    const uint32_t d[3] = { lastId, rev, peopleRev };
    return w.put(BSP_DONE, 0, 0, d, sizeof(d));
  }
  // An image was just made: nothing still has to reach that snapshot.
  void imaged() {
    memset(goneSnap, 0, sizeof(goneSnap));
    for (BspPerson &p : ppl) {
      if (!p.id) continue;
      p.dirty &= (uint8_t)~BSP_TO_SNAP;
      for (int i = 0; i < p.nItems; i++) p.items[i].dirty &= (uint8_t)~BSP_TO_SNAP;
      for (int i = 0; i < p.nPicks;) {
        p.picks[i].dirty &= (uint8_t)~BSP_TO_SNAP;
        if (!p.picks[i].on && !(p.picks[i].dirty & BSP_CHANGED)) dropPick(p, i);
        else i++;
      }
    }
  }
  // What has changed since `why` was last settled, as many records as fit. True if that was
  // all of it. `settles`: the marks that being written here takes off.
  bool gather(BspWriter &w, uint8_t why, uint8_t settles) {
    uint8_t *bits = why == BSP_TO_LOG ? goneLog : goneSnap;
    for (int id = 1; id < 256; id++) {
      const uint8_t bit = (uint8_t)(1 << (id & 7));
      if (!(bits[id >> 3] & bit)) continue;
      if (!w.put(BSP_GONE, (uint8_t)id, 0, &peopleRev, 4)) return false;
      if (settles & BSP_TO_LOG) goneLog[id >> 3] &= (uint8_t)~bit;
      if (settles & BSP_TO_SNAP) goneSnap[id >> 3] &= (uint8_t)~bit;
    }
    for (BspPerson &p : ppl) {
      if (!p.id || !(p.dirty & why)) continue;
      if (!putPerson(w, p)) return false;
      p.dirty &= (uint8_t)~settles;
    }
    for (BspPerson &p : ppl) {
      if (!p.id) continue;
      for (int i = 0; i < p.nItems; i++) {
        if (!(p.items[i].dirty & why)) continue;
        if (!putItem(w, p, p.items[i])) return false;
        p.items[i].dirty &= (uint8_t)~settles;
      }
      // Taken off by hand, then put on, then crowded out: cut anywhere between, and a list
      // left one over loses its oldest at the next start (tidy), which is the right one.
      for (int turn = 0; turn < 3; turn++) {
        for (int i = 0; i < p.nPicks;) {
          BspPick &k = p.picks[i];
          if ((k.dirty & why) && turn == (k.on ? 1 : k.dirty & BSP_CROWDED ? 2 : 0)) {
            if (!putPick(w, p, k)) return false;
            k.dirty &= (uint8_t)~settles;
          }
          if (!k.on && !(k.dirty & BSP_CHANGED)) dropPick(p, i);
          else i++;
        }
      }
    }
    if (why == BSP_TO_LOG) changed = false;
    return true;
  }
  // A write failed: what it carried is only in memory, so the next snapshot is owed.
  void owe() { changed = true; }
  // After a load: power may have gone between an entry going on a full list and the record
  // that takes the oldest off.
  void tidy() {
    for (BspPerson &p : ppl)
      for (BspPick *old; p.id && (old = trimPick(p)) != nullptr; changed = true) { old->on = 0; old->dirty = BSP_CHANGED | BSP_CROWDED; }
  }

  // One record back from flash. False only when memory ran out.
  bool replay(const BspRec &h, const uint8_t *body) {
    uint32_t v[4] = { 0, 0, 0, 0 };
    const auto head = [&](size_t n) { if (h.len < n) return false; memcpy(v, body, n); return true; };
    const auto seen = [&](uint32_t r) { if (r > rev) rev = r; };
    switch (h.type) {
      case BSP_DONE:
        if (head(12)) { lastId = (uint8_t)v[0]; seen(v[1]); peopleRev = v[2]; }
        return true;
      case BSP_PERSON: {
        if (h.len < 11 || h.len > 10 + BSP_NAME_BYTES || !h.who) return true;
        BspPerson *p = find(h.who);
        if (!p && !(p = add(h.who))) return count() >= BSP_PEOPLE;
        memcpy(v, body, 8);
        p->face = body[8] & 7;
        p->level = body[9] < BSP_LEVELS ? body[9] : 0;
        memcpy(p->name, body + 10, (size_t)h.len - 10);
        p->name[h.len - 10] = 0;
        seen(v[0]);
        if (v[0] > p->rev) p->rev = v[0];
        if (v[1] > peopleRev) peopleRev = v[1];
        return true;
      }
      case BSP_GONE:
        if (BspPerson *p = find(h.who)) drop(*p);
        if (head(4)) { seen(v[0]); if (v[0] > peopleRev) peopleRev = v[0]; }
        return true;
      case BSP_NOTE: {
        BspPerson *p = find(h.who);
        if (!p || !head(16)) return true;
        const BspNote n = { (const char *)body + 16, (size_t)h.len - 16, v[0], v[1], v[2], h.aux };
        if (h.aux > BSP_FORGOTTEN || !bspPathOk(n.f, n.len)) return true;
        seen(v[3]);
        if (v[3] > p->rev) p->rev = v[3];
        return setItem(*p, n, 0) >= 0;
      }
      case BSP_PICK: {
        BspPerson *p = find(h.who);
        if (!p || !head(8)) return true;
        const char *f = (const char *)body + 8;
        const size_t len = (size_t)h.len - 8;
        if (!bspPathOk(f, len)) return true;
        seen(v[1]);
        if (v[1] > p->rev) p->rev = v[1];
        if (v[0] > p->seq) p->seq = v[0];
        BspPick *k = findPick(*p, f, len);
        if (!h.aux) { if (k) dropPick(*p, (int)(k - p->picks)); return true; }
        if (!k && !(k = addPick(*p, f, len))) return p->nPicks >= BSP_LIST_ROOM;
        k->on = 1;
        k->seq = v[0];
        k->dirty = 0;
        return true;
      }
      default: return true;                    // from a later firmware
    }
  }

private:
  BspMem mem;
  BspPerson ppl[BSP_PEOPLE];
  uint8_t goneLog[32] = {}, goneSnap[32] = {};
  uint32_t rev = 0, peopleRev = 0, lastOrder = 0;
  uint8_t lastId = 0;
  bool changed = false;
  size_t itemRoom = 64 * 1024, listRoom = 16 * 1024;

  static uint32_t hashOf(const char *f, size_t n) { return bspCrc(0, f, n); }
  static int newer(const void *a, const void *b) {
    const BspItem *x = (const BspItem *)a, *y = (const BspItem *)b;
    if (x->t != y->t) return x->t > y->t ? -1 : 1;
    return x->hash > y->hash ? -1 : x->hash < y->hash;
  }
  char *copy(const char *f, size_t n) {
    char *c = (char *)mem.get(n + 1);
    if (c) { memcpy(c, f, n); c[n] = 0; }
    return c;
  }
  void drop(BspPerson &p) {
    for (int i = 0; i < p.nItems; i++) mem.put(p.items[i].f);
    for (int i = 0; i < p.nPicks; i++) mem.put(p.picks[i].f);
    if (p.items) mem.put(p.items);
    if (p.picks) mem.put(p.picks);
    memset(&p, 0, sizeof(p));
  }
  // Ids go round, so a phone still holding a removed person's id doesn't become someone new.
  uint8_t freeId() {
    for (int i = 0; i < 255; i++) {
      const uint8_t id = (uint8_t)((lastId + i) % 255 + 1);
      if (!find(id)) return id;
    }
    return 0;
  }
  BspPerson *add(uint8_t id) {
    for (BspPerson &p : ppl) {
      if (p.id) continue;
      p.items = (BspItem *)mem.get(sizeof(BspItem) * (BSP_FILES + 1));   // one over, then the oldest goes
      p.picks = (BspPick *)mem.get(sizeof(BspPick) * BSP_LIST_ROOM);
      if (!p.items || !p.picks) { drop(p); return nullptr; }
      p.id = lastId = id;
      p.order = ++lastOrder;
      return &p;
    }
    return nullptr;
  }

  // 1 changed, 0 nothing to do, -1 out of memory. Which files stay is decided by t alone
  // (then the hash), never by the order they came in, so replaying the log gives the same.
  int setItem(BspPerson &p, const BspNote &n, uint8_t mark) {
    const uint32_t hash = hashOf(n.f, n.len);
    BspItem *it = nullptr;
    for (int i = 0; i < p.nItems && !it; i++) {
      BspItem &x = p.items[i];
      if (x.hash == hash && x.len == n.len && !memcmp(x.f, n.f, n.len)) it = &x;
    }
    if (it) {
      if (n.t < it->t) return 0;
      if (n.t == it->t && n.p == it->p && n.d == it->d && n.s == it->s) return 0;
    } else {
      char *f = copy(n.f, n.len);
      if (!f) return -1;
      it = &p.items[p.nItems++];
      memset(it, 0, sizeof(*it));
      it->f = f;
      it->hash = hash;
      it->len = (uint16_t)n.len;
      p.itemBytes += bspNoteSize(n.len);
    }
    it->p = n.p; it->d = n.d; it->t = n.t; it->s = n.s;
    it->dirty |= mark;
    int kept = 1;
    while (p.nItems > BSP_FILES || p.itemBytes > itemRoom) {
      int old = 0;
      for (int i = 1; i < p.nItems; i++) if (newer(&p.items[i], &p.items[old]) > 0) old = i;
      if (p.items[old].hash == hash && p.items[old].len == n.len) kept = 0;
      p.itemBytes -= bspNoteSize(p.items[old].len);
      mem.put(p.items[old].f);
      p.items[old] = p.items[--p.nItems];
    }
    return kept;
  }

  BspPick *findPick(BspPerson &p, const char *f, size_t len) {
    const uint32_t hash = hashOf(f, len);
    for (int i = 0; i < p.nPicks; i++) {
      BspPick &k = p.picks[i];
      if (k.hash == hash && k.len == len && !memcmp(k.f, f, len)) return &k;
    }
    return nullptr;
  }
  BspPick *addPick(BspPerson &p, const char *f, size_t len) {
    if (p.nPicks >= BSP_LIST_ROOM) return nullptr;
    char *c = copy(f, len);
    if (!c) return nullptr;
    BspPick &k = p.picks[p.nPicks++];
    memset(&k, 0, sizeof(k));
    k.f = c;
    k.hash = hashOf(f, len);
    k.len = (uint16_t)len;
    return &k;
  }
  void dropPick(BspPerson &p, int i) {
    mem.put(p.picks[i].f);
    p.picks[i] = p.picks[--p.nPicks];
  }
  // the oldest entry if the list is over its limits
  BspPick *trimPick(BspPerson &p) {
    int n = 0;
    size_t bytes = 0;
    BspPick *old = nullptr;
    for (int i = 0; i < p.nPicks; i++) {
      BspPick &k = p.picks[i];
      if (!k.on) continue;
      n++;
      bytes += bspPickSize(k.len);
      if (!old || k.seq < old->seq) old = &k;
    }
    return n > BSP_LIST || (n > 1 && bytes > listRoom) ? old : nullptr;
  }
  void picks(BspJson &j, const BspPerson &p) const {
    j.raw("[");
    uint32_t below = 0xFFFFFFFFu;
    for (int n = 0;; n++) {
      const BspPick *k = nullptr;
      for (int i = 0; i < p.nPicks; i++) {
        const BspPick &x = p.picks[i];
        if (x.on && x.seq < below && (!k || x.seq > k->seq)) k = &x;
      }
      if (!k) break;
      below = k->seq;
      if (n) j.raw(",");
      j.text(k->f, k->len);
    }
    j.raw("]");
  }

  bool putPerson(BspWriter &w, const BspPerson &p) const {
    uint8_t h[10];
    memcpy(h, &p.rev, 4);
    memcpy(h + 4, &peopleRev, 4);
    h[8] = p.face;
    h[9] = p.level;
    return w.put(BSP_PERSON, p.id, 0, h, sizeof(h), p.name, strlen(p.name));
  }
  static bool putItem(BspWriter &w, const BspPerson &p, const BspItem &it) {
    const uint32_t h[4] = { it.p, it.d, it.t, p.rev };
    return w.put(BSP_NOTE, p.id, it.s, h, sizeof(h), it.f, it.len);
  }
  static bool putPick(BspWriter &w, const BspPerson &p, const BspPick &k) {
    const uint32_t h[2] = { k.seq, p.rev };
    return w.put(BSP_PICK, p.id, k.on, h, sizeof(h), k.f, k.len);
  }
};

// ---- the log in flash ------------------------------------------------------------------

// Flash: size(), read(at, buf, n), write(at, buf, n), erase(at) (one sector), each true if
// it worked, and random(). Lock: take(), give(), around every touch of the state; it is
// never held over a flash operation. Only one task may call step().
template <class Flash, class Lock>
class BspLog {
public:
  BspLog(Flash &f, Lock &l, BspState &s, BspMem m = bspHeap()) : fl(f), lock(l), st(s), mem(m) {}
  ~BspLog() { if (buf) mem.put(buf); if (img) mem.put(img); }
  BspLog(const BspLog &) = delete;
  BspLog &operator=(const BspLog &) = delete;

  // Read back what flash holds. Writes and erases nothing: a blank partition, or one full
  // of something else, simply holds nobody. False: too small, unreadable or no memory.
  bool begin() {
    sectors = (int)(fl.size() / 2 / BSP_SECTOR);
    if (sectors < 8) return false;
    spare = sectors / 16 > 2 ? sectors / 16 : 2;
    buf = (uint8_t *)mem.get(2 * BSP_SECTOR);
    if (!buf) return false;
    st.setRoom((size_t)sectors * BSP_SECTOR);
    uint32_t gens[2] = { 0, 0 }, seeds[2] = { 0, 0 };
    for (int h = 0; h < 2; h++) if (!readHead(h, gens[h], seeds[h])) return false;
    const int first = gens[1] > gens[0] ? 1 : 0;
    gen = gens[first];                       // the next snapshot goes above both, finished or not
    for (int k = 0; k < 2; k++) {
      const int h = k ? 1 - first : first;
      if (!gens[h]) continue;
      bool done = false;
      int last = 0;
      st.clear();
      if (!load(h, seeds[h], done, last)) return false;
      if (!done) continue;
      half = h;
      seed = seeds[h];
      sec = last + 1;
      off = 0;
      fresh = false;
      st.tidy();
      return true;
    }
    st.clear();
    return true;                             // half stays -1: the first change makes a snapshot
  }

  bool working() const { return outLen || img; }      // part way through a write or a snapshot
  bool idle() const { return !outLen && !img && !st.pending(); }
  // Every change so far would survive the power going now.
  bool saved() const { return !outLen && !st.pending() && !risk; }
  // Writes keep failing. The state is still right in memory.
  bool broken() const { return fails >= 4; }
  void retry() { fails = 0; }
  uint32_t snapshots() const { return nSnaps; }
  int liveSectors() const { return half < 0 ? 0 : sec; }

  // At most one erase, or one write of up to 1 KB with its read-back, or some memory work.
  // mayErase false: not now, an erase stops the whole chip for about 50 ms. True if it did
  // something, false if there is nothing to do (or only an erase that has to wait).
  bool step(bool mayErase = true) {
    erased = false;
    if (outLen) return out(mayErase);
    const bool full = half < 0 || sec >= sectors;
    // Once DONE is on its way a change waits for the new half: the old one is about to stop counting.
    if (!full && !risk && !(img && imgDone) && st.pending()) {
      lock.take();
      BspWriter w(buf, BSP_SECTOR - off, false);
      const bool all = st.gather(w, BSP_TO_LOG, img ? BSP_TO_LOG : BSP_CHANGED);
      outLen = w.at;
      lock.give();
      if (!all && !outLen) { sec++; off = 0; fresh = false; }   // no room left in this sector
      if (outLen) bspSeal(buf, outLen, seed);
      return true;
    }
    if (img) return snap(mayErase);
    if (owed || (half < 0 ? st.pending() : sec >= sectors - spare)) return startSnap();
    return false;
  }
  bool didErase() const { return erased; }

private:
  Flash &fl;
  Lock &lock;
  BspState &st;
  BspMem mem;
  int sectors = 0, spare = 0;
  uint8_t *buf = nullptr;       // one sector of records on their way out, one to read back into
  // the live half: where the next record goes, and whether that sector is erased for it
  int half = -1, sec = 0;
  size_t off = 0, outLen = 0, outDone = 0;
  bool fresh = false, owed = false, risk = false, erased = false;   // risk: until the owed snapshot is in
  uint32_t gen = 0, seed = 0, nSnaps = 0;
  int fails = 0;
  // the snapshot being written into the other half
  uint8_t *img = nullptr;
  size_t imgLen = 0, imgBase = 0, imgAt = 0;
  bool imgFresh = false, imgDone = false;
  uint32_t imgSeed = 0;

  size_t base(int h) const { return (size_t)h * (size_t)sectors * BSP_SECTOR; }
  static uint32_t seedOf(uint32_t g, uint32_t salt) { return bspCrc(g, &salt, 4); }

  bool readHead(int h, uint32_t &g, uint32_t &sd) {
    if (!fl.read(base(h), buf, 64)) return false;
    BspRec r;
    uint32_t v[3];
    if (!bspRecAt(0, buf, 64, r) || r.type != BSP_HEAD || r.len != sizeof(v)) return true;
    memcpy(v, buf + sizeof(r), sizeof(v));
    if (v[0] != BSP_FORMAT) return true;
    g = v[1];
    sd = seedOf(v[1], v[2]);
    return true;
  }
  // Every record of a half, sector by sector. A record that fails ends its sector, not the
  // half: after a power cut the log went on in the next one.
  bool load(int h, uint32_t sd, bool &done, int &last) {
    for (int s = 0; s < sectors; s++) {
      const size_t at = base(h) + (size_t)s * BSP_SECTOR;
      if (!fl.read(at, buf, sizeof(BspRec))) return false;
      if (buf[0] != BSP_MAGIC) continue;
      if (!fl.read(at, buf, BSP_SECTOR)) return false;
      size_t o = 0, n;
      BspRec r;
      if (s == 0) o = bspRecAt(0, buf, BSP_SECTOR, r);
      while (o < BSP_SECTOR && (n = bspRecAt(sd, buf + o, BSP_SECTOR - o, r)) != 0) {
        if (r.type == BSP_DONE) done = true;
        if (!st.replay(r, buf + o + sizeof(r))) return false;
        last = s;
        o += n;
      }
    }
    return true;
  }

  // A flash operation failed. What it carried is only in memory now, so a snapshot of
  // everything is owed. Until that is in, nothing more goes into the journal: a record after
  // a missing one would tell a wrong story, and a DONE that failed may yet turn out readable.
  bool fail() {
    fails++;
    if (outLen) { sec++; off = 0; fresh = false; }
    outLen = outDone = 0;
    if (img) { mem.put(img); img = nullptr; }
    owed = risk = true;
    lock.take();
    st.owe();
    lock.give();
    return true;
  }
  bool eraseAt(size_t at) { erased = true; return fl.erase(at); }
  bool writeAt(size_t at, const uint8_t *from, size_t n) {
    if (!fl.write(at, from, n)) return false;
    uint8_t *back = buf + BSP_SECTOR;
    return fl.read(at, back, n) && !memcmp(back, from, n);
  }
  static size_t piece(size_t left) { return left < BSP_CHUNK ? left : BSP_CHUNK; }

  // the journal
  bool out(bool mayErase) {
    const size_t at = base(half) + (size_t)sec * BSP_SECTOR;
    if (!fresh) {
      if (!mayErase) return false;
      if (!eraseAt(at)) return fail();
      fresh = true;
      return true;
    }
    const size_t n = piece(outLen - outDone);
    if (!writeAt(at + off + outDone, buf + outDone, n)) return fail();
    outDone += n;
    if (outDone < outLen) return true;
    off += outLen;
    outLen = outDone = 0;
    fails = 0;
    return true;
  }

  bool startSnap() {
    const uint32_t salt = fl.random();
    lock.take();
    BspWriter count(nullptr, (size_t)-1 / 2, true);
    st.image(count, 0, 0);
    // at least one sector: the buffer also carries what changes while this is being written
    const size_t cap = (count.at / BSP_SECTOR + 1) * BSP_SECTOR;
    img = cap + BSP_SECTOR <= (size_t)(sectors - spare) * BSP_SECTOR ? (uint8_t *)mem.get(cap) : nullptr;
    if (img) {
      gen++;
      BspWriter w(img, cap, true);
      st.image(w, gen, salt);
      imgLen = w.at;
      st.imaged();
    }
    lock.give();
    if (!img) return fail();
    imgSeed = seedOf(gen, salt);
    bspSeal(img, imgLen, imgSeed);
    BspRec h;                                // HEAD is read before its number is known
    memcpy(&h, img, sizeof(h));
    h.crc = bspRecCrc(0, img);
    memcpy(img, &h, sizeof(h));
    imgAt = imgBase = 0;
    imgFresh = imgDone = false;
    owed = false;
    return true;
  }

  // The image, then what changed meanwhile, then DONE on its own. imgAt is the place in the
  // half; img holds the part [imgBase, imgLen) of it.
  bool snap(bool mayErase) {
    const size_t at = base(1 - (half < 0 ? 1 : half));
    if (imgAt < imgLen) {
      const size_t in = imgAt % BSP_SECTOR;
      if (!in && !imgFresh) {
        if (!mayErase) return false;
        if (!eraseAt(at + imgAt)) return fail();
        imgFresh = true;
        return true;
      }
      size_t n = piece(imgLen - imgAt);
      if (in + n > BSP_SECTOR) n = BSP_SECTOR - in;
      if (!writeAt(at + imgAt, img + (imgAt - imgBase), n)) return fail();
      imgAt += n;
      if (imgAt % BSP_SECTOR == 0) imgFresh = false;
      if (imgAt == imgLen && imgDone) finish();
      return true;
    }
    // All written so far. Next whatever changed since, or DONE once nothing has.
    const size_t room = BSP_SECTOR - imgAt % BSP_SECTOR;
    if (imgAt + room > (size_t)sectors * BSP_SECTOR) return fail();
    BspWriter w(img, room, false);
    lock.take();
    bool all = st.gather(w, BSP_TO_SNAP, BSP_TO_SNAP);
    if (all && !w.at) imgDone = all = st.putDone(w);
    lock.give();
    if (!w.at) {                             // no room left in this sector
      imgAt = imgLen = imgAt + room;
      imgFresh = false;
      return true;
    }
    bspSeal(img, w.at, imgSeed);
    imgBase = imgAt;
    imgLen = imgAt + w.at;
    return true;
  }
  void finish() {
    half = 1 - (half < 0 ? 1 : half);
    seed = imgSeed;
    sec = (int)(imgAt / BSP_SECTOR);
    off = imgAt % BSP_SECTOR;
    fresh = off != 0;
    mem.put(img);
    img = nullptr;
    nSnaps++;
    risk = false;
    fails = 0;
  }
};

#endif  // BACKSEAT_PEOPLE_CORE_H
