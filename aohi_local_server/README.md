# AOHI Local Server — Home Assistant add-on

Run AOHI smart chargers **entirely on your own network**, with no cloud account and no internet
dependency.

## Install

[![Add this add-on repository to your Home Assistant instance.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Flouisremi%2Fha-aohi-local-server)

The button adds this repository to your add-on store. Then install **AOHI Local Server** and start
it.

If the button does nothing — it relies on [My Home Assistant](https://my.home-assistant.io/),
which has to be enabled on your instance — add it by hand instead:

1. In Home Assistant: **Settings → Add-ons → Add-on Store**
2. Top-right menu → **Repositories** → add
   `https://github.com/louisremi/ha-aohi-local-server`
3. Install **AOHI Local Server**, then start it

The add-on is installed from a prebuilt multi-arch image (`amd64` and `aarch64`), built from this
repository by GitHub Actions on every release, so nothing is compiled on your machine.

Then pair a charger to it (see below) and add it to Home Assistant with the
[AOHI Smart Charger integration](https://github.com/louisremi/ha-aohi-charger), choosing
**Local server** when asked.

## What it is for

The [AOHI Smart Charger integration](https://github.com/louisremi/ha-aohi-charger) normally talks
to AOHI's cloud. This add-on replaces that cloud: the charger connects here instead, so control
keeps working when AOHI's servers or your internet connection are unavailable.

It is **entirely optional**. The integration works fine against the cloud without it.

### Which chargers

Only AOHI's **WiFi** chargers can use it, such as the Future AI 280W Smart Desktop Charger
(`AOC-C022`): this add-on stands in for the cloud they connect to over WiFi.

The **240W Smart Charger (`AOC-C025`) has no WiFi** and never connects to a server; the AOHI app
drives it over Bluetooth. It needs no add-on at all: the
[AOHI Smart Charger integration](https://github.com/louisremi/ha-aohi-charger) talks to it
directly, through a Bluetooth adapter or an
[ESPHome Bluetooth proxy](https://esphome.io/components/bluetooth_proxy.html) near it. Don't try
to provision it with the tool below; it has nothing to point anywhere.

## Before you start — this is not reversible in place

Pointing a charger at this add-on requires a **factory reset and Bluetooth reprovisioning**, and
afterwards it will no longer work with the official AOHI mobile app. Going back means another
factory reset and re-adding it in the app.

A charger provisioned here is also **committed to this address**. If the add-on is stopped, or the
machine running Home Assistant is off, that charger has nothing to talk to and is simply
unreachable until it comes back. Consider keeping a second charger on the cloud while you decide
whether this suits you.

## Pairing a charger

1. Start the add-on and read its log; it prints the address to use.
2. Put the charger into pairing mode so it advertises over Bluetooth — a short press is enough.
   New endpoints are only committed when the charger completes its WiFi setup, so the tool sends
   your WiFi credentials straight after them; run its **WiFi config** read first and it fills them
   in from the charger itself.
3. Open the **[BLE provisioning tool](https://louisremi.github.io/ha-aohi-local-server/)** and
   enter your Home Assistant machine's address. It fills in the endpoints for you.

   Use **Android + Chrome** if you can — desktop Web Bluetooth is patchier, and Brave has it
   switched off by default. The tool's own page explains this.
4. Give it your WiFi credentials in the same tool.
5. **Power-cycle the charger.** New endpoints do not take effect until it reboots.

It should appear in the add-on log within a minute or two, as
`issued broker credentials to <serial>`.

## Options

| Option | Default | Notes |
|---|---|---|
| `lan_ip` | *(blank)* | The address chargers use to reach Home Assistant. Blank means detect it automatically, which is right unless the machine has several networks. It is baked into the certificate. |
| `http_port` | `8099` | Bootstrap endpoints (plain HTTP) |
| `mqtt_port` | `8098` | MQTT broker (TLS WebSocket) |
| `weather_entity` | *(blank)* | Which Home Assistant weather entity to show on the charger's display. Blank uses the first one found. |
| `verbose` | `false` | Log every routed message. Noisy; for diagnosis only. |
| `advanced.timezone` | `Home Assistant timezone` | The clock on the charger's display. The default follows Home Assistant's own time zone; any zone can be picked from the list, and daylight saving is handled either way. |
| `advanced.weather_city` | *(blank)* | The place name on the charger's display. Blank uses Home Assistant's location name. |
| `advanced.condition_override` | *(blank)* | Force one weatherapi condition code onto the display, as `1189`, or `1189:Sunny` to send your own text in place of weatherapi's. For diagnosing what the display draws; leave blank normally. |
| `advanced.condition_sweep` | `false` | Cycle the display through weatherapi condition codes every 10 seconds, with the code itself shown as the city. For finding out which conditions the firmware can draw. |

The add-on uses host networking, so the ports are those of the Home Assistant machine itself.

## How it works

The charger talks to two endpoints, both settable over Bluetooth:

- **host1** — a REST bootstrap it completes before doing anything else: a device login, broker
  credentials, a time sync and a weather lookup. Plain `http://` is fine.
- **host2** — MQTT over WebSocket, where the actual control happens. This one **must** be `wss://`;
  given a plain `ws://` address the charger silently never connects. The firmware does not verify
  the certificate, so the self-signed one this add-on generates is enough — no domain and no
  certificate authority.

Topics and payloads are unchanged from the cloud, so anything that speaks the AOHI protocol works.
Full protocol notes are
[here](https://github.com/louisremi/ha-aohi-charger/blob/main/tools/PROTOCOL.md).

### The display

The charger's screen shows a city, a condition and a temperature, which the cloud took from
weatherapi.com. Here they come from Home Assistant instead: the weather entity named in
`weather_entity`, or the first one it finds. Conditions are translated to weatherapi.com's own
codes, because those are what the firmware knows how to draw, and the city falls back to Home
Assistant's location name when `advanced.weather_city` is blank.

The reading is refreshed every five minutes, and the last good one is kept if Home Assistant
becomes unreachable — the charger carries on working either way. Until the first reading arrives
the display shows a fixed Sunny, 20°C.

The clock on the display comes from the same response, which is why the time zone travels with the
weather. It does not follow the weather otherwise.

#### Finding out what the display can draw

If a condition is drawn as the wrong icon — a night-time Fog came back as a bright sun — the
firmware is choosing a glyph from the code with a table of its own, and may only have a handful.
Turn on `advanced.condition_sweep` and the display walks through weatherapi's codes, one every ten
seconds, with the code shown where the city normally is, so every frame of a filmed display labels
itself. A couple of minutes of video is enough to see which codes have a glyph. It is a diagnostic,
not a setting: switch it off afterwards.

`advanced.condition_override` pins one code instead, as `1189` to send weatherapi's own text or
`1189:Sunny` to send a text of your choosing. Sending the same code under two texts is what tells
whether the firmware reads `code` or `text`.

## Checking it works

From any machine with Node installed:

```bash
node check.js <home-assistant-ip> 8099 8098
```

It reports whether the server is reachable, which chargers have registered, and whether a real
command round-trip succeeds — three failures that look identical from Home Assistant but need
different fixes.

## Credit

The Bluetooth protocol this depends on was reverse engineered by
[atc1441](https://github.com/atc1441/AOHi_280W_Charger_Hacking).

Unofficial and not affiliated with AOHI or I4SEASON.
