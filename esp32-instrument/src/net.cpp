#include "data.h"
#include "config.h"
#include <WiFi.h>
#include <WiFiUdp.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>

#if __has_include("secrets.h")
#include "secrets.h"
#endif

Inst inst;
DepthHist depthHist;

namespace {
Preferences prefs;
String ssid, pass, host;
uint16_t port = DEFAULT_CORE_PORT;
IPAddress coreIp;
uint32_t lastResolve = 0;

void setStatus(const char* s) { strlcpy(inst.status, s, sizeof(inst.status)); }

void loadSettings() {
    prefs.begin("cooknav", true);
    ssid = prefs.getString("ssid", "");
    pass = prefs.getString("pass", "");
    host = prefs.getString("host", "");
    port = prefs.getUShort("port", DEFAULT_CORE_PORT);
    prefs.end();
    if (ssid.isEmpty()) {                                   // reuse the credentials the weather display stored, if any
        Preferences w;
        if (w.begin("weathercfg", true)) {
            ssid = w.getString("wifi_ssid", "");
            pass = w.getString("wifi_pass", "");
            w.end();
        }
    }
#ifdef WIFI_SSID_DEFAULT
    if (ssid.isEmpty()) { ssid = WIFI_SSID_DEFAULT; pass = WIFI_PASS_DEFAULT; }
#endif
#ifdef CORE_HOST_OVERRIDE
    if (host.isEmpty()) host = CORE_HOST_OVERRIDE;
#endif
    if (host.isEmpty()) host = DEFAULT_CORE_HOST;
}

void saveSettings() {
    prefs.begin("cooknav", false);
    prefs.putString("ssid", ssid);
    prefs.putString("pass", pass);
    prefs.putString("host", host);
    prefs.putUShort("port", port);
    prefs.end();
}

// Minimal mDNS "A" lookup for name.local (ESPmDNS::queryHost can block for good).  Asks for a unicast reply so the answer
// arrives on our own UDP socket; waits at most `timeoutMs`.
bool mdnsLookup(const String& name, IPAddress& out, uint32_t timeoutMs) {
    WiFiUDP udp;
    if (!udp.begin(5355)) return false;
    uint8_t q[128]; int n = 0;
    q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 1; q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 0; q[n++] = 0;
    String labels[2] = {name, "local"};
    for (auto& l : labels) { if (l.length() > 60) { udp.stop(); return false; } q[n++] = l.length(); memcpy(q + n, l.c_str(), l.length()); n += l.length(); }
    q[n++] = 0; q[n++] = 0; q[n++] = 1; q[n++] = 0x80; q[n++] = 1;          // type A, class IN + unicast-response bit
    udp.beginPacket(IPAddress(224, 0, 0, 251), 5353); udp.write(q, n); udp.endPacket();
    uint32_t t0 = millis(), lastTx = t0;
    while (millis() - t0 < timeoutMs) {
        int len = udp.parsePacket();
        if (len > 12 && len < 512) {
            uint8_t b[512]; len = udp.read(b, sizeof b);
            int an = (b[6] << 8) | b[7], p = 12;
            for (int i = 0; i < (b[4] << 8 | b[5]) && p < len; i++) {            // skip questions
                while (p < len && b[p]) p += (b[p] & 0xC0) == 0xC0 ? 2 : b[p] + 1;
                p += (p < len && (b[p] & 0xC0) == 0xC0) ? 2 : 1; p += 4;
            }
            for (int i = 0; i < an && p + 10 < len; i++) {
                if ((b[p] & 0xC0) == 0xC0) p += 2; else { while (p < len && b[p]) p += b[p] + 1; p++; }
                int type = (b[p] << 8) | b[p + 1], rd = (b[p + 8] << 8) | b[p + 9]; p += 10;
                if (type == 1 && rd == 4 && p + 4 <= len) { out = IPAddress(b[p], b[p + 1], b[p + 2], b[p + 3]); udp.stop(); return true; }
                p += rd;
            }
        } else if (millis() - lastTx > 700) {                                    // resend the question now and then
            udp.beginPacket(IPAddress(224, 0, 0, 251), 5353); udp.write(q, n); udp.endPacket(); lastTx = millis();
        }
        delay(10);
    }
    udp.stop();
    return false;
}

// "name.local" through mDNS (lwIP's DNS does not do .local); anything else through normal DNS.  A resolved address is
// kept in flash and used again if a later lookup fails.
bool resolveCore() {
    if (host.endsWith(".local")) {
        IPAddress ip;
        if (mdnsLookup(host.substring(0, host.length() - 6), ip, 3000)) {
            coreIp = ip;
            Preferences p; p.begin("cooknav", false); p.putUInt("lastip", (uint32_t)ip); p.end();
            return true;
        }
        Preferences p; p.begin("cooknav", true); uint32_t last = p.getUInt("lastip", 0); p.end();
        if (last) { coreIp = IPAddress(last); CONSOLE.println("mDNS failed, using the last known address"); return true; }
        return false;
    }
    IPAddress ip;
    if (ip.fromString(host)) { coreIp = ip; return true; }
    if (WiFi.hostByName(host.c_str(), ip) == 1) { coreIp = ip; return true; }
    return false;
}

float num(JsonVariantConst v) { return v.isNull() ? NAN : v.as<float>(); }

void parse(JsonDocument& doc) {
    JsonObjectConst d = doc["d"], n = doc["nav"];
    Inst t = inst;                                          // copy, fill, publish in one assignment
    t.sog = num(d["sog"]); t.cog = num(d["cog"]); t.hdgT = num(d["hdg_true"]); t.stw = num(d["stw"]);
    t.awa = num(d["awa"]); t.aws = num(d["aws"]); t.twa = num(d["twa"]); t.tws = num(d["tws"]); t.twd = num(d["twd"]);
    t.depth = num(d["depth"]); t.waterT = num(d["water_temp"]); t.airT = num(d["air_temp"]);
    t.pressure = num(d["pressure"]); t.roll = num(d["roll"]); t.pitch = num(d["pitch"]); t.rudder = num(d["rudder"]);
    t.lat = num(d["lat"]); t.lon = num(d["lon"]); t.hdop = num(d["hdop"]);
    t.sats = d["sats"].isNull() ? -1 : d["sats"].as<int>();
    t.rpm = num(d["rpm"]); t.engT = num(d["eng_temp"]); t.engOil = num(d["eng_oil"]); t.engV = num(d["eng_volts"]);
    t.fuelRate = num(d["fuel_rate"]); t.fuelPct = num(d["fuel_pct"]); t.engHours = num(d["eng_hours"]);
    t.tripNm = num(doc["trip_nm"]);
    t.utc = d["utc"].isNull() ? NAN : d["utc"].as<double>();
    // the core sends the apparent wind angle signed (-180..180, negative = port); keep it as is
    t.navActive = n["active"] | false; t.arrived = n["arrived"] | false;
    strlcpy(t.wp, n["wp"]["name"] | "", sizeof(t.wp));
    t.btw = num(n["btw"]); t.dtw = num(n["dtw"]); t.xte = num(n["xte"]); t.ttg = num(n["ttg"]); t.vmgWp = num(n["vmg_wp"]);
    t.eta = n["eta"].isNull() ? NAN : n["eta"].as<double>();
    t.depthAlarm = num(doc["settings"]["depth_alarm_m"]); t.xteAlarm = num(doc["settings"]["xte_alarm_nm"]);
    t.polarPct = num(doc["polar"]["pct"]); t.polarTarget = num(doc["polar"]["target"]);
    t.alarm[0] = 0; t.alarmDanger = false;
    for (JsonObjectConst a : doc["alarms"].as<JsonArrayConst>()) {
        bool danger = strcmp(a["level"] | "", "danger") == 0;
        if (t.alarm[0] == 0 || (danger && !t.alarmDanger)) { strlcpy(t.alarm, a["text"] | "", sizeof(t.alarm)); t.alarmDanger = danger; }
    }
    t.rxMs = millis(); t.alive = true; t.connected = true;
    strlcpy(t.status, "live", sizeof(t.status));
    inst = t;

    static uint32_t lastHist = 0;
    if (millis() - lastHist >= 5000 || depthHist.n == 0) {
        lastHist = millis();
        if (depthHist.n < DEPTH_HIST) depthHist.v[depthHist.n++] = t.depth;
        else { memmove(depthHist.v, depthHist.v + 1, (DEPTH_HIST - 1) * sizeof(float)); depthHist.v[DEPTH_HIST - 1] = t.depth; }
    }
}

void netTask(void*) {
    WiFi.mode(WIFI_STA);
    WiFi.setHostname("cooknav-display");
    WiFi.setAutoReconnect(true);
    for (;;) {
        if (WiFi.status() != WL_CONNECTED) {
            inst.connected = false; inst.alive = false;
            if (ssid.isEmpty()) {
                setStatus("no Wi-Fi set: see serial");
                vTaskDelay(pdMS_TO_TICKS(1000));
                continue;
            }
            setStatus("connecting Wi-Fi");
            WiFi.begin(ssid.c_str(), pass.c_str());
            uint32_t t0 = millis();
            while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) vTaskDelay(pdMS_TO_TICKS(250));
            if (WiFi.status() != WL_CONNECTED) { WiFi.disconnect(); vTaskDelay(pdMS_TO_TICKS(3000)); continue; }
            CONSOLE.printf("Wi-Fi up, %s\n", WiFi.localIP().toString().c_str());
            lastResolve = 0; coreIp = IPAddress((uint32_t)0);
        }
        inst.connected = true;
        if (coreIp == IPAddress((uint32_t)0) || millis() - lastResolve > 300000) {
            setStatus("finding core");
            if (resolveCore()) { lastResolve = millis(); CONSOLE.printf("core at %s\n", coreIp.toString().c_str()); }
            else { setStatus("core not found"); vTaskDelay(pdMS_TO_TICKS(3000)); continue; }
        }
        uint32_t t0 = millis();
        HTTPClient http;
        http.setConnectTimeout(1500);
        http.setTimeout(2000);
        if (http.begin(coreIp.toString(), port, "/api/lite")) {
            int code = http.GET();
            if (code == 200) {
                String body = http.getString();                      // read it all first: a partial read is easier to diagnose
                JsonDocument doc;
                DeserializationError err = deserializeJson(doc, body);
                if (!err) parse(doc);
                else { setStatus("bad data"); CONSOLE.printf("json: %s (got %u of %d bytes)\n", err.c_str(), (unsigned)body.length(), http.getSize()); }
            } else {
                setStatus(code > 0 ? "core error" : "core unreachable");
                if (code <= 0) coreIp = IPAddress((uint32_t)0);       // look it up again
            }
            http.end();
        }
        if (inst.rxMs && millis() - inst.rxMs > DATA_STALE_MS) inst.alive = false;
        int32_t wait = POLL_INTERVAL_MS - (int32_t)(millis() - t0);
        vTaskDelay(pdMS_TO_TICKS(wait > 20 ? wait : 20));
    }
}
}  // namespace

void net_begin() {
    loadSettings();
    CONSOLE.printf("core: %s:%u, Wi-Fi: %s\n", host.c_str(), port, ssid.isEmpty() ? "(not set)" : ssid.c_str());
    xTaskCreatePinnedToCore(netTask, "net", 12288, nullptr, 1, nullptr, 0);
}

// Serial console (115200): wifi <ssid> <password> | host <name-or-ip> | port <n> | status | reboot
void net_serial_poll() {
    static String line;
    while (CONSOLE.available()) {
        char c = CONSOLE.read();
        if (c != '\n' && c != '\r') { if (line.length() < 160) line += c; continue; }
        line.trim();
        if (line.startsWith("wifi ")) {
            String r = line.substring(5); r.trim();
            int sp = r.indexOf(' ');
            ssid = sp < 0 ? r : r.substring(0, sp); pass = sp < 0 ? "" : r.substring(sp + 1);
            saveSettings(); CONSOLE.println("saved Wi-Fi, rebooting"); delay(300); ESP.restart();
        } else if (line.startsWith("host ")) { host = line.substring(5); host.trim(); saveSettings(); coreIp = IPAddress((uint32_t)0); CONSOLE.printf("host = %s\n", host.c_str()); }
        else if (line.startsWith("port ")) { port = line.substring(5).toInt(); saveSettings(); CONSOLE.printf("port = %u\n", port); }
        else if (line == "reboot") ESP.restart();
        else if (line == "status") CONSOLE.printf("wifi=%s ip=%s core=%s:%u (%s) status=%s alive=%d\n", ssid.c_str(), WiFi.localIP().toString().c_str(), host.c_str(), port, coreIp.toString().c_str(), inst.status, inst.alive);
        else if (line.length()) CONSOLE.println("commands: wifi <ssid> <password> | host <name-or-ip> | port <n> | status | reboot");
        line = "";
    }
}
