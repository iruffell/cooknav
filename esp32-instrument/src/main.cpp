// Cook Navigator instrument display: shows the core's data on an ESP32-S3 480x480 touch panel, in the style of
// marine instrument heads (Raymarine i70s, B&G, Garmin GMI).  Swipe left/right for the next page, tap the top
// right corner to change day / night / red.
#include <Arduino.h>
#include "config.h"
#include "data.h"
#include "touch.h"
#include "ui.h"

static TouchController touch;

// Turns the raw touch samples into taps and horizontal swipes.
static void handleTouch() {
    static bool down = false;
    static int x0, y0, lx, ly;
    static uint32_t t0, tLast;
    TouchPoint p;
    if (touch.read(p) && p.touched) {
        if (!down) { down = true; x0 = p.x; y0 = p.y; t0 = millis(); }
        lx = p.x; ly = p.y; tLast = millis();
    } else if (down && millis() - tLast > 120) {          // no sample for a while: finger lifted
        down = false;
        int dx = lx - x0, dy = ly - y0;
        if (abs(dx) >= SWIPE_MIN_PX && abs(dx) > 2 * abs(dy)) ui_swipe(dx < 0 ? 1 : -1);
        else if (abs(dx) < 25 && abs(dy) < 25 && tLast - t0 < 900) ui_tap(x0, y0);
    }
}

void setup() {
    CONSOLE.begin(115200);
    delay(200);
    CONSOLE.println("\nCook Navigator instrument display");
    touch.begin();
    ui_init();
    net_begin();
}

void loop() {
    net_serial_poll();
    handleTouch();
    ui_update();
    delay(5);
}
