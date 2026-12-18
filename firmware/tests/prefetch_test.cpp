// Desktop test for BackseatPrefetchCore.h: a producer thread and a consumer thread over a
// fake file whose every byte is a function of its offset. The consumer mixes ring hits with
// "direct reads" on a miss, the way the firmware's fill callback does, and checks every byte.
//   g++ -std=c++17 -O1 -g -fsanitize=thread -I../JcorpNomadProject prefetch_test.cpp -o pt -lpthread && ./pt
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <random>
#include <thread>
#include <vector>
#include "BackseatPrefetchCore.h"

static std::mutex g_m;
struct L { static void enter() { g_m.lock(); } static void exit() { g_m.unlock(); } };
static inline uint8_t byteAt(uint64_t off) { return (uint8_t)((off * 2654435761u) >> 13 ^ off); }

static bool run(unsigned seed, size_t ring, size_t chunk, uint64_t fileSize, uint64_t start, uint64_t last) {
  if (last >= fileSize) last = fileSize - 1;
  std::mt19937 rng(seed);
  std::vector<uint8_t> buf(ring);
  BsPfRing<L> r;
  r.init(buf.data(), ring, chunk, chunk, start, last + 1);
  std::atomic<bool> stop{false}, bad{false};
  std::atomic<uint64_t> reads{0};
  std::thread prod([&] {
    std::mt19937 prng(seed ^ 0x9e37);
    while (!stop) {
      uint64_t off; uint8_t *dst;
      size_t n = r.plan(&off, &dst);
      if (!n) { std::this_thread::yield(); continue; }
      r.reading();
      memset(dst, 0xEE, n);                       // whatever was here is gone the moment a read starts
      if (off % 512 || n % 512 || (size_t)(dst - buf.data()) % 512 || dst + n > buf.data() + ring) { bad = true; }
      size_t got = off >= fileSize ? 0 : (fileSize - off < n ? (size_t)(fileSize - off) : n);
      for (size_t i = 0; i < got; i++) dst[i] = byteAt(off + i);
      if (prng() % 7 == 0) std::this_thread::sleep_for(std::chrono::microseconds(prng() % 200));
      if (prng() % 31 == 0) { r.cancel(); continue; }   // card busy: the read didn't happen
      r.produced(n, got);
      reads++;
    }
  });
  uint64_t pos = start, hits = 0, misses = 0;
  std::vector<uint8_t> out(40000);
  int replies = 12;                                // then: the next reply adopts the ring
  for (;;) {
    if (!(pos <= last && pos < fileSize) || rng() % 4000 == 0) {
      if (--replies <= 0 || bad) break;
      // usually carries on where the last one ended (or was cut off), sometimes a seek
      if (rng() % 3 == 0 || pos >= fileSize) pos = rng() % fileSize;
      last = pos + rng() % (fileSize - pos);
      r.rebind(pos, last + 1);
    }
    if (bad) break;
    size_t want = 1 + rng() % 30000;
    if (pos + want > last + 1) want = (size_t)(last + 1 - pos);
    size_t n = r.take(pos, out.data(), want);
    if (n) {
      hits++;
      for (size_t i = 0; i < n; i++) if (out[i] != byteAt(pos + i)) { bad = true; break; }
      pos += n;
    } else {
      misses++;                                   // the direct read: a jump the ring didn't see
      std::this_thread::sleep_for(std::chrono::microseconds(150 + rng() % 400));   // a card read takes time
      size_t m = want < 16384 ? want : 16384;
      if (pos + m > fileSize) m = (size_t)(fileSize - pos);
      pos += m;
      r.advance(pos, m);
    }
    if (rng() % 5 == 0) std::this_thread::sleep_for(std::chrono::microseconds(rng() % 300));
  }
  stop = true;
  prod.join();
  std::printf("seed %u ring %zu chunk %zu: hits %llu misses %llu reads %llu %s\n", seed, ring, chunk,
              (unsigned long long)hits, (unsigned long long)misses, (unsigned long long)reads.load(),
              bad ? "FAILED" : "ok");
  return !bad;
}

int main() {
  bool ok = true;
  for (unsigned s = 1; s <= 12; s++) {
    ok &= run(s, 524288, 65536, 20000003, (s * 7919u) % 100000, 20000002);     // whole file, odd size
    ok &= run(s, 131072, 32768, 5000000, 1234567 + s, 1234567 + s + 700000);   // a range in the middle
    ok &= run(s, 65536, 32768, 100000, 99000 - s, 99999);                      // a few bytes at the end
    ok &= run(s, 8192, 4096, 300001, s * 13, 300000);                          // a tiny ring: wraps constantly
  }
  std::puts(ok ? "ALL OK" : "FAILED");
  return ok ? 0 : 1;
}
