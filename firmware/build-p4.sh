#!/usr/bin/env bash
# build-p4.sh - compile (and optionally flash) the Jcorp Nomad P4 firmware.
#
# Runs on Linux and macOS (bash 3.2 is fine). arduino-cli is looked up in this order:
#   1. $ARDUINO_CLI                          (explicit override)
#   2. `arduino-cli` on PATH                 (Homebrew, the arduino/setup-arduino-cli action)
#   3. the Arduino IDE 2 app bundle          (macOS, /Applications or ~/Applications)
#   4. the flatpak Arduino IDE2's copy       (Linux; a static Go binary, so it runs on the
#                                             host with no sandbox. Only the path differs
#                                             between a user flatpak install and a system one)
# Data dir: $ARDUINO_DIRECTORIES_DATA, else ~/Library/Arduino15 (macOS) or ~/.arduino15.
# User dir: $ARDUINO_DIRECTORIES_USER, else ~/Documents/Arduino (macOS) or ~/Arduino.
#
#   ./build-p4.sh --setup      one-off: install esp32 core 3.3.13 + the pinned libraries
#   ./build-p4.sh              compile firmware + build the interface image
#   ./build-p4.sh --upload     compile, then flash BOTH the firmware and the interface
#   ./build-p4.sh --ui-only    rebuild and flash only the interface image (no compile). On
#                              the NANO only over a firmware already flashed by --nano --upload
#                              with the same partition table; it checks
#   ./build-p4.sh --ui-image   build only the interface image and say what is in it (no
#                              compile, no flashing; --nano for the NANO's partition)
#   ./build-p4.sh --no-ui      skip the interface image entirely
#   ./build-p4.sh --no-ui-gzip the interface image as upstream builds it: plain files only
#   ./build-p4.sh --ui-gzip    pre-compressed image (the Backseat default, see below)
#   ./build-p4.sh --upload -p /dev/ttyACM1
#   ./build-p4.sh --selftest --upload   # run a thumbnail pass at boot, for testing
#   ./build-p4.sh --fstest --upload     # run the storage self-test at boot, likewise
#   ./build-p4.sh --s3         build the Mk4 (ESP32-S3) firmware from this same tree
#   ./build-p4.sh --nano       build for the ESP32-P4-NANO (wired NIC, USB-A, 16MB flash)
#                              (the plain default is the WIFI6 board, so Backseat wants --nano)
#   ./build-p4.sh --prev3      target a pre-v3 P4 chip (drops ChipVariant=postv3)
#
# Environment: NOMAD_BUILD_DIR (default /tmp/nomad-build), NOMAD_EXTRA_DEFS ("-DFOO=1 ..."),
# ARDUINO_CLI, MKLITTLEFS (path to mklittlefs), ESPTOOL (path to esptool), NOMAD_UI_GZIP (0/1).
#
# The interface image matches the firmware's NOMAD_UI_GZIP (backseat_config.h, Section 7).
# In order: --ui-gzip / --no-ui-gzip, then NOMAD_UI_GZIP=0/1 in the environment, then
# -DNOMAD_UI_GZIP=N in NOMAD_EXTRA_DEFS, then -DBACKSEAT=0 in NOMAD_EXTRA_DEFS (plain, as
# upstream), else 1. A flag or the environment variable is passed on to the compile as
# -DNOMAD_UI_GZIP=N, so one command can't build a firmware and an image that disagree.
#
# The interface ships WITH the firmware. It is built into a LittleFS image straight from
# this repo's SD_Card_Template/, so a board always serves what is in the tree and never
# whatever is on the inserted card.
#
# Requires esp32 core 3.3.13 (the ESP32-P4-NANO is chip revision v3.2, which needs
# ChipVariant=postv3; upstream's 3.3.3 cannot target rev v3) and the pinned libraries:
# ArduinoJson 7.3.0, Async TCP (ESP32Async) 3.4.7, ESP Async WebServer (ESP32Async) 3.7.1,
# lvgl 8.3.10, SdFat 2.3.0. `./build-p4.sh --setup` installs all of them.

set -euo pipefail

SKETCHDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/JcorpNomadProject" && pwd)"
BUILDROOT="${NOMAD_BUILD_DIR:-/tmp/nomad-build}"

CORE_VERSION=3.3.13
BOARD_URL=https://espressif.github.io/arduino-esp32/package_esp32_index.json

case "$(uname -s)" in
  Darwin) OS=mac ;;
  *)      OS=linux ;;
esac

TARGET=p4
P4BOARD=wifi6
UPLOAD=0
UIIMAGE=1
UIONLY=0
UIIMAGEONLY=0
PORT=""
SELFTEST=0
SELFTEST_DEF=""
FSTEST=0
RADIO_OFF=0
SETUP=0
UIGZIP_ARG=""
CHIPVAR="ChipVariant=postv3,"
while [ $# -gt 0 ]; do
  case "$1" in
    --upload)  UPLOAD=1 ;;
    --s3)      TARGET=s3 ;;
    --p4)      TARGET=p4 ;;
    --nano)    TARGET=p4; P4BOARD=nano ;;
    --no-ui)   UIIMAGE=0 ;;
    --ui-gzip)    UIGZIP_ARG=1 ;;
    --no-ui-gzip) UIGZIP_ARG=0 ;;
    --ui-only) UIONLY=1; UPLOAD=1 ;;
    --ui-image) UIIMAGEONLY=1 ;;
    -p)        PORT="$2"; shift ;;
    --selftest) SELFTEST=1 ;;
    --fstest)   FSTEST=1 ;;
    --radio-off) RADIO_OFF=1 ;;
    --prev3)   CHIPVAR="" ;;
    --setup)   SETUP=1 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# A selftest build runs one thumbnail pass at boot, so the codec path can be exercised
# from a serial console with no client on the hotspot. Never in a normal build.
[ "$SELFTEST" = "1" ] && SELFTEST_DEF="-DNOMAD_THUMB_SELFTEST=1"
# The storage layer is only reachable over HTTP, which needs a client on the hotspot.
# This runs the same checks from a serial console. Never in a normal build.
[ "$FSTEST" = "1" ] && SELFTEST_DEF="$SELFTEST_DEF -DNOMAD_FS_SELFTEST=1"
# Bring the board up with the radio untouched, so a co-processor that is not answering
# cannot force ESP-Hosted to restart the host in a loop.
[ "$RADIO_OFF" = "1" ] && SELFTEST_DEF="$SELFTEST_DEF -DNOMAD_RADIO_OFF=1"
# Both P4 boards are the same silicon and no predefined macro separates them, so the
# board identity has to be passed in. nomad_board.h keys every difference off this.
[ "$P4BOARD" = "nano" ] && SELFTEST_DEF="$SELFTEST_DEF -DNOMAD_BOARD_P4_NANO=1"
# NOMAD_EXTRA_DEFS="-DFOO=1 ..." adds test defines without a flag of their own
SELFTEST_DEF="$SELFTEST_DEF ${NOMAD_EXTRA_DEFS:-}"

# Pre-compressed interface image or plain: the firmware's NOMAD_UI_GZIP, worked out the
# way the header does (order in the usage text above).
UI_GZIP="${UIGZIP_ARG:-${NOMAD_UI_GZIP:-}}"
case "$UI_GZIP" in
  0|1) case " ${NOMAD_EXTRA_DEFS:-} " in
         *" -DNOMAD_UI_GZIP=$UI_GZIP "*) ;;
         *-DNOMAD_UI_GZIP=*) echo "NOMAD_EXTRA_DEFS sets -DNOMAD_UI_GZIP but the flag or environment asks for $UI_GZIP" >&2; exit 2 ;;
         *) SELFTEST_DEF="$SELFTEST_DEF -DNOMAD_UI_GZIP=$UI_GZIP" ;;
       esac ;;
  "") case " ${NOMAD_EXTRA_DEFS:-} " in
        *" -DNOMAD_UI_GZIP=0 "*) UI_GZIP=0 ;;
        *" -DNOMAD_UI_GZIP=1 "*) UI_GZIP=1 ;;
        *-DNOMAD_UI_GZIP=*) echo "NOMAD_EXTRA_DEFS: -DNOMAD_UI_GZIP must be 0 or 1" >&2; exit 2 ;;
        *" -DBACKSEAT=0 "*) UI_GZIP=0 ;;
        *) UI_GZIP=1 ;;
      esac ;;
  *) echo "NOMAD_UI_GZIP must be 0 or 1, not '$UI_GZIP'" >&2; exit 2 ;;
esac

# Where arduino-cli keeps cores, tools and libraries.
if [ -n "${ARDUINO_DIRECTORIES_DATA:-}" ]; then
  DATA_DIR="$ARDUINO_DIRECTORIES_DATA"
elif [ "$OS" = mac ]; then
  DATA_DIR="$HOME/Library/Arduino15"
else
  DATA_DIR="$HOME/.arduino15"
fi
if [ -n "${ARDUINO_DIRECTORIES_USER:-}" ]; then
  USER_DIR="$ARDUINO_DIRECTORIES_USER"
elif [ "$OS" = mac ]; then
  USER_DIR="$HOME/Documents/Arduino"
else
  USER_DIR="$HOME/Arduino"
fi
export ARDUINO_DIRECTORIES_DATA="$DATA_DIR"
export ARDUINO_DIRECTORIES_USER="$USER_DIR"

# Portable helpers: the GNU and BSD (macOS) versions of stat, du, find and sha256sum differ.
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
fsize() { wc -c < "$1" | tr -d ' '; }

# arduino-cli: only looked for when something needs it (the interface image does not).
ACLI=""
find_acli() {
  if [ -n "${ARDUINO_CLI:-}" ]; then
    [ -x "$ARDUINO_CLI" ] || { echo "ARDUINO_CLI=$ARDUINO_CLI is not an executable file" >&2; return 1; }
    ACLI="$ARDUINO_CLI"; return 0
  fi
  local cand base
  cand=$(command -v arduino-cli 2>/dev/null || true)
  if [ -n "$cand" ]; then ACLI="$cand"; return 0; fi
  if [ "$OS" = mac ]; then
    for base in "/Applications" "$HOME/Applications"; do
      cand="$base/Arduino IDE.app/Contents/Resources/app/lib/backend/resources/arduino-cli"
      if [ -x "$cand" ]; then ACLI="$cand"; return 0; fi
    done
  fi
  for base in "$HOME/.local/share/flatpak" /var/lib/flatpak; do
    cand=$(ls -d "$base"/app/cc.arduino.IDE2/x86_64/stable/*/files/arduino-ide/resources/app/lib/backend/resources/arduino-cli 2>/dev/null | head -1 || true)
    if [ -n "$cand" ]; then ACLI="$cand"; return 0; fi
  done
  echo "arduino-cli not found. Tried \$ARDUINO_CLI, PATH, the Arduino IDE 2 app bundle (macOS)" >&2
  echo "and the Arduino IDE2 flatpak. Install it (macOS: brew install arduino-cli) or set" >&2
  echo "ARDUINO_CLI=/path/to/arduino-cli. The snap arduino-cli cannot build this: its home" >&2
  echo "interface cannot read ~/.arduino15 and its glibc is too old for the core's tools." >&2
  return 1
}

# first existing tool under the core's tool dirs; $1 = tool dir name,
# $2 = executable name. Covers both the package layout (packages/esp32/tools/NAME/VER/EXE)
# and the hardware-dir layout (Arduino/hardware/*/esp32/tools/NAME/EXE).
find_core_tool() {
  local c
  for c in "$DATA_DIR"/packages/esp32/tools/"$1"/*/"$2" \
           "$USER_DIR"/hardware/*/esp32/tools/"$1"/"$2" \
           "$USER_DIR"/hardware/*/esp32/tools/"$1"/*/"$2"; do
    if [ -f "$c" ] && [ -x "$c" ]; then echo "$c"; return 0; fi
  done
  return 1
}

# first likely serial port of the board
detect_port() {
  if [ "$OS" = mac ]; then
    ls /dev/cu.usbmodem* /dev/cu.usbserial* /dev/cu.wchusbserial* 2>/dev/null | head -1 || true
  else
    ls /dev/ttyACM* /dev/ttyUSB* 2>/dev/null | head -1 || true
  fi
}

# make the port usable: macOS needs nothing, Linux may need the dialout group
ensure_port_access() {
  [ "$OS" = mac ] && return 0
  if [ ! -w "$1" ]; then
    echo "=== $1 is not writable, taking it for this session ==="
    sudo chmod a+rw "$1"
  fi
}

if [ "$SETUP" = 1 ]; then
  find_acli || exit 1
  echo "=== installing esp32 core $CORE_VERSION and the pinned libraries with $ACLI ==="
  "$ACLI" config add board_manager.additional_urls "$BOARD_URL" 2>/dev/null || true
  "$ACLI" core update-index
  "$ACLI" core install "esp32:esp32@$CORE_VERSION"
  "$ACLI" lib update-index
  "$ACLI" lib install "ArduinoJson@7.3.0" "Async TCP@3.4.7" "ESP Async WebServer@3.7.1" \
                      "lvgl@8.3.10" "SdFat@2.3.0"
  echo "=== setup done; build with: ./build-p4.sh --nano ==="
  exit 0
fi

if [ "$UIIMAGEONLY" = 0 ] && [ "$UIONLY" = 0 ]; then
  find_acli || exit 1
fi

# One field of a line in the NANO's partition table: nano_part LABEL COLUMN
nano_part() { awk -F, -v want="$1" -v col="$2" '{ gsub(/[ \t\r]/, "") } $1 == want { print $col }' "$SKETCHDIR/partitions-nano.csv"; }

# Only the interface is about to be flashed: does the NANO on the port have the partition
# table this image was made for? Firmware from before partitions-nano.csv, or one put on
# over Wi-Fi (which never changes the table), doesn't.
check_nano_table() {
  local bin="$UI_DIR/board-table.bin"
  "$ESPTOOL" --chip esp32p4 --port "$PORT" --baud 921600 read-flash 0x8000 0xC00 "$bin" || return 1
  python3 -I - "$bin" $((UI_PART_OFFSET)) $((UI_PART_SIZE)) <<'PY'
import struct, sys
data, want = open(sys.argv[1], "rb").read(), (int(sys.argv[2]), int(sys.argv[3]))
for at in range(0, len(data) - 31, 32):
    magic, kind, sub, offset, size, label = struct.unpack("<HBBII16s", data[at:at + 28])
    if magic == 0x50AA and label.rstrip(b"\0") == b"ffat":
        if (offset, size) == want:
            sys.exit(0)
        sys.exit("the board's interface partition is %d bytes, this image is made for %d" % (size, want[1]))
sys.exit("the board has no \"ffat\" partition")
PY
}

# per-target settings
PART_HOOK=""
if [ "$TARGET" = p4 ]; then
  if [ "$P4BOARD" = wifi6 ]; then
    echo "note: building for the ESP32-P4-WIFI6 (32 MB). For the ESP32-P4-NANO use: ./build-p4.sh --nano" >&2
  fi
  # Both P4 boards take their Type-C to a CH34x USB-UART bridge, not to the SoC's own USB,
  # so Serial is plain UART0 (GPIO 37/38) and CDCOnBoot stays off. USBMode=hwcdc keeps
  # TinyUSB from claiming an OTG controller: the high-speed one is wanted for storage.
  SIZETOOL=riscv32-esp-elf-size
  if [ "$P4BOARD" = nano ]; then
    # The NANO carries 16 MB of flash (GD25Q128), not the WIFI6's 32 MB, so the 32 MB
    # scheme's UI partition would sit at 26 MB, past the end of the chip. The scheme named
    # here sets the app size limit; the table itself is the sketch's partitions-nano.csv,
    # the same but for 2 MB off the end of the interface for "people" (BackseatPeople.h).
    # That leaves the interface 7.9 MB, more than the 32 MB board's 6.75 MB. Its
    # partition is labelled "ffat". NomadUI mounts NOMAD_UI_PART_LABEL, and LittleFS is
    # fine in a partition whose subtype says fat. esp_sr_16 is the only stock 16 MB
    # scheme with a "spiffs" label, but it carries upload.extra_flags for a speech model,
    # so every flash fails on a missing srmodels.bin. Don't switch to it without dealing
    # with that.
    FQBN="esp32:esp32:esp32p4:${CHIPVAR}USBMode=hwcdc,FlashMode=qio,FlashSize=16M,PSRAM=enabled,PartitionScheme=app3M_fat9M_16MB,DebugLevel=info"
    BUILDPATH="$BUILDROOT/p4nano"
    UI_PART_OFFSET=$(nano_part ffat 4)
    UI_PART_SIZE=$(nano_part ffat 5)
    [ -n "$UI_PART_OFFSET" ] && [ -n "$UI_PART_SIZE" ] || { echo "no ffat line in partitions-nano.csv" >&2; exit 1; }
    # The core copies a partitions.csv from the sketch folder over the scheme's, for every
    # board built from it. This replaces that step, so only the NANO gets the NANO's table.
    PART_HOOK='recipe.hooks.prebuild.3.pattern=/bin/cp -f "{build.source.path}/partitions-nano.csv" "{build.path}/partitions.csv"'
  else
    FQBN="esp32:esp32:esp32p4:${CHIPVAR}USBMode=hwcdc,FlashMode=qio,FlashSize=32M,PSRAM=enabled,PartitionScheme=app13M_data7M_32MB,DebugLevel=info"
    BUILDPATH="$BUILDROOT/p4"
    UI_PART_OFFSET=0x1910000
    UI_PART_SIZE=0x6C0000
  fi
else
  FQBN="esp32:esp32:esp32s3:CDCOnBoot=cdc,FlashSize=16M,PSRAM=opi,PartitionScheme=app3M_fat9M_16MB"
  BUILDPATH="$BUILDROOT/s3"
  SIZETOOL=xtensa-esp32s3-elf-size
fi

# lvgl needs LV_CONF_INCLUDE_SIMPLE plus the sketch dir on the include path, and both the
# C and C++ flags need it because lvgl ships .c files. The usb_msc include dirs mirror the
# INCLUDE_DIRS/PRIV_INCLUDE_DIRS of the upstream component's CMakeLists.
INCLUDES="-DLV_CONF_INCLUDE_SIMPLE -I$SKETCHDIR"
INCLUDES="$INCLUDES -I$SKETCHDIR/src/usb_msc/include"
INCLUDES="$INCLUDES -I$SKETCHDIR/src/usb_msc/include/usb"
INCLUDES="$INCLUDES -I$SKETCHDIR/src/usb_msc/include/esp_private"
INCLUDES="$INCLUDES -I$SKETCHDIR/src/usb_msc/private_include"

mkdir -p "$BUILDPATH"

# interface image
# The set here MUST match nomadUiBelongsInFlash() in NomadUI.cpp: root-level
# .html/.css/.js, four named files, /assets and /app, except the maps stack (assets/maps/) and
# any single file over NOMAD_UI_FLASH_MAX_FILE (200 KB), which stay on the card and are
# served from there. Anything else on a card is media and has no business in flash.
#
# The whole interface is ~10 MB, against 6.75 MB on the WIFI6 and 7.9 MB on the NANO.
# What stays on the card is the map engine and fonts, and the PDF, comic, e-book and chess
# engines, each only used to open something that's on the card anyway. The rest is ~3 MB,
# which leaves room on both boards for the interface updater to stage a new copy.
#
# With UI_GZIP=1 (the firmware's NOMAD_UI_GZIP) the image also carries "<file>.gz" beside
# each html/css/js/json/svg/txt/ico file, and the firmware sends that one to a browser that takes
# gzip. The plain files stay: flash has the room (about 3.5 MB of 7.9 with both), and they
# are what a client without gzip, the updater's hashes and the firmware's own lookups use.
# So the 200 KB limit stays on the plain size, which is also the only size the firmware's
# sync and updater know. The image's HTML then names each local script, style and image by
# its content ("x.js?v=50" becomes "x.js?v=50-h<8 hex of its SHA-256>"), which is what lets
# the firmware call those URLs immutable. The build id is taken from the plain files, so
# it doesn't depend on which gzip made the copies.
#
# Partition geometry is set per board above, from the scheme's own CSV (the "spiffs"
# line of default_32MB.csv for WIFI6, the "ffat" line of partitions-nano.csv for NANO).
# It must match the table that is flashed. The image is written to a raw offset, so a
# mismatch flashes a perfectly good filesystem into the middle of something else.
# LittleFS geometry comes from the P4 sdkconfig: CONFIG_LITTLEFS_PAGE_SIZE=256, and the
# block size is the flash sector, 4096. Getting either wrong produces an image that
# builds fine and then will not mount.
UI_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../SD_Card_Template" && pwd)"
# Beside the build folder, not in it: arduino-cli empties the build folder whenever the
# build options change (a new -D does it), which would delete the image before --upload.
UI_DIR="$BUILDPATH-ui"
mkdir -p "$UI_DIR"
UI_IMAGE="$UI_DIR/ui.littlefs.bin"
UI_FLASH_MAX_FILE=$((200 * 1024))   # NOMAD_UI_FLASH_MAX_FILE in NomadUI.h

build_ui_image() {
  local MKL
  MKL="${MKLITTLEFS:-}"
  [ -n "$MKL" ] || MKL=$(find_core_tool mklittlefs mklittlefs || true)
  [ -n "$MKL" ] || MKL=$(command -v mklittlefs 2>/dev/null || true)
  [ -n "$MKL" ] || { echo "mklittlefs not found under $DATA_DIR or $USER_DIR (run --setup, or set MKLITTLEFS)" >&2; return 1; }

  local STAGE="$UI_DIR/ui-stage"
  rm -rf "$STAGE"
  mkdir -p "$STAGE/assets" "$STAGE/app"

  ( cd "$UI_SRC" && for f in *.html *.css *.js; do [ -f "$f" ] && cp "$f" "$STAGE/"; done ) || true
  for f in default-themes.json favicon.ico Logo.png placeholder.jpg; do
    [ -f "$UI_SRC/$f" ] && cp "$UI_SRC/$f" "$STAGE/"
  done
  # -R, and copy the directory's contents rather than a glob: assets/ has subdirectories
  # (leaflet, and its images/), and a plain `cp assets/*` drops every one of them.
  cp -R "$UI_SRC"/assets/. "$STAGE/assets/" 2>/dev/null || true
  cp -R "$UI_SRC"/app/. "$STAGE/app/" 2>/dev/null || true
  # what stays on the card (see above): listed, then left out of the stage
  local LEFT="$UI_DIR/ui-on-card.txt"
  ( cd "$STAGE" && { find assets/maps -type f 2>/dev/null; find . -type f -size +$((UI_FLASH_MAX_FILE / 1024))k ! -path './assets/maps/*' | sed 's|^\./||'; } | sort ) > "$LEFT"
  # an Emscripten engine's memory file goes where its .js goes (libunrar.js.mem): the two
  # must come from the same build, and only the .js is big enough to stay on the card
  ( cd "$STAGE" && while IFS= read -r f; do case "$f" in *.js) if [ -f "$f.mem" ]; then echo "$f.mem"; fi;; esac; done < "$LEFT" ) > "$LEFT.mem"
  sort -u "$LEFT" "$LEFT.mem" -o "$LEFT"; rm -f "$LEFT.mem"
  ( cd "$STAGE" && while IFS= read -r f; do rm -f -- "$STAGE/$f"; done < "$LEFT" )
  # what those card copies must be for this build (fonts aside: data, not code), so the admin
  # page can tell, offline, when the card's maps code or reader engines are from another build
  ( cd "$UI_SRC" && grep -v '^assets/maps/fonts/' "$LEFT" | while IFS= read -r f; do
      printf '%s %s %s\n' "$(sha256 < "$f" | cut -c1-64)" "$(fsize "$f")" "$f"; done ) |
    python3 -c 'import json,sys; print(json.dumps({"format":1,"files":{"/"+l.split(" ",2)[2].rstrip("\n"):[int(l.split(" ")[1]),l.split(" ")[0]] for l in sys.stdin if l.strip()}}, separators=(",",":")))' \
    > "$STAGE/assets/uicard.json"
  find "$STAGE" -depth -type d -empty -delete
  mkdir -p "$STAGE"

  if [ "$UI_GZIP" = 1 ]; then
    # Name every local script, style and image a page loads by its content: src= and href=
    # in the staged HTML, with no query or only ?v=, that resolve to a staged file which
    # isn't a page. Files left on the card keep their URLs (they aren't in the stage).
    # The app's scripts keep theirs too: they import each other by plain name, and to a
    # browser "main.js?v=h..." and "main.js" are two modules, each with its own state.
    python3 -I - "$STAGE" <<'PY'
import hashlib, os, re, sys
stage = os.path.realpath(sys.argv[1])
attr = re.compile(r"""((?:src|href)\s*=\s*)(["'])([^"'<>\s?#$:{}]+)(?:\?v=([A-Za-z0-9._-]+))?\2""")
tags = {}
def tag(path):
    if path not in tags:
        with open(path, "rb") as f:
            tags[path] = "h" + hashlib.sha256(f.read()).hexdigest()[:8]
    return tags[path]
refs = 0
for d, _, names in os.walk(stage):
    for name in names:
        if not name.endswith(".html"):
            continue
        page = os.path.join(d, name)
        with open(page, encoding="utf-8", newline="") as f:
            text = f.read()
        def sub(m):
            global refs
            url = m.group(3)
            target = os.path.realpath(os.path.join(stage if url.startswith("/") else d, url.lstrip("/")))
            if not target.startswith(stage + os.sep) or not os.path.isfile(target) or target.endswith(".html"):
                return m.group(0)
            if target.startswith(os.path.join(stage, "app") + os.sep) and target.endswith((".js", ".mjs")):
                return m.group(0)
            refs += 1
            v = (m.group(4) + "-" if m.group(4) else "") + tag(target)
            return m.group(1) + m.group(2) + url + "?v=" + v + m.group(2)
        new = attr.sub(sub, text)
        if new != text:
            with open(page, "w", encoding="utf-8", newline="") as f:
                f.write(new)
print("    %d references in the pages now carry a content hash (%d files)" % (refs, len(tags)))
PY
  fi

  # A build id the firmware can report, so you can see which interface a board is serving
  # without trusting the flashing procedure. Content-derived, so rebuilding an unchanged
  # tree gives the same id.
  local ID
  ID=$(cd "$STAGE" && find . -type f ! -name .uiversion | LC_ALL=C sort | while IFS= read -r f; do cat "$f"; done | sha256 | cut -c1-12)
  # The gzip copies, after the id (it must not depend on the gzip at hand). -n: no name or
  # time in the header, so the same tree gives the same bytes. A copy that doesn't save a
  # tenth isn't worth its flash (which is also what leaves out an .ico that is PNG inside).
  local GZN=0 GZPLAIN=0 GZBYTES=0 GZLIST="$UI_DIR/ui-gzip.txt" z g
  : > "$GZLIST"
  if [ "$UI_GZIP" = 1 ]; then
    ( cd "$STAGE" && find . -type f \( -name '*.html' -o -name '*.css' -o -name '*.js' -o -name '*.mjs' \
        -o -name '*.json' -o -name '*.svg' -o -name '*.txt' -o -name '*.ico' \) | sed 's|^\./||' | LC_ALL=C sort ) > "$GZLIST.all"
    while IFS= read -r f; do
      gzip -9 -n -c "$STAGE/$f" > "$STAGE/$f.gz"
      z=$(fsize "$STAGE/$f"); g=$(fsize "$STAGE/$f.gz")
      if [ $((g * 10)) -le $((z * 9)) ]; then
        GZN=$((GZN + 1)); GZPLAIN=$((GZPLAIN + z)); GZBYTES=$((GZBYTES + g))
        printf '%s %s %s\n' "$z" "$g" "$f" >> "$GZLIST"
      else
        rm -f "$STAGE/$f.gz"
      fi
    done < "$GZLIST.all"
    rm -f "$GZLIST.all"
  fi

  # file count, bytes of file content, and bytes rounded up to 4 KB blocks (python3 is
  # already needed above; find -printf, du -b and wc -l padding differ on macOS)
  local COUNT BYTES BLOCKS STATS
  STATS=$(python3 -I -c 'import os,sys
n=b=k=0
for d,_,fs in os.walk(sys.argv[1]):
    for f in fs:
        z=os.path.getsize(os.path.join(d,f)); n+=1; b+=z; k+=(z+4095)//4096
print(n,b,k*4096)' "$STAGE")
  read -r COUNT BYTES BLOCKS <<< "$STATS"
  printf '%s\n' "$ID" > "$STAGE/.uiversion"

  if [ "$BYTES" -ge $((UI_PART_SIZE)) ]; then
    echo "interface is ${BYTES} bytes but the partition is $((UI_PART_SIZE)); it will not fit" >&2
    return 1
  fi

  # mklittlefs exits 0 even when it runs out of room part way ("No more free space",
  # "error adding file"), leaving an image with files missing. Its output is the only sign
  local MKOUT
  MKOUT=$("$MKL" -c "$STAGE" -b 4096 -p 256 -s "$UI_PART_SIZE" "$UI_IMAGE" 2>&1) || { echo "$MKOUT" >&2; return 1; }
  if grep -qi 'error' <<< "$MKOUT"; then
    printf '%s\n' "$MKOUT" | grep -i 'error' | head -5 >&2
    echo "interface does not fit the $((UI_PART_SIZE)) byte partition" >&2
    rm -f "$UI_IMAGE"
    return 1
  fi
  echo "=== interface image: $COUNT files, $BYTES bytes (~$BLOCKS in 4 KB blocks) of $((UI_PART_SIZE)), id $ID ==="
  echo "    $UI_IMAGE"
  if [ "$UI_GZIP" = 1 ]; then
    echo "    gzip copies: $GZN files, $GZPLAIN bytes plain go out as $GZBYTES (list: $GZLIST)"
  else
    echo "    plain files only (NOMAD_UI_GZIP=0)"
  fi
  local LEFTN LEFTB
  LEFTN=$(wc -l < "$LEFT" | tr -d ' ')
  LEFTB=$(cd "$UI_SRC" && while IFS= read -r f; do fsize "$f"; done < "$LEFT" | awk '{t += $1} END {print t + 0}')
  echo "    left on the card: $LEFTN files, $LEFTB bytes (list: $LEFT)"
}

if [ "$TARGET" = p4 ] && [ "$UIIMAGE" = 1 ]; then
  build_ui_image
fi
[ "$UIIMAGEONLY" = 1 ] && exit 0

if [ "$UIONLY" = 1 ]; then
  ESPTOOL="${ESPTOOL:-}"
  [ -n "$ESPTOOL" ] || ESPTOOL=$(find_core_tool esptool_py esptool || true)
  [ -n "$ESPTOOL" ] || { echo "esptool not found under $DATA_DIR (run --setup, or set ESPTOOL)" >&2; exit 1; }
  if [ -z "$PORT" ]; then PORT=$(detect_port); fi
  [ -n "$PORT" ] || { echo "no serial port found; pass -p PORT (e.g. /dev/ttyACM0 or /dev/cu.usbmodemXXXX)" >&2; exit 1; }
  ensure_port_access "$PORT"
  if [ "$P4BOARD" = nano ] && ! check_nano_table; then
    echo "nothing was flashed. Flash firmware and interface together once: ./build-p4.sh --nano --upload" >&2
    exit 1
  fi
  echo "=== flashing interface image only to $UI_PART_OFFSET on $PORT ==="
  "$ESPTOOL" --chip esp32p4 --port "$PORT" --baud 921600 write-flash "$UI_PART_OFFSET" "$UI_IMAGE"
  exit 0
fi

echo "=== compiling Nomad ($TARGET) ==="
echo "    sketch: $SKETCHDIR"
echo "    build:  $BUILDPATH"
"$ACLI" compile \
  --fqbn "$FQBN" \
  --build-property "compiler.cpp.extra_flags=$INCLUDES $SELFTEST_DEF" \
  --build-property "compiler.c.extra_flags=$INCLUDES $SELFTEST_DEF" \
  ${PART_HOOK:+--build-property "$PART_HOOK"} \
  --build-path "$BUILDPATH" \
  "$SKETCHDIR"

ELF="$BUILDPATH/JcorpNomadProject.ino.elf"
if [ -f "$ELF" ]; then
  TOOL=$(find "$DATA_DIR/packages/esp32/tools" -name "$SIZETOOL" -type f 2>/dev/null | head -1 || true)
  if [ -n "$TOOL" ]; then
    echo "=== static RAM (-fdata-sections + --gc-sections already applied) ==="
    "$TOOL" -A "$ELF" | awk '/\.data|\.bss|\.dram/ {print}'
  fi
  # keep the elf: a coredump only decodes against the exact build it came from
  cp -f "$ELF" "$BUILDPATH/last-good.elf" 2>/dev/null || true
fi

if [ "$UPLOAD" = 1 ]; then
  if [ -z "$PORT" ]; then PORT=$(detect_port); fi
  [ -n "$PORT" ] || { echo "no serial port found; pass -p PORT (e.g. /dev/ttyACM0 or /dev/cu.usbmodemXXXX)" >&2; exit 1; }
  # A Linux user who isn't in the dialout group can't open the port (root:dialout).
  ensure_port_access "$PORT"
  if [ "$TARGET" = p4 ] && [ "$UIIMAGE" = 1 ] && [ ! -f "$UI_IMAGE" ]; then
    echo "the interface image is missing ($UI_IMAGE); nothing was flashed" >&2
    exit 1
  fi
  echo "=== flashing $PORT ==="
  "$ACLI" upload -p "$PORT" --fqbn "$FQBN" --input-dir "$BUILDPATH" "$SKETCHDIR"

  # Firmware and interface always go on together so the two can't drift.
  if [ "$TARGET" = p4 ] && [ "$UIIMAGE" = 1 ] && [ -f "$UI_IMAGE" ]; then
    ESPTOOL="${ESPTOOL:-}"
    [ -n "$ESPTOOL" ] || ESPTOOL=$(find_core_tool esptool_py esptool || true)
    if [ -n "$ESPTOOL" ]; then
      echo "=== flashing interface image to $UI_PART_OFFSET ==="
      "$ESPTOOL" --chip esp32p4 --port "$PORT" --baud 921600 write-flash "$UI_PART_OFFSET" "$UI_IMAGE"
    else
      echo "esptool not found; the interface image was NOT flashed" >&2
    fi
  fi
fi
