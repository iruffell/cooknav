#pragma once
#include <Arduino.h>
#include <math.h>

// This board routes Serial to its native USB port (ARDUINO_USB_CDC_ON_BOOT); the USB-serial chip on the dev cable is UART0.
#if ARDUINO_USB_CDC_ON_BOOT
#define CONSOLE Serial0
#else
#define CONSOLE Serial
#endif

// One snapshot of the boat as served by the core's /api/lite.  Missing values are NAN.
struct Inst {
    uint32_t rxMs = 0;                 // millis() of the last good response (0 = never)
    bool alive = false;                // fresh data
    bool connected = false;            // Wi-Fi up
    char status[40] = "starting";      // what the link is doing, shown when there is no data

    float sog = NAN, cog = NAN, hdgT = NAN, stw = NAN;
    float awa = NAN, aws = NAN, twa = NAN, tws = NAN, twd = NAN;
    float depth = NAN, waterT = NAN, airT = NAN, pressure = NAN, roll = NAN, pitch = NAN, rudder = NAN;
    float lat = NAN, lon = NAN, hdop = NAN;
    int sats = -1;
    float rpm = NAN, engT = NAN, engOil = NAN, engV = NAN, fuelRate = NAN, fuelPct = NAN, engHours = NAN;
    float tripNm = NAN;
    double utc = NAN;                  // epoch seconds of the boat's clock

    bool navActive = false, arrived = false;
    char wp[24] = "";
    float btw = NAN, dtw = NAN, xte = NAN, ttg = NAN, vmgWp = NAN;
    double eta = NAN;                  // epoch seconds
    float depthAlarm = NAN, xteAlarm = NAN;

    float polarPct = NAN, polarTarget = NAN;
    char alarm[64] = "";               // most urgent alarm text, "" = none
    bool alarmDanger = false;
};

constexpr int DEPTH_HIST = 120;        // one point every 5 s = 10 minutes
struct DepthHist { float v[DEPTH_HIST]; int n = 0; };

extern Inst inst;                      // written by the net task, read by the UI (single-writer; floats are atomic enough)
extern DepthHist depthHist;

void net_begin();                      // starts Wi-Fi + the polling task
void net_serial_poll();                // serial console: wifi / host / port / status / reboot
