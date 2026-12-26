# Backseat (provisional name)

A media-only, stability-first fork of [Jcorp Nomad](https://github.com/Jstudner/jcorp-nomad)
(the `esp32-p4` branch, firmware 4.8) for the Waveshare **ESP32-P4-NANO**, with no screen.
Goal: a portable car media server that holds about **6 video streams at once**.

"Backseat" is a working name only and may change.

## How it differs from upstream

- Non-media extras are switched off at compile time, never deleted. Every switch lives in
  `firmware/JcorpNomadProject/backseat_config.h`, and `-DBACKSEAT=0` gives stock Nomad.
- Wi-Fi and SD tuning values sized for the P4's RAM, each exposed as a switch.
  Real values wait for on-board measurement with the bench build.
- Stability first: watchdog, automatic restart, a health page and logs readable over Wi-Fi.
- The SD card stays exFAT.
- The ESP32-C6 radio firmware is not touched by this fork.

## Building

The NANO is chip revision v3.2, which needs Arduino-ESP32 core **3.3.13** (ESP-IDF 5.5)
with `ChipVariant=postv3`. Core 3.3.3, which upstream pins, cannot target rev v3.

### Building on macOS

`firmware/build-p4.sh` runs on Linux and macOS (the stock bash 3.2 is fine). You need
`python3` and `arduino-cli`: either `brew install arduino-cli` or Arduino IDE 2, whose
bundled copy the script finds in `/Applications`. Set `ARDUINO_CLI` to use another one.

```sh
cd firmware
./build-p4.sh --setup      # once: installs core 3.3.13 and the pinned libraries
./build-p4.sh --nano       # compile for the NANO and build the interface image
./build-p4.sh --nano --upload -p /dev/cu.usbmodemXXXX   # flash firmware + interface
```

- **The first flash of this version on a NANO must be `--nano --upload`, by cable.** It has a new
  flash layout (`partitions-nano.csv`: 2 MB for people and progress, taken from the interface).
  `--ui-only` and updates over Wi-Fi come after that.
- `--nano` is needed for the NANO; plain `./build-p4.sh` builds for the WIFI6 board.
- The port is autodetected from `/dev/cu.usbmodem*`, `/dev/cu.usbserial*` and
  `/dev/cu.wchusbserial*` when `-p` is not given.
- Data lives in `~/Library/Arduino15` (override with `ARDUINO_DIRECTORIES_DATA`), libraries
  in `~/Documents/Arduino` (`ARDUINO_DIRECTORIES_USER`).
- `--prev3` targets older, pre-v3 P4 silicon (drops `ChipVariant=postv3`).
- `NOMAD_EXTRA_DEFS="-DBACKSEAT=0"` adds defines; `NOMAD_BUILD_DIR` moves the build folder.
- The interface image is pre-compressed to match the firmware's `NOMAD_UI_GZIP`
  (`backseat_config.h`, Section 7): each text file also goes in as `<name>.gz`, and the
  pages name their scripts and styles by content hash so phones keep them without asking
  again. `-DBACKSEAT=0` or `-DNOMAD_UI_GZIP=0` in `NOMAD_EXTRA_DEFS` gives upstream's plain
  image; `--no-ui-gzip` / `--ui-gzip` (or `NOMAD_UI_GZIP=0/1`) say it outright and pass the
  same value to the compile.

CI (`.github/workflows/build-p4.yml`) runs the same script on branches `backseat*`.

## Licence

Upstream's `esp32-p4` branch is licensed **CC BY-NC-SA 4.0** (see `LICENSE.md`), so this
fork is too: non-commercial, attribution to Jcorp / Jstudner, share-alike.
Original work by Jcorp (Jstudner); changes in this fork by signzero.
