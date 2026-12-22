#include "ui.h"
#include <Arduino_GFX_Library.h>
#include <Preferences.h>
#include <lvgl.h>
#include <math.h>
#include "config.h"
#include "data.h"
#include "font_roboto.h"

// ============================================================================================================
// Display (480x480 ST7701 RGB panel, wired BGR) - identical to the weather display project
// ============================================================================================================
static Arduino_ESP32RGBPanel* displayBus = nullptr;
static Arduino_ST7701_RGBPanel* panel = nullptr;

static void initDisplay() {
    displayBus = new Arduino_ESP32RGBPanel(
        DISPLAY_PIN_CS, DISPLAY_PIN_SCK, DISPLAY_PIN_MOSI, DISPLAY_PIN_DE, DISPLAY_PIN_VSYNC, DISPLAY_PIN_HSYNC,
        DISPLAY_PIN_PCLK,
        DISPLAY_PIN_B0, DISPLAY_PIN_B1, DISPLAY_PIN_B2, DISPLAY_PIN_B3, DISPLAY_PIN_B4,      // wired BGR
        DISPLAY_PIN_G0, DISPLAY_PIN_G1, DISPLAY_PIN_G2, DISPLAY_PIN_G3, DISPLAY_PIN_G4, DISPLAY_PIN_G5,
        DISPLAY_PIN_R0, DISPLAY_PIN_R1, DISPLAY_PIN_R2, DISPLAY_PIN_R3, DISPLAY_PIN_R4, false);
    panel = new Arduino_ST7701_RGBPanel(
        displayBus, DISPLAY_PIN_RST, 0, true, DISPLAY_WIDTH, DISPLAY_HEIGHT,
        st7701_type1_init_operations, sizeof(st7701_type1_init_operations), false,
        DISPLAY_HSYNC_FRONT_PORCH, DISPLAY_HSYNC_PULSE_WIDTH, DISPLAY_HSYNC_BACK_PORCH,
        DISPLAY_VSYNC_FRONT_PORCH, DISPLAY_VSYNC_PULSE_WIDTH, DISPLAY_VSYNC_BACK_PORCH);
    panel->begin();
    // this panel shows inverted with INVON, and needs MDT off (see the weather display project)
    displayBus->beginWrite(); displayBus->writeCommand(0x20); displayBus->endWrite();
    displayBus->beginWrite();
    displayBus->writeCommand(0xFF); displayBus->write(0x77); displayBus->write(0x01); displayBus->write(0x00); displayBus->write(0x00); displayBus->write(0x10);
    displayBus->writeCommand(0xCD); displayBus->write(0x00);
    displayBus->endWrite();
    panel->fillScreen(BLACK);
}

static constexpr int W = DISPLAY_WIDTH, H = DISPLAY_HEIGHT;
static constexpr int BUF_LINES = 48;
alignas(64) static uint16_t drawBuf[W * BUF_LINES];
static lv_obj_t* canvas = nullptr;

static void flushCb(lv_display_t* d, const lv_area_t* a, uint8_t* px) {
    panel->draw16bitRGBBitmap(a->x1, a->y1, reinterpret_cast<uint16_t*>(px), a->x2 - a->x1 + 1, a->y2 - a->y1 + 1);
    lv_display_flush_ready(d);
}

// ============================================================================================================
// Themes and fonts
// ============================================================================================================
struct Theme { const char* name; uint32_t bg, panel, fg, dim, line, acc, acc2, warn, bad, good; uint8_t backlight; };
static const Theme THEMES[] = {
    //            name     bg        panel     fg        dim       line      acc       acc2      warn      bad       good      bl
    {"DAY",   0x000000, 0x0B0F14, 0xFFFFFF, 0x8A97A6, 0x2A3440, 0x39C0FF, 0xFFC247, 0xFFB020, 0xFF4040, 0x3DDC84, 255},
    {"NIGHT", 0x000000, 0x07090B, 0xB8C4CF, 0x5A6672, 0x1C232B, 0x2A8FBF, 0xB88A30, 0xB07818, 0xC03030, 0x2AA866, 110},
    {"RED",   0x000000, 0x0A0000, 0xD02020, 0x802020, 0x300808, 0xD02020, 0xC04010, 0xC04010, 0xFF2020, 0x902020, 70},
};
static int themeIdx = 0;
static const Theme* T = &THEMES[0];
static lv_color_t C(uint32_t hex) { return lv_color_hex(hex); }

enum FontSz { F14, F18, F24, F36, F56, F88, F140, FCOUNT };
static const lv_font_t* fonts[FCOUNT];

static void initFonts() {
    static const int px[FCOUNT] = {14, 18, 24, 36, 56, 88, 140};
    static const size_t cache[FCOUNT] = {96, 96, 96, 96, 64, 32, 16};    // glyphs kept per font (LRU)
    for (int i = 0; i < FCOUNT; i++) {
        lv_font_t* f = lv_tiny_ttf_create_data_ex(roboto_bold_ttf, roboto_bold_ttf_len, px[i], LV_FONT_KERNING_NONE, cache[i]);
        fonts[i] = f ? f : (px[i] >= 56 ? &lv_font_montserrat_48 : &lv_font_montserrat_20);
        if (!f) Serial.printf("font %d: using fallback\n", px[i]);
    }
}

// ============================================================================================================
// Drawing helpers (everything is drawn from one LV_EVENT_DRAW_MAIN callback)
// ============================================================================================================
static lv_layer_t* L = nullptr;
enum Al { LEFT, CENTER, RIGHT };

static void rect(int x, int y, int w, int h, lv_color_t fill, int radius = 0, lv_color_t border = lv_color_black(), int bw = 0, lv_opa_t opa = LV_OPA_COVER) {
    lv_draw_rect_dsc_t d; lv_draw_rect_dsc_init(&d);
    d.bg_color = fill; d.bg_opa = opa; d.radius = radius;
    d.border_color = border; d.border_width = bw; d.border_opa = bw ? LV_OPA_COVER : LV_OPA_TRANSP;
    lv_area_t a = {x, y, x + w - 1, y + h - 1};
    lv_draw_rect(L, &d, &a);
}
static void line(float x1, float y1, float x2, float y2, int w, lv_color_t c, bool round = true) {
    lv_draw_line_dsc_t d; lv_draw_line_dsc_init(&d);
    d.p1.x = x1; d.p1.y = y1; d.p2.x = x2; d.p2.y = y2; d.width = w; d.color = c; d.round_start = d.round_end = round;
    lv_draw_line(L, &d);
}
// compass-style degrees: 0 = up, clockwise
static void arcc(int cx, int cy, int r, int w, float a0, float a1, lv_color_t c) {
    lv_draw_arc_dsc_t d; lv_draw_arc_dsc_init(&d);
    d.color = c; d.width = w; d.center.x = cx; d.center.y = cy; d.radius = r;
    float s = fmodf(a0 - 90.0f + 720.0f, 360.0f), e = fmodf(a1 - 90.0f + 720.0f, 360.0f);
    d.start_angle = s; d.end_angle = e;
    lv_draw_arc(L, &d);
}
static void tri(float x1, float y1, float x2, float y2, float x3, float y3, lv_color_t c) {
    lv_draw_triangle_dsc_t d; lv_draw_triangle_dsc_init(&d);
    d.p[0].x = x1; d.p[0].y = y1; d.p[1].x = x2; d.p[1].y = y2; d.p[2].x = x3; d.p[2].y = y3; d.color = c; d.opa = LV_OPA_COVER;
    lv_draw_triangle(L, &d);
}
static void dot(float cx, float cy, int r, lv_color_t c) { rect((int)(cx - r), (int)(cy - r), 2 * r, 2 * r, c, r); }
static inline float px_(float cx, float r, float deg) { return cx + r * sinf(deg * (float)M_PI / 180.0f); }
static inline float py_(float cy, float r, float deg) { return cy - r * cosf(deg * (float)M_PI / 180.0f); }

// text in the box (x,y,w,h), vertically centred; the whole string is drawn on one line
static void text(const char* s, int x, int y, int w, int h, FontSz f, lv_color_t c, Al al = CENTER) {
    lv_draw_label_dsc_t d; lv_draw_label_dsc_init(&d);
    d.text = s; d.text_local = 1; d.font = fonts[f]; d.color = c;
    d.align = al == LEFT ? LV_TEXT_ALIGN_LEFT : al == RIGHT ? LV_TEXT_ALIGN_RIGHT : LV_TEXT_ALIGN_CENTER;
    int lh = lv_font_get_line_height(fonts[f]);
    lv_area_t a = {x, y + (h - lh) / 2, x + w - 1, y + (h - lh) / 2 + lh};
    lv_draw_label(L, &d, &a);
}
static int fh(FontSz f) { return lv_font_get_line_height(fonts[f]); }

// ---- number formatting
static char fbuf[10][24];
static int fi = 0;
static char* nb() { fi = (fi + 1) % 10; return fbuf[fi]; }
static const char* num(float v, int dec) { char* b = nb(); if (isnan(v)) strcpy(b, "---"); else snprintf(b, 24, "%.*f", dec, v); return b; }
static const char* ang(float v) { char* b = nb(); if (isnan(v)) strcpy(b, "---"); else snprintf(b, 24, "%03d", (int)lroundf(fmodf(fmodf(v, 360) + 360, 360)) % 360); return b; }
static float wrap180(float a) { a = fmodf(a + 180.0f, 360.0f); if (a < 0) a += 360.0f; return a - 180.0f; }
static const char* rel(float v) {                      // "35°S" / "35°P" (starboard / port)
    char* b = nb(); if (isnan(v)) { strcpy(b, "---"); return b; }
    float a = wrap180(v); snprintf(b, 24, "%d\xC2\xB0%s", (int)lroundf(fabsf(a)), a < -0.5f ? "P" : a > 0.5f ? "S" : ""); return b;
}
static const char* dur(float s) {                      // hh:mm or d hh
    char* b = nb(); if (isnan(s) || s < 0) { strcpy(b, "--:--"); return b; }
    int m = (int)(s / 60); if (m >= 6000) strcpy(b, ">99h"); else snprintf(b, 24, "%d:%02d", m / 60, m % 60); return b;
}
static const char* clk(double epoch, bool secs = false) {
    char* b = nb(); if (isnan(epoch)) { strcpy(b, secs ? "--:--:--" : "--:--"); return b; }
    time_t t = (time_t)epoch; struct tm tm; gmtime_r(&t, &tm);
    if (secs) snprintf(b, 24, "%02d:%02d:%02d", tm.tm_hour, tm.tm_min, tm.tm_sec); else snprintf(b, 24, "%02d:%02d", tm.tm_hour, tm.tm_min);
    return b;
}
static const char* latlon(float v, bool lat) {
    char* b = nb(); if (isnan(v)) { strcpy(b, "---"); return b; }
    float a = fabsf(v); int d = (int)a; float m = (a - d) * 60;
    snprintf(b, 24, lat ? "%02d\xC2\xB0%06.3f' %c" : "%03d\xC2\xB0%06.3f' %c", d, m, lat ? (v >= 0 ? 'N' : 'S') : (v >= 0 ? 'E' : 'W')); return b;
}

// a labelled data cell: label top-left, big value centred, unit bottom-right, optional sub-line bottom-left
static void cell(int x, int y, int w, int h, const char* label, const char* val, const char* unit, FontSz vf, const char* sub = nullptr,
                 lv_color_t vc = lv_color_white(), bool useThemeFg = true) {
    rect(x, y, w, h, C(T->panel), 10, C(T->line), 1);
    text(label, x + 12, y + 6, w - 24, fh(F18), F18, C(T->dim), LEFT);
    int top = y + 6 + fh(F18) - 4, bot = y + h - (sub || unit ? fh(F18) + 2 : 6);
    text(val, x + 6, top, w - 12 - (unit && *unit && vf >= F88 ? 0 : 0), bot - top, vf, useThemeFg ? C(T->fg) : vc, CENTER);
    if (unit && *unit) text(unit, x + 8, y + h - fh(F18) - 6, w - 20, fh(F18), F18, C(T->dim), RIGHT);
    if (sub && *sub) text(sub, x + 12, y + h - fh(F18) - 6, w - 24 - (unit ? 70 : 0), fh(F18), F18, C(T->dim), LEFT);
}

// ============================================================================================================
// Pages
// ============================================================================================================
static const int TOP = 46, BOTTOM = 450;                      // content area
static const int CW = W - 16;

static void pageOverview() {
    int w = (W - 24) / 2, h = (BOTTOM - TOP - 8) / 2;
    cell(8, TOP, w, h, "SOG", num(inst.sog, 1), "kn", F88);
    cell(16 + w, TOP, w, h, "COG", ang(inst.cog), "\xC2\xB0T", F88);
    bool shallow = !isnan(inst.depth) && !isnan(inst.depthAlarm) && inst.depthAlarm > 0 && inst.depth < inst.depthAlarm;
    cell(8, TOP + h + 8, w, h, "DEPTH", num(inst.depth, 1), "m", F88, nullptr, C(T->bad), !shallow);
    char sub[32]; snprintf(sub, sizeof sub, "TWA %s", rel(inst.twa));
    cell(16 + w, TOP + h + 8, w, h, "TWS", num(inst.tws, 1), "kn", F88, sub);
}

static void pageSpeed() {
    cell(8, TOP, CW, 210, "SPEED OVER GROUND", num(inst.sog, 1), "kn", F140);
    int w = (W - 24) / 2;
    cell(8, TOP + 218, w, 100, "STW", num(inst.stw, 1), "kn", F56);
    cell(16 + w, TOP + 218, w, 100, "COG", ang(inst.cog), "\xC2\xB0T", F56);
    // performance against the polar target
    int y = TOP + 326, h = BOTTOM - y;
    rect(8, y, CW, h, C(T->panel), 10, C(T->line), 1);
    char s[48];
    snprintf(s, sizeof s, "POLAR TARGET %s kn", num(inst.polarTarget, 1)); text(s, 20, y + 6, 300, fh(F18), F18, C(T->dim), LEFT);
    snprintf(s, sizeof s, "%s %%", num(inst.polarPct, 0)); text(s, W - 160, y + 6, 140, fh(F18), F18, C(T->fg), RIGHT);
    int bx = 20, bw = CW - 24, by = y + h - 30;
    rect(bx, by, bw, 14, C(T->line), 7);
    if (!isnan(inst.polarPct)) {
        float p = fminf(inst.polarPct, 110.0f) / 110.0f;
        rect(bx, by, (int)(bw * p), 14, C(inst.polarPct >= 95 ? T->good : inst.polarPct >= 80 ? T->acc2 : T->warn), 7);
        rect(bx + (int)(bw * 100.0f / 110.0f), by - 4, 2, 22, C(T->fg));
    }
}

static void pageWind() {
    int cx = W / 2, cy = 236, R = 188;
    float awa = isnan(inst.awa) ? 0 : wrap180(inst.awa), twa = isnan(inst.twa) ? 0 : wrap180(inst.twa);
    arcc(cx, cy, R, 3, 0, 359.9f, C(T->line));
    arcc(cx, cy, R - 7, 9, 28, 150, C(T->good));            // starboard sector
    arcc(cx, cy, R - 7, 9, 210, 332, C(T->bad));            // port sector
    for (int a = 0; a < 360; a += 10) {                       // ticks
        bool maj = a % 30 == 0;
        float r1 = R - (maj ? 30 : 20);
        line(px_(cx, R - 14, a), py_(cy, R - 14, a), px_(cx, r1 - 2, a), py_(cy, r1 - 2, a), maj ? 3 : 1, C(maj ? T->fg : T->dim), false);
    }
    for (int a = 30; a <= 150; a += 30) {                    // angle labels, mirrored port / starboard
        char s[8]; snprintf(s, sizeof s, "%d", a);
        for (int side = -1; side <= 1; side += 2) {
            float ta = side * a, lx = px_(cx, R - 52, ta), ly = py_(cy, R - 52, ta);
            text(s, (int)lx - 24, (int)ly - 12, 48, 24, F18, C(T->dim));
        }
    }
    // true wind marker (outside the ring) and apparent wind needle
    tri(px_(cx, R + 2, twa), py_(cy, R + 2, twa), px_(cx, R + 24, twa - 4), py_(cy, R + 24, twa - 4), px_(cx, R + 24, twa + 4), py_(cy, R + 24, twa + 4), C(T->acc));
    line(cx, cy, px_(cx, R - 36, twa), py_(cy, R - 36, twa), 3, C(T->acc));
    line(px_(cx, 62, awa), py_(cy, 62, awa), px_(cx, R - 24, awa), py_(cy, R - 24, awa), 6, C(T->fg));
    tri(px_(cx, R - 8, awa), py_(cy, R - 8, awa), px_(cx, R - 44, awa - 5), py_(cy, R - 44, awa - 5), px_(cx, R - 44, awa + 5), py_(cy, R - 44, awa + 5), C(T->fg));
    // bow marker
    tri(cx, cy - R - 6, cx - 8, cy - R - 22, cx + 8, cy - R - 22, C(T->dim));
    // centre read-outs
    rect(cx - 74, cy - 70, 148, 140, C(T->bg), 14, C(T->line), 1);
    text("AWS", cx - 70, cy - 66, 140, fh(F14), F14, C(T->dim));
    text(num(inst.aws, 1), cx - 70, cy - 52, 140, 64, F56, C(T->fg));
    text("TWS", cx - 70, cy + 14, 140, fh(F14), F14, C(T->acc));
    text(num(inst.tws, 1), cx - 70, cy + 26, 140, 42, F36, C(T->acc));
    char s[64];
    snprintf(s, sizeof s, "AWA %s", rel(inst.awa)); text(s, 12, 428, 150, 26, F24, C(T->fg), LEFT);
    snprintf(s, sizeof s, "TWA %s", rel(inst.twa)); text(s, 165, 428, 150, 26, F24, C(T->acc), CENTER);
    snprintf(s, sizeof s, "TWD %s\xC2\xB0", ang(inst.twd)); text(s, W - 162, 428, 150, 26, F24, C(T->dim), RIGHT);
}

static void pageDepth() {
    bool shallow = !isnan(inst.depth) && !isnan(inst.depthAlarm) && inst.depthAlarm > 0 && inst.depth < inst.depthAlarm;
    rect(8, TOP, CW, 200, C(T->panel), 10, C(shallow ? T->bad : T->line), shallow ? 3 : 1);
    text("DEPTH", 20, TOP + 6, 200, fh(F18), F18, C(T->dim), LEFT);
    text(num(inst.depth, 1), 8, TOP + 20, CW - 40, 170, F140, C(shallow ? T->bad : T->fg));
    text("m", W - 80, TOP + 160, 60, fh(F24), F24, C(T->dim), RIGHT);
    // 10 minute history
    int y = TOP + 208, h = BOTTOM - y;
    rect(8, y, CW, h, C(T->panel), 10, C(T->line), 1);
    text("LAST 10 MIN", 20, y + 6, 200, fh(F18), F18, C(T->dim), LEFT);
    int n = depthHist.n; if (n < 2) return;
    float lo = 1e9, hi = -1e9;
    for (int i = 0; i < n; i++) if (!isnan(depthHist.v[i])) { lo = fminf(lo, depthHist.v[i]); hi = fmaxf(hi, depthHist.v[i]); }
    if (lo > hi) return;
    if (hi - lo < 4) { float m = (hi + lo) / 2; lo = m - 2; hi = m + 2; }
    if (lo < 0) lo = 0;
    int gx = 20, gw = CW - 24, gy = y + 34, gh = h - 46;
    for (int i = 0; i < n; i++) {
        float v = depthHist.v[i]; if (isnan(v)) continue;
        int bh = (int)((v - lo) / (hi - lo) * gh); if (bh < 2) bh = 2;
        int bx = gx + (int)((float)i * gw / DEPTH_HIST);
        rect(bx, gy + gh - bh, (gw / DEPTH_HIST) > 2 ? gw / DEPTH_HIST - 1 : 2, bh, C(T->acc));
    }
    if (!isnan(inst.depthAlarm) && inst.depthAlarm > lo && inst.depthAlarm < hi) {
        int ay = gy + gh - (int)((inst.depthAlarm - lo) / (hi - lo) * gh); line(gx, ay, gx + gw, ay, 2, C(T->bad), false);
    }
    char s[24]; snprintf(s, sizeof s, "%.1f", hi); text(s, W - 120, y + 6, 100, fh(F18), F18, C(T->dim), RIGHT);
    snprintf(s, sizeof s, "%.1f", lo); text(s, W - 120, y + h - fh(F18) - 4, 100, fh(F18), F18, C(T->dim), RIGHT);
}

static void pageCompass() {
    int cx = W / 2, cy = 214, R = 176;
    float hdg = isnan(inst.hdgT) ? 0 : inst.hdgT;
    arcc(cx, cy, R, 3, 0, 359.9f, C(T->line));
    static const char* card[] = {"N", "NE", "E", "SE", "S", "SW", "W", "NW"};
    for (int a = 0; a < 360; a += 5) {
        float s = a - hdg;                                      // screen angle: heading at the top
        bool maj = a % 30 == 0, mid = a % 10 == 0;
        float r1 = R - (maj ? 26 : mid ? 16 : 9);
        line(px_(cx, R - 2, s), py_(cy, R - 2, s), px_(cx, r1, s), py_(cy, r1, s), maj ? 3 : 1, C(maj ? T->fg : T->dim), false);
        if (a % 45 == 0) { text(card[a / 45], (int)px_(cx, R - 46, s) - 24, (int)py_(cy, R - 46, s) - 14, 48, 28, F24, C(a == 0 ? T->bad : T->fg)); }
        else if (a % 30 == 0) { char b[8]; snprintf(b, sizeof b, "%d", a); text(b, (int)px_(cx, R - 44, s) - 24, (int)py_(cy, R - 44, s) - 10, 48, 20, F14, C(T->dim)); }
    }
    tri(cx, cy - R + 2, cx - 11, cy - R - 20, cx + 11, cy - R - 20, C(T->acc2));      // lubber line
    if (!isnan(inst.cog)) {                                                            // course over ground marker
        float s = inst.cog - hdg;
        tri(px_(cx, R + 4, s), py_(cy, R + 4, s), px_(cx, R + 24, s - 4), py_(cy, R + 24, s - 4), px_(cx, R + 24, s + 4), py_(cy, R + 24, s + 4), C(T->acc));
    }
    if (inst.navActive && !isnan(inst.btw)) {                                          // bearing to waypoint
        float s = inst.btw - hdg;
        dot(px_(cx, R - 8, s), py_(cy, R - 8, s), 7, C(T->warn));
    }
    text("HEADING \xC2\xB0T", cx - 90, cy - 78, 180, 22, F18, C(T->dim));
    text(ang(inst.hdgT), cx - 120, cy - 56, 240, 100, F88, C(T->fg));
    char s[40]; snprintf(s, sizeof s, "COG %s\xC2\xB0", ang(inst.cog)); text(s, cx - 90, cy + 46, 180, 26, F24, C(T->acc));
    // rudder
    int by = 420, bx = 40, bw = W - 80;
    rect(bx, by, bw, 14, C(T->line), 7);
    line(bx + bw / 2, by - 6, bx + bw / 2, by + 20, 2, C(T->dim), false);
    if (!isnan(inst.rudder)) {
        float r = fmaxf(-30.0f, fminf(30.0f, inst.rudder)) / 30.0f;
        int xm = bx + bw / 2, xe = xm + (int)(r * bw / 2);
        rect(xm < xe ? xm : xe, by, abs(xe - xm) + 1, 14, C(r < 0 ? T->bad : T->good), 7);
        dot(xe, by + 7, 10, C(T->fg));
    }
    snprintf(s, sizeof s, "RUDDER %s\xC2\xB0", num(fabsf(inst.rudder), 0)); text(s, bx, by - 30, 200, 24, F18, C(T->dim), LEFT);
}

static void pageNav() {
    if (!inst.navActive) {
        rect(8, TOP, CW, BOTTOM - TOP, C(T->panel), 10, C(T->line), 1);
        text("NO ACTIVE ROUTE", 8, TOP, CW, BOTTOM - TOP - 30, F36, C(T->dim));
        text("set a route on the chart", 8, TOP + 40, CW, BOTTOM - TOP - 30, F18, C(T->dim));
        return;
    }
    int w = (W - 24) / 2;
    char sub[40]; snprintf(sub, sizeof sub, "to %s", inst.wp);
    cell(8, TOP, w, 112, "BTW", ang(inst.btw), "\xC2\xB0T", F56, sub);
    cell(16 + w, TOP, w, 112, "DTW", num(inst.dtw, inst.dtw < 10 ? 2 : 1), "nm", F56);
    // cross-track: needle on a +/- scale
    int y = TOP + 120, h = 112;
    rect(8, y, CW, h, C(T->panel), 10, C(T->line), 1);
    text("CROSS TRACK", 20, y + 6, 200, fh(F18), F18, C(T->dim), LEFT);
    float lim = (!isnan(inst.xteAlarm) && inst.xteAlarm > 0) ? inst.xteAlarm : 0.25f;
    int sx = 40, sw = CW - 64, my = y + 62;
    line(sx, my, sx + sw, my, 3, C(T->line), false);
    for (int i = -2; i <= 2; i++) line(sx + sw / 2 + i * sw / 4, my - 14, sx + sw / 2 + i * sw / 4, my + 14, i == 0 ? 3 : 2, C(i == 0 ? T->fg : T->dim), false);
    if (!isnan(inst.xte)) {
        float f = fmaxf(-1.0f, fminf(1.0f, inst.xte / (lim * 2)));        // + = boat is right of the line -> needle moves to the left
        int nx = sx + sw / 2 - (int)(f * sw / 2);
        bool bad = fabsf(inst.xte) > lim;
        tri(nx, my - 20, nx - 11, my - 40, nx + 11, my - 40, C(bad ? T->bad : T->acc));
        line(nx, my - 20, nx, my + 20, 4, C(bad ? T->bad : T->acc));
        char s[40]; snprintf(s, sizeof s, "%s nm  %s", num(fabsf(inst.xte), 2), inst.xte > 0.005f ? "steer port" : inst.xte < -0.005f ? "steer stbd" : "on track");
        text(s, 20, y + h - fh(F24) - 4, CW - 24, fh(F24), F24, C(bad ? T->bad : T->fg), RIGHT);
    }
    int y2 = y + h + 8;
    cell(8, y2, w, BOTTOM - y2, "TTG", dur(inst.ttg), "h:mm", F56);
    cell(16 + w, y2, w, BOTTOM - y2, "ETA", clk(inst.eta), "UTC", F56, inst.arrived ? "ARRIVED" : nullptr);
}

static void pageEngine() {
    int cx = W / 2, cy = 168, R = 118;
    bool has = !isnan(inst.rpm), run = has && inst.rpm > 0;
    const float MAXR = 3600.0f, A0 = -120.0f, A1 = 120.0f;
    auto rpmAng = [&](float v) { return A0 + (A1 - A0) * fmaxf(0.0f, fminf(1.0f, v / MAXR)); };
    arcc(cx, cy, R, 14, A0, A1, C(T->line));
    arcc(cx, cy, R, 14, rpmAng(3000), A1, C(T->bad));
    if (run) arcc(cx, cy, R, 14, A0, rpmAng(inst.rpm), C(inst.rpm > 3000 ? T->bad : T->acc));
    for (int v = 0; v <= 3600; v += 600) {
        float a = rpmAng(v); char s[8]; snprintf(s, sizeof s, "%d", v / 100);
        text(s, (int)px_(cx, R - 26, a) - 20, (int)py_(cy, R - 26, a) - 10, 40, 20, F14, C(T->dim));
    }
    text(has ? num(inst.rpm, 0) : "---", cx - 100, cy - 48, 200, 76, F56, C(T->fg));
    text("RPM x1", cx - 60, cy + 14, 120, 20, F14, C(T->dim));
    text(!has ? "NO ENGINE DATA" : run ? "RUNNING" : "STOPPED", cx - 100, cy + 34, 200, 26, F18, C(run ? T->good : T->dim));
    int w = (W - 32) / 3, h = 74, y1 = TOP + 250, y2 = y1 + h + 6;
    bool hot = run && !isnan(inst.engT) && inst.engT > 95, lowOil = run && !isnan(inst.engOil) && inst.engOil < 100;
    cell(8, y1, w, h, "COOLANT", num(inst.engT, 0), "\xC2\xB0""C", F36, nullptr, C(T->bad), !hot);
    cell(16 + w, y1, w, h, "OIL", num(inst.engOil, 0), "kPa", F36, nullptr, C(T->bad), !lowOil);
    cell(24 + 2 * w, y1, w, h, "VOLTS", num(inst.engV, 1), "V", F36);
    cell(8, y2, w, h, "FUEL RATE", num(inst.fuelRate, 1), "L/h", F36);
    cell(16 + w, y2, w, h, "FUEL", num(inst.fuelPct, 0), "%", F36);
    cell(24 + 2 * w, y2, w, h, "HOURS", num(inst.engHours, 1), "h", F36);
}

static void pageBoat() {
    int w = (W - 24) / 2, h = (BOTTOM - TOP - 16) / 3;
    cell(8, TOP, w, h, "WATER TEMP", num(inst.waterT, 1), "\xC2\xB0""C", F56);
    cell(16 + w, TOP, w, h, "AIR TEMP", num(inst.airT, 1), "\xC2\xB0""C", F56);
    cell(8, TOP + h + 8, w, h, "PRESSURE", num(inst.pressure, 0), "hPa", F56);
    char s[24]; snprintf(s, sizeof s, "%s", isnan(inst.roll) ? "" : inst.roll < -0.5f ? "port" : inst.roll > 0.5f ? "stbd" : "");
    cell(16 + w, TOP + h + 8, w, h, "HEEL", num(fabsf(inst.roll), 1), "\xC2\xB0", F56, s);
    snprintf(s, sizeof s, "%s", isnan(inst.pitch) ? "" : inst.pitch > 0 ? "bow up" : "bow down");
    cell(8, TOP + 2 * (h + 8), w, h, "PITCH", num(fabsf(inst.pitch), 1), "\xC2\xB0", F56, s);
    snprintf(s, sizeof s, "%s", isnan(inst.rudder) ? "" : inst.rudder < -0.5f ? "port" : inst.rudder > 0.5f ? "stbd" : "midships");
    cell(16 + w, TOP + 2 * (h + 8), w, h, "RUDDER", num(fabsf(inst.rudder), 1), "\xC2\xB0", F56, s);
}

static void pagePosition() {
    cell(8, TOP, CW, 110, "LATITUDE", latlon(inst.lat, true), "", F56);
    cell(8, TOP + 118, CW, 110, "LONGITUDE", latlon(inst.lon, false), "", F56);
    int w = (W - 32) / 3, y = TOP + 236, h = 92;
    cell(8, y, w, h, "SOG", num(inst.sog, 1), "kn", F36);
    cell(16 + w, y, w, h, "COG", ang(inst.cog), "\xC2\xB0T", F36);
    char s[24]; snprintf(s, sizeof s, "HDOP %s", num(inst.hdop, 1));
    cell(24 + 2 * w, y, w, h, "GPS", inst.sats < 0 ? "---" : num((float)inst.sats, 0), "sat", F36, s);
    cell(8, y + h + 8, CW, BOTTOM - y - h - 8, "UTC", clk(inst.utc, true), "", F56, nullptr);
}

struct Page { const char* title; void (*draw)(); };
static const Page PAGES[] = {
    {"OVERVIEW", pageOverview}, {"SPEED", pageSpeed}, {"WIND", pageWind}, {"DEPTH", pageDepth}, {"COMPASS", pageCompass},
    {"NAV", pageNav}, {"ENGINE", pageEngine}, {"BOAT", pageBoat}, {"POSITION", pagePosition},
};
static constexpr int NPAGES = sizeof(PAGES) / sizeof(PAGES[0]);
static int page = 0;
static bool dirty = true;

// ---- header, footer and the "no data" cover
static void chrome() {
    bool alarm = inst.alive && inst.alarm[0];
    if (alarm) {
        rect(0, 0, W, 40, C(inst.alarmDanger ? T->bad : T->warn));
        text(inst.alarm, 10, 0, W - 20, 40, F24, C(0x000000), LEFT);
    } else {
        text(PAGES[page].title, 14, 0, 240, 40, F24, C(T->dim), LEFT);
        dot(W / 2 + 40, 20, 6, C(inst.alive ? T->good : T->bad));
        text(THEMES[themeIdx].name, W - 110, 0, 96, 40, F18, C(T->dim), RIGHT);
    }
    line(0, 41, W, 41, 1, C(T->line), false);
    int gap = 18, x0 = W / 2 - (NPAGES - 1) * gap / 2;
    for (int i = 0; i < NPAGES; i++) dot(x0 + i * gap, 466, i == page ? 5 : 3, C(i == page ? T->fg : T->line));
}
static void noData() {
    rect(0, TOP, W, BOTTOM - TOP, C(T->bg), 0, lv_color_black(), 0, 215);
    text("NO DATA", 0, 170, W, 60, F56, C(T->bad));
    text(inst.status, 0, 236, W, 32, F24, C(T->dim));
}

static void drawCb(lv_event_t* e) {
    L = lv_event_get_layer(e);
    rect(0, 0, W, H, C(T->bg));
    PAGES[page].draw();
    if (!inst.alive) noData();
    chrome();
}

// ============================================================================================================
// Public
// ============================================================================================================
static void applyTheme() {
    T = &THEMES[themeIdx];
    ledcWrite(0, T->backlight);
    dirty = true;
}
static void savePrefs() { Preferences p; p.begin("cooknav", false); p.putUChar("page", page); p.putUChar("theme", themeIdx); p.end(); }

void ui_init() {
    ledcSetup(0, 5000, 8); ledcAttachPin(DISPLAY_PIN_BCKL, 0); ledcWrite(0, 255);
    initDisplay();
    lv_init();
    lv_tick_set_cb([]() -> uint32_t { return millis(); });
    lv_display_t* disp = lv_display_create(W, H);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    lv_display_set_flush_cb(disp, flushCb);
    lv_display_set_buffers(disp, drawBuf, nullptr, sizeof(drawBuf), LV_DISPLAY_RENDER_MODE_PARTIAL);
    initFonts();
    canvas = lv_obj_create(lv_screen_active());
    lv_obj_remove_style_all(canvas);
    lv_obj_set_size(canvas, W, H);
    lv_obj_set_pos(canvas, 0, 0);
    lv_obj_set_scrollbar_mode(canvas, LV_SCROLLBAR_MODE_OFF);
    lv_obj_add_event_cb(canvas, drawCb, LV_EVENT_DRAW_MAIN, nullptr);
    Preferences p; p.begin("cooknav", true);
    page = p.getUChar("page", 0) % NPAGES; themeIdx = p.getUChar("theme", 0) % 3; p.end();
    applyTheme();
}

void ui_update() {
    static uint32_t last = 0, lastRx = 0;
    uint32_t now = millis();
    bool fresh = inst.rxMs != lastRx;
    static bool wasAlive = false;
    if (fresh || inst.alive != wasAlive || now - last > 1000) {              // new data, link change, or a 1 s refresh
        if ((fresh && now - last >= 150) || inst.alive != wasAlive || now - last > 1000) { dirty = true; }
    }
    if (dirty) { lastRx = inst.rxMs; wasAlive = inst.alive; last = now; dirty = false; lv_obj_invalidate(canvas); }
    lv_timer_handler();
}

void ui_swipe(int dir) { page = (page + dir + NPAGES) % NPAGES; savePrefs(); dirty = true; }
void ui_tap(int x, int y) {
    if (y < 44 && x > W - 130) { themeIdx = (themeIdx + 1) % 3; applyTheme(); savePrefs(); return; }
    if (y > 440) { page = (page + (x < W / 2 ? -1 : 1) + NPAGES) % NPAGES; savePrefs(); dirty = true; return; }
    if (y < 44 && x < 130) { page = (page + NPAGES - 1) % NPAGES; savePrefs(); dirty = true; return; }
}
