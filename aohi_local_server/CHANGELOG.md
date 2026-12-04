# Changelog

## Unreleased

**Documentation: which chargers this is for.** The add-on serves AOHI's WiFi chargers (`AOC-C022`).
The 240W Smart Charger (`AOC-C025`) is Bluetooth only and is set up in the integration directly,
with no add-on. No code change.

## 0.1.5

**Two debugging options for the charger's display, `condition_override` and `condition_sweep`.**
A charger sent weatherapi's 1135 (Fog) at night drew a bright sun. That points at the firmware
ignoring both `icon` and `text` and picking its glyph from `code` with a table of its own — one that
may only have a handful of entries. Finding them one release at a time would take a while, so
`advanced.condition_sweep` walks all sixteen codes in one go, one every ten seconds, and shows the
code where the city normally is so every frame of a filmed display labels itself. It is a
diagnostic: turn it off when the display has been filmed.

`advanced.condition_override` pins a single code instead. `1189` forces Moderate rain with
weatherapi's own text; `1189:Sunny` forces the same code with a text you choose. Sending one code
under two texts is what separates "the firmware reads `code`" from "it reads `text`".

Both are blank or off by default, and leaving them alone changes nothing.


## 0.1.4

**Weather from Home Assistant now works as an add-on.** It was reading `SUPERVISOR_TOKEN` and `TZ`
from the process environment, and the Home Assistant base image does not put them there: it runs
s6-overlay, which starts the add-on's command with an *empty* environment and moves everything the
container was given into `/run/s6/container_environment`. Scripts that go through bashio import it
back; a plain `node` command never does. So the token read as missing — the add-on logged "no Home
Assistant API access" and kept the Sunny, 20 °C stand-in — and the clock fell back to UTC.

Both are now read from that directory when the environment does not have them, and the log says
which source the token came from. Nothing to configure, and no change for anyone whose
installation was already working.


## 0.1.3

**Installs are downloads now, not builds.** The add-on ships a prebuilt multi-arch image
(`ghcr.io/louisremi/aohi-local-server`) for `amd64` and `aarch64`, published by CI on every release,
so installing no longer compiles on your Home Assistant machine and leaves nothing behind. The
version you see in the store is exactly the image you get.

**The charger's display now shows the weather from Home Assistant** instead of a fixed Sunny,
20 °C. The add-on reads a weather entity — the one named in `weather_entity`, or the first it finds
— and translates its condition, temperature and the location name into the shape the firmware
expects. The reading is refreshed every five minutes and the last good one is kept if Home
Assistant is unreachable, so the display never goes blank. `weather_entity` blank and
`advanced.weather_city` blank are both the right choice unless you have several weather entities
or want a different place name on the screen.

This needs `homeassistant_api` access, which the add-on now asks for.

**`weather_tz` and `weather_offset` are replaced by a single `timezone` option**, a drop-down of
every IANA time zone, now tucked into an **Advanced** section along with `weather_city`. Despite
travelling in the cloud's weather response, those fields only ever set the **clock on the charger's
display**.

- Its default, **Home Assistant timezone**, follows Home Assistant's own time zone, instead of
  defaulting to UTC.
- The UTC offset is no longer entered by hand: it is worked out from the zone on every request, so
  the clock now follows daylight saving changes. A fixed `weather_offset` of `7200` was an hour out
  all winter.

If you had set `weather_tz`, pick the same zone in **Advanced → Time zone**; `weather_offset` can be
forgotten, and so can `weather_city` unless you want a name other than Home Assistant's own.

## 0.1.2

The **BLE provisioning tool now lives here**, at
<https://louisremi.github.io/ha-aohi-local-server/>, and has been reworked around the mistake it
used to invite.

- **Simple mode by default**: enter your Home Assistant machine's address and the endpoints are
  filled in for you. Advanced mode is a checkbox away for custom ports or host3.
- **`ws://` is now refused.** The old tool suggested it in a placeholder, and a charger given a
  plain `ws://` address opens no socket at all — silently, with no error, looking exactly like a
  dead server. host2 must be `wss://`.
- **Writes are confirmed.** The tool waits for the charger's acknowledgement instead of reporting
  success for anything it managed to send.
- Browser guidance up front: Android + Chrome is the reliable path, Brave has Web Bluetooth off by
  default, Firefox and Safari cannot do it at all.
- Removed the endpoint probe (no command ever replies — settled) and the "restore official
  endpoints" button (the factory values cannot be read back, so it was writing a guess; a factory
  reset is the real way back).

Two further additions: a **copy button for the log**, since provisioning is easiest on a phone but
reading a log is not, and a **step 4** covering what to do in Home Assistant afterwards.

**The tool now actually completes provisioning.** `SetCloudHost` on its own is acknowledged and
then discarded — the charger commits new endpoints only while completing its WiFi setup — so the
tool now sends `ConnectWiFi` straight after them. This was the reason endpoints appeared to be
written successfully and then had no effect whatsoever.

Reading **WiFi config** in step 2 fills the credentials in from the charger itself, so an
already-provisioned charger can be re-pointed without a factory reset and without knowing the WiFi
password.

The add-on also has an icon and logo now, instead of a blank placeholder in the store.

## 0.1.1

Fixes the add-on failing to start with `s6-overlay-suexec: fatal: can only run as pid 1`.

The Home Assistant base image ships s6-overlay v3, whose init insists on being pid 1. Docker's
own init took that slot, so s6 aborted before the server ever ran. Turning it off with
`init: false` is what the base image expects.

Also brings the add-on configuration up to date with current Home Assistant:

- Drops `armv7`, which Home Assistant no longer supports as of 2025.12
- Drops the `map` entry for `/data`, which is always mounted and writable anyway
- Drops `boot`, which was set to its own default

## 0.1.0

First release.

- Serves the four bootstrap endpoints an AOHI charger requires before it will connect to a broker
- Provides an MQTT broker over TLS WebSocket, which is what the charger insists on
- Generates its own self-signed certificate on first start, stored in `/data` so it survives updates
- Detects the host's LAN address automatically when `lan_ip` is left blank
- Exposes `GET /local/devices` for the Home Assistant integration to discover chargers
