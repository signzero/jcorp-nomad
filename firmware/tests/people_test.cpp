// Desktop test for BackseatPeopleCore.h: the rules of people, progress and My list, and the
// log that keeps them, with the power cut at every single flash operation.
//   g++ -std=c++17 -O1 -g -Wall -Wextra -fsanitize=address,undefined -I../JcorpNomadProject people_test.cpp -o people && ./people
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <random>
#include <set>
#include <string>
#include <vector>
#include "BackseatPeopleCore.h"

#define CHECK(x) do { if (!(x)) { printf("FAILED line %d: %s\n", __LINE__, #x); exit(1); } } while (0)
typedef std::mt19937 Rng;

struct Cut {};

// NOR flash: an erase sets a sector to 1s, a write can only clear bits, and either can be
// torn by the power going, leaving any mix behind.
struct FakeFlash {
  std::vector<uint8_t> mem;
  std::vector<uint32_t> wear;
  Rng rng;
  long ops = 0, cutAt = -1;
  int failOneIn = 0;
  long writes = 0, erases = 0;
  double bytes = 0;
  FakeFlash(size_t n, unsigned seed) : mem(n), wear(n / BSP_SECTOR), rng(seed) {
    for (auto &b : mem) b = (uint8_t)rng();        // what the interface image left there
  }
  size_t size() const { return mem.size(); }
  uint32_t random() { return rng(); }
  bool read(size_t at, void *to, size_t n) { CHECK(at + n <= mem.size()); memcpy(to, &mem[at], n); return true; }
  void tearWrite(size_t at, const uint8_t *from, size_t n) {
    const size_t upTo = rng() % (n + 1);
    const int how = rng() % 3;
    for (size_t i = 0; i < n; i++) {
      if (how == 0 && i >= upTo) break;                                       // in order, byte by byte
      if (how == 1 && ((at + i) / 256) * 256 > at + upTo) break;              // whole pages, then one page of anything
      uint8_t v = from[i];
      if (how == 2 || (how == 1 && (at + i) / 256 == (at + upTo) / 256)) v |= (uint8_t)(rng() & rng());
      mem[at + i] &= v;
    }
  }
  bool write(size_t at, const uint8_t *from, size_t n) {
    CHECK(n && n <= BSP_CHUNK && at + n <= mem.size() && at / BSP_SECTOR == (at + n - 1) / BSP_SECTOR);
    if (ops++ == cutAt) { tearWrite(at, from, n); throw Cut(); }
    if (failOneIn && rng() % failOneIn == 0) { tearWrite(at, from, n); return rng() % 2; }   // may even claim it worked
    for (size_t i = 0; i < n; i++) { CHECK(mem[at + i] == 0xFF); mem[at + i] = from[i]; }
    writes++; bytes += n;
    return true;
  }
  bool erase(size_t at) {
    CHECK(at % BSP_SECTOR == 0 && at < mem.size());
    const bool cut = ops++ == cutAt, bad = failOneIn && rng() % failOneIn == 0;
    const int how = rng() % 3;
    for (size_t i = 0; i < BSP_SECTOR; i++) {
      uint8_t &b = mem[at + i];
      if (!cut && !bad) b = 0xFF;
      else if (how == 1) b |= (uint8_t)rng();
      else if (how == 2) b = rng() % 100 ? 0xFF : (uint8_t)rng();
    }
    if (cut) throw Cut();
    wear[at / BSP_SECTOR]++; erases++;
    return !bad;
  }
};
struct NoLock { bool held = false; void take() { CHECK(!held); held = true; } void give() { CHECK(held); held = false; } };

struct Box {                      // one power-on
  NoLock lock;
  BspState st;
  BspLog<FakeFlash, NoLock> log;
  explicit Box(FakeFlash &f) : log(f, lock, st) { const long before = f.ops; CHECK(log.begin()); CHECK(f.ops == before); }
  void drain(Rng *r = nullptr) { for (int i = 0; i < 100000; i++) if (!log.step(!r || (*r)() % 3 != 0) && log.idle()) return; CHECK(!"never settles"); }
};

static std::string text(BspState &s, bool revs = false) {
  std::string all;
  auto cut = [&](std::string t) { if (!revs) { const size_t a = t.find("\"rev\":"), b = t.find(',', a); t.erase(a, b - a); } all += t + "\n"; };
  { BspJson n; s.peopleJson(n); std::string t(n.at, ' '); BspJson j(&t[0], t.size()); s.peopleJson(j); CHECK(j.at == t.size()); cut(t); }
  for (int id = 1; id < 256; id++) if (BspPerson *p = s.find((uint8_t)id)) {
    BspJson n; s.progressJson(n, *p); std::string t(n.at, ' '); BspJson j(&t[0], t.size()); s.progressJson(j, *p); CHECK(j.at == t.size()); cut(t);
  }
  return all;
}
// what is known about each thing, for when a cut may land between two of several changes
typedef std::map<std::string, std::string> Flat;
static Flat flat(BspState &s) {
  Flat m;
  for (int id = 1; id < 256; id++) if (BspPerson *p = s.find((uint8_t)id)) {
    const std::string who = std::to_string(id) + " ";
    m["person " + who] = std::string(p->name) + "/" + std::to_string(p->face) + "/" + std::to_string(p->level);
    for (int i = 0; i < p->nItems; i++) { auto &k = p->items[i]; m["note " + who + k.f] = std::to_string(k.t) + "/" + std::to_string(k.p) + "/" + std::to_string(k.d) + "/" + std::to_string(k.s); }
    for (int i = 0; i < p->nPicks; i++) if (p->picks[i].on) m["pick " + who + p->picks[i].f] = std::to_string(p->picks[i].seq);
  }
  return m;
}

static std::string path(Rng &r, int kinds, size_t longest) {
  const int k = r() % kinds;
  std::string f = "/Movies/Film " + std::to_string(k) + "/";
  Rng own((unsigned)k * 7 + 1);
  const size_t n = own() % (longest - 40);
  while (f.size() < n) f += "x\xC4\x81";
  return f + ".mp4";
}
static uint32_t now = 1798280000;
// one call of the API, as a phone might make it
static void mutate(BspState &s, Rng &r, int kinds, size_t longest) {
  int ids[BSP_PEOPLE], n = 0, out = 0;
  uint32_t rev;
  for (int id = 1; id < 256; id++) if (s.find((uint8_t)id)) ids[n++] = id;
  const int what = r() % 100;
  if (!n || what < 6) { char name[BSP_NAME_BYTES + 1]; const std::string raw = "Kid " + std::to_string(r() % 50); CHECK(bspCleanName(raw.c_str(), raw.size(), name)); s.save(0, name, r() % 8, r() % 3, out); return; }
  const int who = ids[r() % n];
  if (what < 10) { s.save(who, "Aria", r() % 8, r() % 3, out); return; }
  if (what < 13) { s.remove(who); return; }
  const std::string f = path(r, kinds, longest);
  if (what < 30) { s.pick(who, f.c_str(), f.size(), r() % 3 != 0, rev); return; }
  now += r() % 3;
  const BspNote one = { f.c_str(), f.size(), (uint32_t)(r() % 6000), 6000, now - (r() % 10 ? 0 : 5), (uint8_t)(r() % 12 ? r() % 2 : 2) };
  s.note(who, &one, 1, rev);
}

// ---- the rules
static std::string cleaned(const std::string &in) { char o[BSP_NAME_BYTES + 1]; return bspCleanName(in.data(), in.size(), o) ? std::string(o) : "(no)"; }
static void rules() {
  CHECK(cleaned("Aria") == "Aria");
  CHECK(cleaned("  A\x01 b\t\n ") == "A b");
  CHECK(cleaned("") == "(no)" && cleaned(" \r\n ") == "(no)");
  CHECK(cleaned("Fourteen chars") == "Fourteen chars" && cleaned("Fifteen chars!!") == "(no)");
  CHECK(cleaned("Fourteen chars   ") == "Fourteen chars");
  std::string parrots; for (int i = 0; i < 14; i++) parrots += "\xF0\x9F\xA6\x9C";
  CHECK(cleaned(parrots) == parrots && cleaned(parrots + " ") == parrots && cleaned(parrots + " x") == "(no)");
  CHECK(cleaned("a\xC3") == "(no)" && cleaned("\xC0\x80") == "(no)" && cleaned("\xED\xA0\x80") == "(no)" && cleaned("\xF5\x80\x80\x80") == "(no)");
  CHECK(cleaned("a\xC2\x85" "b") == "ab");
  CHECK(cleaned(std::string("a\0b", 3)) == "ab");
  CHECK(bspPathOk("/a", 2) && !bspPathOk("/", 1) && !bspPathOk("a/b", 3) && !bspPathOk("/\xFF", 2));
  CHECK(bspPathOk(("/" + std::string(511, 'a')).c_str(), 512) && !bspPathOk(("/" + std::string(512, 'a')).c_str(), 513));

  BspState s;
  int id = 0;
  uint32_t rev;
  CHECK(s.save(0, "A\"\\", 7, 2, id) == BSP_OK && id == 1);
  CHECK(text(s).find("{\"id\":1,\"name\":\"A\\\"\\\\\",\"face\":7,\"level\":2}") != std::string::npos);
  CHECK(s.save(9, "B", 0, 0, id) == BSP_NOBODY && s.save(1, "B", 8, 0, id) == BSP_BAD && s.save(1, "B", 0, 4, id) == BSP_BAD && s.save(1, "B", 0, -1, id) == BSP_BAD);
  for (int i = 0; i < 7; i++) CHECK(s.save(0, "B", 0, 0, id) == BSP_OK);
  CHECK(id == 8 && s.save(0, "B", 0, 0, id) == BSP_FULL);
  CHECK(s.remove(8) == BSP_OK && s.remove(8) == BSP_NOBODY && s.remove(0) == BSP_NOBODY && s.remove(256) == BSP_NOBODY);
  CHECK(s.save(0, "New", 0, 0, id) == BSP_OK && id == 9);              // not 8 again
  for (int i = 0; i < 300; i++) { CHECK(s.remove(id) == BSP_OK && s.save(0, "New", 0, 0, id) == BSP_OK); CHECK(id >= 8 && id <= 255); }

  const std::string f = "/Movies/Say \"hi\"\n (2009).mp4";
  auto put = [&](uint32_t p, uint32_t t, uint8_t st_) { const BspNote n = { f.c_str(), f.size(), p, 5760, t, st_ }; return s.note(1, &n, 1, rev); };
  CHECK(put(100, 50, 0) == BSP_OK);
  const uint32_t r1 = rev;
  CHECK(put(90, 49, 0) == BSP_OK && rev == r1);                         // older: ignored
  CHECK(put(100, 50, 0) == BSP_OK && rev == r1);                        // a repeat: nothing new
  CHECK(put(101, 50, 0) == BSP_OK && rev > r1);
  CHECK(text(s).find("\"f\":\"/Movies/Say \\\"hi\\\"\\u000a (2009).mp4\",\"p\":101,\"d\":5760,\"s\":0,\"t\":50}") != std::string::npos);
  CHECK(put(0, 60, 2) == BSP_OK && put(100, 55, 0) == BSP_OK);
  CHECK(text(s).find("hi") == std::string::npos);                       // forgotten, and stays so
  CHECK(put(5, 61, 0) == BSP_OK && text(s).find("hi") != std::string::npos);
  const BspNote none = { f.c_str(), f.size(), 1, 1, 1, 0 };
  CHECK(s.note(77, &none, 1, rev) == BSP_NOBODY && s.pick(77, "/a", 2, true, rev) == BSP_NOBODY);

  // 400 files: the oldest goes, whatever the order they came in
  std::vector<int> order; for (int i = 0; i < 500; i++) order.push_back(i);
  std::string want;
  for (int round = 0; round < 3; round++) {
    BspState a;
    a.setRoom(1 << 20);
    CHECK(a.save(0, "A", 0, 0, id) == BSP_OK);
    for (int i : order) { const std::string g = "/Movies/" + std::to_string(i) + ".mp4"; const BspNote n = { g.c_str(), g.size(), 1, 2, (uint32_t)(1000 + i / 2), 0 }; a.note(id, &n, 1, rev); }
    CHECK(a.find(1)->nItems == BSP_FILES);
    const std::string got = text(a);
    CHECK(got.find("/99.mp4") == std::string::npos && got.find("/100.mp4") != std::string::npos);
    if (!round) want = got;
    CHECK(flat(a).size() == 401);
    std::shuffle(order.begin(), order.end(), Rng(round));
  }
  // the list: newest first, a repeat keeps its place, 60 at most
  BspState l;
  l.setRoom(1 << 20);
  CHECK(l.save(0, "A", 0, 0, id) == BSP_OK);
  auto pick = [&](const std::string &k, bool on) { return l.pick(1, k.c_str(), k.size(), on, rev); };
  auto list = [&]() { const std::string t = text(l); return t.substr(t.find("\"list\":")); };
  pick("/a", true); pick("/b", true); pick("/a", true);
  CHECK(list() == "\"list\":[\"/b\",\"/a\"]}\n");
  pick("/b", false); pick("/zz", false);
  CHECK(list() == "\"list\":[\"/a\"]}\n");
  pick("/b", true); pick("/a", false); pick("/a", true);
  CHECK(list() == "\"list\":[\"/a\",\"/b\"]}\n");
  for (int i = 0; i < 38; i++) pick("/n" + std::to_string(i), true);
  for (int i = 38; i < 80; i++) { CHECK(pick("/n" + std::to_string(i), true) == BSP_OK); }
  CHECK(list().rfind("\"list\":[\"/n79\",", 0) == 0 && list().find("\"/n19\"") == std::string::npos && list().find("\"/n20\"") != std::string::npos);
}

// ---- power cuts
// Every change is flushed before the next, and the power goes at flash operation `cut`. What
// comes back must be the state before that change or after it, revisions and all; and after
// it once the log said it was saved.
static bool cutRun(unsigned seed, long cut, int changes, size_t size, size_t longest, std::vector<long> &starts) {
  Rng r(seed);
  now = 1798280000;
  FakeFlash flash(size, seed);
  flash.cutAt = cut;
  std::string before, after;
  bool saved = true, wasCut = false;
  {
    Box a(flash);
    before = after = text(a.st, true);
    try {
      for (int i = 0; i < changes; i++) {
        if (cut < 0) starts.push_back(flash.ops);
        const bool close = cut >= 0 && (i + 1 >= changes || starts[i + 1] >= cut);   // the text is the slow part
        if (close) before = text(a.st, true);
        mutate(a.st, r, 30, longest);
        if (close || i + 1 == changes) after = text(a.st, true);
        saved = !a.st.pending();
        for (int k = 0; k < 100000 && (a.log.step() || !a.log.idle()); k++) saved = a.log.saved();
        CHECK(a.log.saved() && a.log.idle());
        saved = true;
      }
      if (cut < 0) starts.push_back(flash.ops);
    } catch (Cut &) { saved = a.log.saved(); wasCut = true; }
  }
  // the restart may be cut short as well, more than once
  flash.cutAt = -1;
  for (int again = 0; again < 3; again++) {
    Box b(flash);
    const std::string got = text(b.st, true);
    if (got != after && (saved || got != before)) {
      size_t d = 0;
      while (d < got.size() && d < after.size() && got[d] == after[d]) d++;
      d = d > 80 ? d - 80 : 0;
      printf("seed %u cut %ld restart %d saved %d\nwanted ...%.200s\ngot    ...%.200s\n", seed, cut, again, saved, after.c_str() + d, got.c_str() + (d < got.size() ? d : 0));
      return false;
    }
    before = after = got;
    b.st.skipRevs(5000);
    try {
      flash.cutAt = again == 2 ? -1 : flash.ops + r() % 8;
      for (int i = 0; i < 4; i++) {
        before = after;
        mutate(b.st, r, 30, longest);
        after = text(b.st, true);
        saved = !b.st.pending();
        for (int k = 0; k < 100000 && (b.log.step() || !b.log.idle()); k++) {}
        saved = true;
      }
    } catch (Cut &) { saved = b.log.saved(); }
    flash.cutAt = -1;
  }
  Box c(flash);
  CHECK(text(c.st, true) == after);
  return wasCut || cut < 0;
}

// Changes keep coming while the log works, erases are held back at random, and the power
// goes anywhere. Each person, place and list entry must be as it was when the log last said
// "saved", or as it was at some moment after.
static void busyRun(unsigned seed, int failOneIn, long &snaps) {
  Rng r(seed);
  now = 1798280000;
  FakeFlash flash(32 * BSP_SECTOR, seed);
  flash.failOneIn = failOneIn;
  Flat sure;
  for (int life = 0; life < 6; life++) {
    Box a(flash);
    const Flat got = flat(a.st);
    std::map<std::string, std::set<std::string>> may;
    auto open = [&](const Flat &m) { for (auto &k : may) if (!m.count(k.first)) k.second.insert("-"); for (auto &k : m) { if (!may.count(k.first)) may[k.first].insert("-"); may[k.first].insert(k.second); } };
    auto shut = [&](const Flat &m) { may.clear(); for (auto &k : m) may[k.first].insert(k.second); };
    if (life == 0) CHECK(got.empty());
    shut(got);
    flash.cutAt = flash.ops + r() % 400;
    try {
      for (int i = 0; i < 3000; i++) {
        if (r() % 4 == 0) { mutate(a.st, r, 60, 200); open(flat(a.st)); }
        a.log.step(r() % 4 == 0);
        if (a.log.saved()) shut(flat(a.st));
      }
    } catch (Cut &) {}
    flash.cutAt = -1;
    snaps += a.log.snapshots();
    Box b(flash);
    const Flat back = flat(b.st);
    for (auto &k : may) {
      const auto it = back.find(k.first);
      const std::string v = it == back.end() ? "-" : it->second;
      if (!k.second.count(v)) { printf("seed %u life %d: %s came back as %s\n", seed, life, k.first.c_str(), v.c_str()); exit(1); }
    }
    for (auto &k : back) if (!may.count(k.first)) { printf("seed %u life %d: %s from nowhere\n", seed, life, k.first.c_str()); exit(1); }
    for (int id = 1; id < 256; id++) if (BspPerson *p = b.st.find((uint8_t)id)) { int on = 0; for (int i = 0; i < p->nPicks; i++) on += p->picks[i].on; CHECK(on <= BSP_LIST); }
  }
}

// Everything at its limits: 8 people, 400 files each, 60 in each list
static void fullHouse() {
  FakeFlash flash(2 << 20, 5);
  std::string want;
  {
    Box a(flash);
    int id;
    uint32_t rev;
    for (int w = 0; w < 8; w++) {
      CHECK(a.st.save(0, "Somebody", w, 1, id) == BSP_OK);
      for (int i = 0; i < 420; i++) {
        std::string f = "/Shows/A Show With Quite A Long Name (2019)/Season 1/A Show With Quite A Long Name S01E" + std::to_string(i) + " An Episode Title.mp4";
        const BspNote n = { f.c_str(), f.size(), 600, 1400, (uint32_t)(1798000000 + i), 1 };
        CHECK(a.st.note(id, &n, 1, rev) == BSP_OK);
        if (i < 70) { f += std::string(80, 'k'); CHECK(a.st.pick(id, f.c_str(), f.size(), true, rev) == BSP_OK); }
        if (i % 20 == 0) a.drain();
      }
      CHECK(a.st.find((uint8_t)id)->nItems == BSP_FILES);
    }
    a.drain();
    want = text(a.st, true);
    printf("full house: %d snapshots, %d of 256 sectors in use, %zu KB of JSON\n", (int)a.log.snapshots(), a.log.liveSectors(), want.size() / 1024);
  }
  Box b(flash);
  CHECK(text(b.st, true) == want);
  // and with the longest paths there can be, it still fits and still turns over
  int id;
  uint32_t rev;
  for (int i = 0; i < 30000; i++) {
    std::string f = "/Movies/" + std::to_string(i % 5000) + std::string(480, 'y');
    const BspNote n = { f.c_str(), f.size(), (uint32_t)i, 9000, (uint32_t)(1799000000 + i), 0 };
    id = b.st.find((uint8_t)(i % 8 + 1))->id;
    CHECK(b.st.note(id, &n, 1, rev) == BSP_OK);
    if (i % 3 == 0) CHECK(b.st.pick(id, f.c_str(), f.size(), true, rev) == BSP_OK);
    if (i % 10 == 0) b.drain();
    CHECK(!b.log.broken());
  }
  b.drain();
  want = text(b.st, true);
  printf("longest paths: %d snapshots, %d of 256 sectors in use\n", (int)b.log.snapshots(), b.log.liveSectors());
  Box c(flash);
  CHECK(text(c.st, true) == want);
}

// Five people watching (the sixth drives), each phone posting every 20 s, a flush 3 s after
// the first change waiting
static void wear() {
  FakeFlash flash(2 << 20, 9);
  Box a(flash);
  Rng r(1);
  int id;
  uint32_t rev;
  for (int w = 0; w < 6; w++) CHECK(a.st.save(0, "Somebody", w, 1, id) == BSP_OK);
  const int hours = 2000;
  long flushes = 0, since = -1;
  for (long s = 0; s < hours * 3600L; s++) {
    for (int w = 0; w < 5; w++) if ((s + w * 4) % 20 == 0) {
      const long film = s / 6000 % 300;
      const std::string f = "/Movies/A Film With A Fair Name " + std::to_string(film) + " (2009)/A Film With A Fair Name " + std::to_string(film) + " (2009).mp4";
      const BspNote n = { f.c_str(), f.size(), (uint32_t)(s % 6000), 6000, (uint32_t)(1798000000 + s), 0 };
      CHECK(a.st.note(w + 1, &n, 1, rev) == BSP_OK);
    }
    if (a.st.pending() && since < 0) since = s;
    if (since >= 0 && s - since >= 3) { a.drain(); since = -1; flushes++; }
  }
  uint32_t most = 0;
  for (uint32_t w : flash.wear) if (w > most) most = w;
  printf("wear: %d h of five films: %.1f KB and %.1f erases an hour, %ld snapshots; busiest sector %u erases, so 100,000 after %.0f years of 2 h a day\n",
         hours, flash.bytes / hours / 1024, (double)flash.erases / hours, (long)a.log.snapshots(), most, 100000.0 / most * hours / 2 / 365);
  CHECK(100000.0 / most * hours / 2 / 365 > 100);
}

int main() {
  rules();
  { FakeFlash small(4 * BSP_SECTOR, 1); NoLock l; BspState s; BspLog<FakeFlash, NoLock> g(small, l, s); CHECK(!g.begin()); }
  long cuts = 0;
  for (unsigned seed = 1; seed <= 8; seed++) {
    const size_t size = (seed % 2 ? 16 : 32) * BSP_SECTOR;
    const size_t longest = seed % 3 ? 120 : 500;
    std::vector<long> starts;
    CHECK(cutRun(seed, -1, 160, size, longest, starts));
    for (long c = 0; c < starts.back(); c++) { CHECK(cutRun(seed, c, 160, size, longest, starts)); cuts++; }
  }
  printf("power cut at each of %ld flash operations: always the last state saved, or the one being saved\n", cuts);
  long snaps = 0;
  for (unsigned seed = 1; seed <= 150; seed++) busyRun(seed, 0, snaps);
  printf("150 busy runs of 6 restarts: %ld snapshots under way or done, nothing lost once saved\n", snaps);
  snaps = 0;
  for (unsigned seed = 1; seed <= 150; seed++) busyRun(seed, 40, snaps);
  printf("the same with one flash operation in 40 failing\n");
  fullHouse();
  wear();
  printf("ok\n");
  return 0;
}
