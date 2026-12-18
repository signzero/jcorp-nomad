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

## Licence

Upstream's `esp32-p4` branch is licensed **CC BY-NC-SA 4.0** (see `LICENSE.md`), so this
fork is too: non-commercial, attribution to Jcorp / Jstudner, share-alike.
Original work by Jcorp (Jstudner); changes in this fork by signzero.
