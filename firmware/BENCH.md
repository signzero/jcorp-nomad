# Backseat bench test: six streams on the ESP32-P4-NANO

The tuning values in `JcorpNomadProject/backseat_config.h` (Section 3) are starting
guesses. This test replaces them with numbers. It runs from a Mac on the board's hotspot
and needs only `curl` and the script `bench_multi.sh` in this folder.

## 0. Build and flash the bench firmware

The bench build adds `/bench/*` endpoints. They have no password and can change the radio,
so never leave a bench build in the car.

```sh
cd firmware
NOMAD_EXTRA_DEFS="-DNOMAD_BENCH=1" ./build-p4.sh --nano --upload
```

To try a different compile-time value, add it to the same variable, for example
`NOMAD_EXTRA_DEFS="-DNOMAD_BENCH=1 -DNOMAD_RA_BYTES=16384"`. `-DBACKSEAT=0` gives
stock Nomad values for a comparison run.

Put at least six different MP4 films on the card (H.264/AAC, the ones you'll really use)
and note each one's bitrate (`ffprobe` or file size / running time). Join the hotspot
from the Mac. The board is `192.168.4.1` (or `nomad.lan`).

```sh
B=http://192.168.4.1
```

## 1. Record what the board runs with

```sh
curl -s $B/api/performance      # "tuning": every switch in force; dmaFree; mediaSlots
curl -s $B/bench/radio          # channel, width, tx power, beacon, DTIM, stations, heap
```

Save both outputs with every result below. A number without the settings is no use.

## 2. The air (is the channel busy?)

```sh
curl -s -X POST "$B/bench/air?ms=5000"; sleep 6; curl -s $B/bench/air
```

Record `othersPct` (airtime used by other networks) and `noiseFloor`. Over ~20% means
try another channel: `curl -X POST "$B/bench/radio?ch=6"` (live, not saved), or rebuild
with `-DNOMAD_AP_CHANNEL=6`. Don't measure throughput while the sniffer runs.

## 3. The card alone

Reads a film on a task of its own, no Wi-Fi involved. Use a real film path.

```sh
F=/Movies/film1.mp4
for c in 8192 16384 32768; do
  curl -s -X POST "$B/bench/sd" --data-urlencode "file=$F" -d "mode=dma&chunk=$c&mb=64"
  sleep 30; curl -s $B/bench/sd; echo
done
curl -s -X POST "$B/bench/sd" --data-urlencode "file=$F" -d "mode=psram&chunk=16384&mb=64"; sleep 30; curl -s $B/bench/sd
curl -s -X POST "$B/bench/sd" --data-urlencode "file=$F" -d "mode=mis&chunk=16384&mb=64";   sleep 30; curl -s $B/bench/sd
```

Poll until `"state":"done"`. Record `MBps` and `worstReadUs` per mode and chunk. Six 5 Mbit/s
films need ~3.75 MB/s from the card. If 16384 or 32768 is clearly faster than 8192 in `dma`
mode, rebuild with that `NOMAD_RA_BYTES` and repeat step 5. `psram` and `mis` (misaligned)
show what the plain path costs, which is what aligned reads avoid.

## 4. The network alone (`blast`, no card)

`/bench/blast` sends bytes from RAM through the same response type as `/media`, and
several blasts at once share the send budget the way films do.

```sh
./bench_multi.sh -n 1 -t 30 blast
./bench_multi.sh -n 6 -t 60 blast
```

Record per-stream and total Mbit/s, and from the stats printed at the end: `marks.dmaMin`
(lowest DMA-capable free memory during the run) and `heap.internalMin`.
Then vary the send budget without reflashing (values last until reboot):

```sh
curl -X POST "$B/bench/stream?cap=22976&pool=68928"    # the Backseat defaults
curl -X POST "$B/bench/stream?cap=22976&pool=137856"   # every one of 6 gets the full cap
curl -X POST "$B/bench/stream?cap=45952&pool=137856"   # bigger per-film window
curl -X POST "$B/bench/stream?cap=0"                   # upstream P4: core's 5,744 each
```

Run `./bench_multi.sh -n 6 -t 60 blast` after each. The aim is the smallest pool that
gets the most total throughput while `marks.dmaMin` stays well above 48 KB (the floor at
which films are refused; the ESP-Hosted radio link panics if DMA memory runs out).

## 5. Real films, flat out

```sh
curl -X POST "$B/bench/stream?aligned=1"
./bench_multi.sh -n 6 -t 60 /Movies/f1.mp4 /Movies/f2.mp4 /Movies/f3.mp4 /Movies/f4.mp4 /Movies/f5.mp4 /Movies/f6.mp4
curl -X POST "$B/bench/stream?aligned=0"               # plain path, for comparison
./bench_multi.sh -n 6 -t 60 /Movies/f1.mp4 /Movies/f2.mp4 /Movies/f3.mp4 /Movies/f4.mp4 /Movies/f5.mp4 /Movies/f6.mp4
```

Record per-stream and total Mbit/s, `503s` per stream (refused for a slot or the DMA
floor), and from `/bench/stats`: `readUs` / `fills` (card time per fill), `refills`,
`marks.dmaMin`, `marks.filmsMax`. `bench/stream?chunk=4096` tries smaller aligned reads
(it can only go down from the built `NOMAD_RA_BYTES`).

## 6. Real films, paced like players (the pass/fail test)

Set `-r` to the film bitrate plus ~25% (5 Mbit/s film: 625k bytes/s x 1.25 = `780k`).

```sh
./bench_multi.sh -n 6 -t 600 -r 780k /Movies/f1.mp4 /Movies/f2.mp4 /Movies/f3.mp4 /Movies/f4.mp4 /Movies/f5.mp4 /Movies/f6.mp4
```

Pass: every stream's Mbit/s is at least the film's bitrate, `errs` is 0, `503s` stay
near 0, and the board didn't reboot (`uptimeMs` in `/bench/stats` keeps growing).

## 7. Real devices

One Mac is one Wi-Fi station: six streams to it share one client's airtime and rate.
Finish with six real phones/tablets playing different films for 30+ minutes, seeking
now and then, while polling `curl -s $B/api/performance` every 10 s. Record stalls
per device, `dmaFree`, `mediaInFlight`, and any reboot.

## Radio variations

Live changes restart the hotspot for under a second; `persist=1` instead stores the
change, turns the radio off 15 s so every client notices, and reboots into it
(soft reset only: unplugging goes back to the build's values). Re-join and re-run step 4 or 6.

```sh
curl -X POST "$B/bench/radio?bw=40&persist=1"     # 40 MHz (Backseat default is 20)
curl -X POST "$B/bench/radio?txq=60&persist=1"    # 15 dBm (quarter-dBm units, 8..84)
curl -X POST "$B/bench/radio?ch=11&persist=1"
curl -X POST "$B/bench/radio?reset=1"             # forget the stored state
```

## What to write down, per run

| run | build switches (`tuning`) | runtime changes | streams x target | Mbit/s each / total | 503s | errs | dmaMin | internalMin | othersPct | notes |
|-----|---------------------------|-----------------|------------------|---------------------|------|------|--------|-------------|-----------|-------|

## The switches (backseat_config.h, Section 3)

| switch | Backseat | upstream | change at runtime (bench) |
|--------|----------|----------|---------------------------|
| `NOMAD_MEDIA_SNDBUF` per-film send buffer cap | 22976 | 0 (core 5,744) | `/bench/stream?cap=` |
| `NOMAD_MEDIA_SNDBUF_POOL` shared send budget | 68928 | 40960 | `/bench/stream?pool=` |
| `NOMAD_SNDBUF_DMA_GUARD` whole segments, skip raise when DMA low | 1 | 0 | rebuild |
| `NOMAD_ALIGNED_READS` aligned card reads | 1 | 0 | `/bench/stream?aligned=` |
| `NOMAD_RA_BYTES` aligned read size | 8192 | 16384 | `/bench/stream?chunk=` (lower only) |
| `NOMAD_MEDIA_SLOTS` films at once | 8 | 8 | rebuild |
| `NOMAD_MAX_CLIENTS` hotspot devices | 8 | 10 | rebuild |
| `NOMAD_AP_CHANNEL` | 1 | 1 | `/bench/radio?ch=` |
| `NOMAD_AP_HT20` 20 MHz | 1 | 0 | `/bench/radio?bw=` |
| `NOMAD_AP_PS_NONE` no power save on the C6 | 1 | 0 | rebuild |
| `NOMAD_AP_BEACON_TU` (0 = 100) | 0 | 0 | rebuild |
| `NOMAD_AP_DTIM` (0 = 1) | 0 | 0 | rebuild |
| `NOMAD_AP_TX_QDBM` (0 = max) | 0 | 0 | `/bench/radio?txq=` |

`/bench/stream?sndbuf=N` forces every media and blast socket to N bytes regardless of
the pool (0 turns that off again); use it only to find a ceiling, not as a setting.

## Background read-ahead (A/B on one build)

Backseat reads films ahead on a task of its own (`NOMAD_PREFETCH`, see `BackseatPrefetch.h`).
To see what it is worth, run the six-film test twice on the same bench build:

```
curl -X POST 'http://192.168.4.1/bench/stream?prefetch=0'   # fills read the card themselves, as upstream
./bench_multi.sh ...                                        # note total Mbit/s and stalls
curl -X POST 'http://192.168.4.1/bench/stream?prefetch=1'   # read-ahead on
./bench_multi.sh ...
curl 'http://192.168.4.1/bench/stats'                        # "tuning" -> "prefetch"
```

In `prefetch`: `hits` against `misses` is how often a fill was served from memory, `waits`
how often a fill had to wait for the reader, `adopted` how often a reply took over the ring
of the reply before it, `readUs / reads` the average time of one read-ahead
card read, and `failed` or `noRoom` above zero means some films fell back to direct reads.
