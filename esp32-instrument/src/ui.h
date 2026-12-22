#pragma once
#include <Arduino.h>

void ui_init();                       // display, LVGL, fonts
void ui_update();                     // call often: repaints when the data or the page changed
void ui_tap(int x, int y);
void ui_swipe(int dir);               // +1 = next page (swipe left), -1 = previous
