// BackseatPlan.h - two small sums the hotspot depends on, kept free of Arduino so
// firmware/tests/plan_test.cpp can run them on a desktop.
#ifndef BACKSEAT_PLAN_H
#define BACKSEAT_PLAN_H
#include <stdint.h>

// The least disturbed of channels 1, 6 and 11 for a 20 MHz hotspot. Feed it every network a
// scan found. A network counts by its signal above -95 dBm, less the further its channel is
// from ours, and not at all from five channels away.
struct BsChannelPlan {
  uint32_t load[3] = {0, 0, 0};
  int seen = 0;
  static int channel(int i) { return 1 + 5 * i; }
  void add(int ch, int rssi) {
    if (ch < 1 || ch > 14) return;
    seen++;
    int s = rssi + 95;
    if (s < 0) s = 0;
    if (s > 65) s = 65;
    for (int i = 0; i < 3; i++) {
      const int d = ch > channel(i) ? ch - channel(i) : channel(i) - ch;
      if (d < 5) load[i] += (uint32_t)(s * s * (5 - d));   // squared: one loud router beats many faint ones
    }
  }
  int best() const {
    int b = 0;
    for (int i = 1; i < 3; i++) if (load[i] < load[b]) b = i;
    return channel(b);
  }
};

// Send-buffer bytes for a film that is starting. `films` counts it. Each film still to come,
// up to `planned`, keeps a base share of the pool; whatever is over goes to this one, up to
// `cap`. So a lone viewer gets a big window and the last of five still gets the base share.
// A share lasts until its reply closes, which on HLS is every couple of seconds.
static inline uint32_t bsSendShare(uint32_t pool, uint32_t granted, int films, int planned,
                                   uint32_t cap, uint32_t mss) {
  if (films < 1) films = 1;
  if (planned < 1) planned = 1;
  const uint32_t left = pool > granted ? pool - granted : 0;
  uint32_t base = pool / (uint32_t)(planned + 1);
  base -= base % mss;
  const uint32_t held = films < planned ? (uint32_t)(planned - films) * base : 0;
  uint32_t share = left > held ? left - held : 0;
  if (share < base) share = base;
  if (share > left) share = left;
  if (share > cap) share = cap;
  return share - share % mss;
}
#endif  // BACKSEAT_PLAN_H
