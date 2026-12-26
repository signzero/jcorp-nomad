// Desktop test for BackseatPlan.h.
//   g++ -std=c++17 -Wall -Wextra -I../JcorpNomadProject plan_test.cpp -o plan && ./plan
#include <cstdio>
#include <cstdlib>
#include <random>
#include <vector>
#include "BackseatPlan.h"

#define CHECK(x) do { if (!(x)) { printf("FAILED line %d: %s\n", __LINE__, #x); return 1; } } while (0)

static int pick(std::vector<std::pair<int, int>> nets) {
  BsChannelPlan p;
  for (auto &n : nets) p.add(n.first, n.second);
  return p.best();
}

int main() {
  CHECK(pick({}) == 1);
  CHECK(pick({{1, -40}}) == 6);
  // the house on 26 December 2026: loud on 1, faint elsewhere
  CHECK(pick({{1, -39}, {1, -43}, {1, -43}, {1, -74}, {3, -73}, {6, -83}, {6, -91}, {8, -80}, {10, -92}, {11, -82}, {11, -86}}) == 11);
  CHECK(pick({{1, -90}, {6, -40}, {11, -50}}) == 1);
  CHECK(pick({{1, -40}, {6, -90}, {6, -90}, {6, -90}, {11, -45}}) == 6);
  CHECK(pick({{1, -80}, {9, -40}, {6, -90}}) == 1);     // 9 reaches both 6 and 11
  CHECK(pick({{0, -10}, {36, -10}, {-3, -10}}) == 1);   // nonsense and 5 GHz are ignored

  const uint32_t MSS = 1436, POOL = 68928, CAP = 22976;
  // five films opening one after another
  uint32_t granted = 0;
  for (int f = 1; f <= 5; f++) {
    const uint32_t s = bsSendShare(POOL, granted, f, 5, CAP, MSS);
    CHECK(s == (f == 1 ? CAP : 11488u));
    granted += s;
  }
  CHECK(granted == POOL);
  CHECK(bsSendShare(POOL, granted, 6, 5, CAP, MSS) == 0);   // caller falls back to the core's window
  // opening and closing at random never overspends the pool, and nobody starves a planned film
  std::mt19937 rng(7);
  std::vector<uint32_t> open;
  granted = 0;
  for (int i = 0; i < 200000; i++) {
    if (open.size() < 8 && rng() % 2) {
      const uint32_t s = bsSendShare(POOL, granted, (int)open.size() + 1, 5, CAP, MSS);
      CHECK(s <= CAP && s % MSS == 0 && granted + s <= POOL);
      if (open.size() < 5 && granted <= (uint32_t)open.size() * 11488) CHECK(s >= 11488);
      open.push_back(s); granted += s;
    } else if (!open.empty()) {
      const size_t k = rng() % open.size();
      granted -= open[k]; open.erase(open.begin() + (long)k);
    }
  }
  printf("ok\n");
  return 0;
}
