# Cook Navigator instrument display (ESP32-S3)

A dedicated instrument head in the style of Raymarine i70s / B&G / Garmin GMI: a 480x480 touch panel that shows the
core's live data. It polls the core's `GET /api/lite` (about 2 KB, twice a second) over Wi-Fi.

Hardware: ESP32-S3 with a 480x480 ST7701 RGB panel and GT911 touch (4D Systems gen4 R8N16 / Guition 4848S040 style,
the same wiring as the weather display project). Pins are in `include/config.h`.

## Pages (swipe left / right, or tap the bottom corners)

| Page | Shows |
|---|---|
| Overview | SOG, COG, depth, TWS/TWA |
| Speed | big SOG, STW, COG, performance bar against the polar target |
| Wind | wind dial: apparent wind needle, true wind marker, AWS/TWS, AWA/TWA/TWD |
| Depth | big depth (red below the alarm depth) and a 10 minute history |
| Compass | rotating rose, COG and bearing-to-waypoint markers, rudder bar |
| Nav | BTW, DTW, cross-track scale, TTG, ETA |
| Engine | RPM gauge, coolant, oil pressure, volts, fuel rate / level, hours |
| Boat | water / air temperature, pressure, heel, pitch, rudder |
| Position | latitude, longitude, SOG, COG, GPS, UTC clock |

Tap the top right corner to cycle **DAY / NIGHT / RED** (night dims the backlight). The page and theme are remembered.
Alarms are not shown on the display (the chart and instrument pages show them). With no data the page is covered by
"NO DATA" and the reason (connecting, core not found, ...).

## Build and flash

```bash
cd esp32-instrument
~/.platformio/penv/bin/pio run -t upload        # or: pio run -t upload
~/.platformio/penv/bin/pio device monitor       # serial console, 115200
```

## Wi-Fi and core address

Settings are kept in the device's flash. Over the serial console (115200 baud):

```
wifi <ssid> <password>     saves and reboots
host cooknav.local         core hostname (mDNS .local names work) or IP; default cooknav.local
port 80                   (default)
status
reboot
```

If nothing is saved, the display reuses the Wi-Fi credentials the weather display project stored on the same device.
Alternatively copy `include/secrets.example.h` to `include/secrets.h`.

## Notes

* Text is Roboto Bold (Apache License 2.0) embedded as a subset TTF (`src/font_roboto.h`, regenerate with
  `tools/make_font.sh Roboto-Bold.ttf`) and rendered by LVGL's tiny_ttf at several sizes.
* Everything is drawn by one LVGL draw callback in `src/ui.cpp`; each page is a short function, so new pages are easy.
* Units are fixed: knots, metres, degrees C, nm.
* Data comes from the core, which gets it from the simulator or a real NMEA source, so the display shows whatever the
  Chart and Instruments pages show.
