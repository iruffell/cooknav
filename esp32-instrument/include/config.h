#ifndef CONFIG_H
#define CONFIG_H

// ---- hardware: 480x480 ST7701 RGB panel (3-wire SPI init) + GT911 touch.  Same wiring as the weather display project.
#define DISPLAY_WIDTH 480
#define DISPLAY_HEIGHT 480
#define DISPLAY_PIN_CS 39
#define DISPLAY_PIN_DC -1
#define DISPLAY_PIN_RST -1
#define DISPLAY_PIN_MOSI 47
#define DISPLAY_PIN_SCK 48
#define DISPLAY_PIN_MISO -1
#define DISPLAY_PIN_BCKL 38
#define DISPLAY_PIN_DE 18
#define DISPLAY_PIN_VSYNC 17
#define DISPLAY_PIN_HSYNC 16
#define DISPLAY_PIN_PCLK 21
#define DISPLAY_PIN_R0 11
#define DISPLAY_PIN_R1 12
#define DISPLAY_PIN_R2 13
#define DISPLAY_PIN_R3 14
#define DISPLAY_PIN_R4 0
#define DISPLAY_PIN_G0 8
#define DISPLAY_PIN_G1 20
#define DISPLAY_PIN_G2 3
#define DISPLAY_PIN_G3 46
#define DISPLAY_PIN_G4 9
#define DISPLAY_PIN_G5 10
#define DISPLAY_PIN_B0 4
#define DISPLAY_PIN_B1 5
#define DISPLAY_PIN_B2 6
#define DISPLAY_PIN_B3 7
#define DISPLAY_PIN_B4 15
#define DISPLAY_HSYNC_FRONT_PORCH 10
#define DISPLAY_HSYNC_PULSE_WIDTH 8
#define DISPLAY_HSYNC_BACK_PORCH 20
#define DISPLAY_VSYNC_FRONT_PORCH 10
#define DISPLAY_VSYNC_PULSE_WIDTH 8
#define DISPLAY_VSYNC_BACK_PORCH 10
#define TOUCH_SDA 19
#define TOUCH_SCL 45
#define TOUCH_RST -1
#define TOUCH_INT -1
#define TOUCH_GT911_PRIMARY_ADDR 0x5D
#define TOUCH_GT911_FALLBACK_ADDR 0x14
#define TOUCH_SWAP_XY 0
#define TOUCH_MIRROR_X 0
#define TOUCH_MIRROR_Y 0

// ---- behaviour
#define POLL_INTERVAL_MS 500        // how often /api/lite is fetched
#define DATA_STALE_MS 3000          // no fresh data for this long -> "NO DATA"
#define SWIPE_MIN_PX 70
#define AUTO_PAGE_MS 0              // >0 = rotate pages automatically every n ms
#define DEFAULT_CORE_HOST "cooknav.local"
#define DEFAULT_CORE_PORT 8090

#endif
