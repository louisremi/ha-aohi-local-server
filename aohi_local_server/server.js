/**
 * AOHI local server — run your chargers with no cloud at all.
 *
 * Two listeners:
 *   host1  plain HTTP  — the four bootstrap endpoints the charger needs before
 *                        it will connect to a broker
 *   host2  WSS         — an MQTT broker over TLS WebSocket, which is what the
 *                        charger insists on (it silently ignores plain ws://)
 *
 * A self-signed certificate is fine: the firmware does not verify it. One is
 * generated automatically on first run if none is supplied.
 *
 * Point a charger here with the BLE provisioning tool:
 *   host1  http://<lan-ip>:<HTTP_PORT>
 *   host2  wss://<lan-ip>:<MQTT_PORT>/ws/
 */
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { WebSocketServer } = require('ws');
const mqtt = require('./mqtt');
const { createWeather } = require('./weather');
const { containerEnv, S6_ENV_DIR } = require('./s6env');

/**
 * Configuration comes from Home Assistant's /data/options.json when running as
 * an add-on, and from environment variables when run directly with Docker or
 * node. Add-on options win where both are present.
 */
function loadOptions() {
  try {
    return JSON.parse(fs.readFileSync('/data/options.json', 'utf8'));
  } catch {
    return {};
  }
}
const opts = loadOptions();
const pick = (key, env, fallback) => {
  if (opts[key] !== undefined && opts[key] !== '') return opts[key];
  if (process.env[env] !== undefined && process.env[env] !== '') return process.env[env];
  return fallback;
};

/**
 * The "advanced" section holds the options most people never touch. They are
 * read through here, but a flat spelling is still honoured so the environment
 * variables used by plain `docker run` keep working.
 */
const ADVANCED = opts.advanced && typeof opts.advanced === 'object' ? opts.advanced : {};
const pickAdvanced = (key, env, fallback) => {
  if (ADVANCED[key] !== undefined && ADVANCED[key] !== '') return ADVANCED[key];
  return pick(key, env, fallback);
};

/**
 * Non-internal IPv4 addresses, best candidate first, used when lan_ip is blank.
 *
 * Container and virtual bridges are sorted last rather than dropped: on a Home
 * Assistant host `docker0` (172.17.0.1) and `hassio` (172.30.32.1) are
 * non-internal too, and interface order is not guaranteed, so simply taking the
 * first one can yield an address no charger on the LAN can reach. That address
 * then gets written into a charger over Bluetooth, which only a factory reset
 * undoes — worth being careful about. They stay in the list because a plain
 * `docker run` sees only its own bridged interface, which is the right answer
 * there.
 */
const BRIDGE_IFACE = /^(docker|hassio|br-|veth|virbr|tun|tap|zt|wg)/i;
function lanCandidates() {
  const lan = [], bridged = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      (BRIDGE_IFACE.test(name) ? bridged : lan).push(a.address);
    }
  }
  return lan.concat(bridged);
}

const HTTP_PORT = parseInt(pick('http_port', 'HTTP_PORT', 8099), 10);
const MQTT_PORT = parseInt(pick('mqtt_port', 'MQTT_PORT', 8098), 10);
const CONFIGURED_IP = String(pick('lan_ip', 'LAN_IP', '') || '');
const LAN_CANDIDATES = CONFIGURED_IP ? [] : lanCandidates();
const LAN_IP = CONFIGURED_IP || LAN_CANDIDATES[0] || '';
// /data is the add-on's persistent volume, so the certificate survives updates.
const CERT_DIR = process.env.CERT_DIR
  || (fs.existsSync('/data') ? '/data/certs' : path.join(__dirname, 'certs'));
const VERBOSE = String(pick('verbose', 'VERBOSE', '')) === 'true'
  || process.env.VERBOSE === '1';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const vlog = (...a) => { if (VERBOSE) log(...a); };

// Weather shown on the charger's display. A blank weather_city means "use Home
// Assistant's own location name", which is right far more often than not.
const WEATHER_CITY = String(pickAdvanced('weather_city', 'WEATHER_CITY', '') || '');
const WEATHER_ENTITY = String(pick('weather_entity', 'WEATHER_ENTITY', '') || '');
// Debugging aids for the display: one forced weatherapi code, or a sweep
// through all of them. Both are off by default and change nothing until set.
const CONDITION_OVERRIDE = String(
  pickAdvanced('condition_override', 'CONDITION_OVERRIDE', '') || '');
const CONDITION_SWEEP = String(
  pickAdvanced('condition_sweep', 'CONDITION_SWEEP', false)) === 'true';

/**
 * Home Assistant's API. As an add-on the Supervisor proxies it and supplies the
 * token; HA_URL/HA_TOKEN cover running the image directly with Docker.
 */
// containerEnv, not process.env: under s6 the process sees neither, and the
// token and time zone are exactly the variables it hides. See s6env.js.
const SUPERVISOR_TOKEN = containerEnv('SUPERVISOR_TOKEN');
const HA_URL = containerEnv('HA_URL');
const HA_BASE = SUPERVISOR_TOKEN
  ? 'http://supervisor/core/api/'
  : (HA_URL ? `${HA_URL.replace(/\/+$/, '')}/api/` : '');
const HA_TOKEN = SUPERVISOR_TOKEN || containerEnv('HA_TOKEN');
const weather = createWeather({
  baseUrl: HA_BASE, token: HA_TOKEN, entityId: WEATHER_ENTITY, city: WEATHER_CITY, log, vlog,
  conditionOverride: CONDITION_OVERRIDE, conditionSweep: CONDITION_SWEEP,
});
if (HA_TOKEN) {
  // Worth saying out loud: under s6 the token is only visible in the directory,
  // so "in the environment" is the unusual case and the interesting one.
  log(`Home Assistant API access: token from ${process.env.SUPERVISOR_TOKEN ? 'the environment' : S6_ENV_DIR}`);
}

/**
 * The charger's on-screen clock. It gets UTC from /time/second and the zone
 * from the time_zone/zone_offset fields of /weather/current; despite where they
 * travel, they have nothing to do with weather.
 *
 * The default, "Home Assistant timezone", follows Home Assistant: its API if it
 * has answered yet, else the TZ the Supervisor sets for every add-on.
 */
const HA_TIMEZONE = 'Home Assistant timezone';
let loggedTimezone = '';
let warnedTimezone = '';

/** Whether Node.js knows this zone, which is what the clock needs from it. */
function isTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Home Assistant's own zone, and UTC only when even that is unusable. */
function homeTimezone() {
  const zone = weather.timeZone() || containerEnv('TZ') || 'UTC';
  return isTimeZone(zone) ? zone : 'UTC';
}

function resolveTimezone() {
  const wanted = String(pickAdvanced('timezone', 'TIMEZONE', HA_TIMEZONE));
  const chosen = Boolean(wanted) && wanted !== HA_TIMEZONE;
  let zone = chosen && isTimeZone(wanted) ? wanted : '';
  if (!zone) {
    // Anything that is not a zone the clock can use follows Home Assistant,
    // which is what that default means. A label reworded in config.yaml is
    // therefore harmless rather than an hour wrong, and is reported once.
    if (chosen && warnedTimezone !== wanted) {
      warnedTimezone = wanted;
      log(`time zone "${wanted}" is not an IANA zone; following Home Assistant.`);
    }
    zone = homeTimezone();
  }
  if (zone !== loggedTimezone) {
    loggedTimezone = zone;
    log(`charger clock time zone: ${zone} (UTC offset ${zoneOffset(zone)} s)`);
  }
  return zone;
}

/**
 * Seconds east of UTC in the chosen zone right now. Worked out per request
 * rather than configured, so the clock follows daylight saving changes.
 */
function zoneOffset(timeZone, at = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second);
  return Math.round((wall - Math.floor(at.getTime() / 1000) * 1000) / 1000);
}

// Guessing wrong here is expensive: the address below is what gets written into
// a charger over Bluetooth, and only a factory reset takes it back.
if (LAN_CANDIDATES.length > 1) {
  log(`several addresses on this host (${LAN_CANDIDATES.join(', ')}); using ${LAN_IP}.`);
  log('set "lan_ip" in the add-on options if that is not the one your chargers can reach.');
}

/* ------------------------------------------------------------ certificate -- */

function ensureCert() {
  const cert = path.join(CERT_DIR, 'cert.pem');
  const key = path.join(CERT_DIR, 'key.pem');
  if (fs.existsSync(cert) && fs.existsSync(key)) return { cert, key };

  fs.mkdirSync(CERT_DIR, { recursive: true });
  if (!LAN_IP) {
    throw new Error(
      'No LAN address found. Set "lan_ip" in the add-on options (or LAN_IP) to the '
      + 'address your chargers use to reach this machine.');
  }
  log(`generating a self-signed certificate for ${LAN_IP} (the charger does not verify it)`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '3650',
    '-subj', `/CN=${LAN_IP}`, '-addext', `subjectAltName=IP:${LAN_IP}`,
  ], { stdio: 'ignore' });
  return { cert, key };
}

/* ------------------------------------------------------------- the broker -- */

/** Connected MQTT clients, by client id. */
const clients = new Map();
/** Chargers we have seen, by serial — this is how the integration discovers them. */
const devices = new Map();

function route(topic, payload, fromId) {
  let delivered = 0;
  for (const [id, c] of clients) {
    if (id === fromId) continue;
    for (const sub of c.subs) {
      if (mqtt.matches(sub.topic, topic)) {
        c.send(mqtt.build.publish(topic, payload, { qos: 0 }));
        delivered++;
        break;
      }
    }
  }
  vlog(`route ${topic} (${payload.length}B) -> ${delivered} subscriber(s)`);
  return delivered;
}

function handlePacket(client, pkt) {
  const p = mqtt.parse(pkt);
  if (!p) return;

  switch (p.type) {
    case mqtt.TYPES.CONNECT: {
      client.id = p.clientId || `anon_${crypto.randomBytes(4).toString('hex')}`;
      client.will = p.will;
      // Last one in wins, mirroring normal broker behaviour.
      const existing = clients.get(client.id);
      if (existing && existing !== client) {
        log(`client id "${client.id}" reused; dropping the older connection`);
        try { existing.close(); } catch { /* already gone */ }
      }
      clients.set(client.id, client);

      const sn = client.id.startsWith('dev_') ? client.id.slice(4) : null;
      if (sn) {
        devices.set(sn, { sn, clientId: client.id, lastSeen: Date.now(), online: true });
        log(`charger ${sn} connected (${p.protocol} level ${p.level}, keepalive ${p.keepalive}s)`);
      } else {
        log(`client "${client.id}" connected (${p.protocol} level ${p.level})`);
      }
      client.send(mqtt.build.connack(0));
      break;
    }

    case mqtt.TYPES.SUBSCRIBE: {
      for (const t of p.topics) client.subs.push(t);
      vlog(`${client.id} subscribed: ${p.topics.map(t => t.topic).join(', ')}`);
      client.send(mqtt.build.suback(p.packetId, p.topics.map(t => Math.min(t.qos, 1))));
      break;
    }

    case mqtt.TYPES.UNSUBSCRIBE: {
      client.subs = client.subs.filter(s => !p.topics.some(t => t.topic === s.topic));
      client.send(mqtt.build.unsuback(p.packetId));
      break;
    }

    case mqtt.TYPES.PUBLISH: {
      if (p.qos === 1) client.send(mqtt.build.puback(p.packetId));
      const sn = (p.topic.match(/I4SEASON\/([^/]+)/) || [])[1];
      if (sn && devices.has(sn)) devices.get(sn).lastSeen = Date.now();
      route(p.topic, p.payload, client.id);
      break;
    }

    case mqtt.TYPES.PINGREQ:
      client.send(mqtt.build.pingresp());
      break;

    case mqtt.TYPES.DISCONNECT:
      client.graceful = true;
      break;

    default:
      vlog(`ignoring ${p.name} from ${client.id}`);
  }
}

/** Ceiling on unparsed bytes held per connection; real packets are tiny. */
const MAX_BUFFER = 1 << 20;

function attachBroker(wss) {
  wss.on('connection', (ws, req) => {
    const client = {
      id: null,
      subs: [],
      will: null,
      graceful: false,
      send: (buf) => { if (ws.readyState === 1) ws.send(buf); },
      close: () => ws.close(),
    };
    let buffer = Buffer.alloc(0);
    vlog(`websocket open ${req.url} from ${req.socket.remoteAddress}`);

    ws.on('message', (data) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      const { packets, rest } = mqtt.chunk(buffer);
      buffer = rest;
      // A header declaring a huge remaining length, or a stream of junk that
      // never forms a packet, would otherwise buffer up to 256MB per connection
      // and wedge that connection silently. Nothing here sends packets anywhere
      // near this size.
      if (buffer.length > MAX_BUFFER) {
        log(`dropping ${client.id || 'an unidentified client'}: `
          + `${buffer.length}B buffered with no complete packet`);
        buffer = Buffer.alloc(0);
        ws.close();
        return;
      }
      for (const pkt of packets) {
        try { handlePacket(client, pkt); }
        catch (err) { log(`error handling packet from ${client.id}: ${err.message}`); }
      }
    });

    ws.on('close', () => {
      // A reconnecting charger briefly has two sockets: the new CONNECT closes
      // the old one, so this fires for a connection that has already been
      // replaced. Everything here must therefore be a no-op unless this socket
      // is still the live one, or a stale close would mark a perfectly healthy
      // charger offline and publish a bogus will.
      const superseded = client.id && clients.get(client.id) !== client;
      if (superseded) {
        vlog(`ignoring close of superseded connection for ${client.id}`);
        return;
      }
      if (client.id) clients.delete(client.id);

      const sn = client.id && client.id.startsWith('dev_') ? client.id.slice(4) : null;
      if (sn && devices.has(sn)) devices.get(sn).online = false;
      // An unexpected drop publishes the will, which is how the charger's
      // offline state reaches anyone watching.
      if (!client.graceful && client.will) {
        vlog(`publishing will for ${client.id}`);
        route(client.will.topic, client.will.payload, client.id);
      }
      if (client.id) log(`${client.id} disconnected${client.graceful ? '' : ' (unexpected)'}`);
    });

    ws.on('error', (err) => vlog(`websocket error: ${err.message}`));
  });
}

/* --------------------------------------------------- bootstrap endpoints -- */

const tokens = new Map();
let lastSn = '';

function bootstrapHandler(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    let sent = {};
    try { sent = JSON.parse(body.toString('utf8')); } catch { /* not all calls have bodies */ }
    let payload = { code: 0, msg: 'ok', data: {} };
    const url = req.url || '';

    if (url.includes('/device/login')) {
      const sn = sent.deviceSn || '';
      const token = crypto.createHash('sha1')
        .update(`${sn}:${sent.clientSecret || ''}`).digest('hex');
      tokens.set(token, sn);
      if (sn) {
        lastSn = sn;
        if (!devices.has(sn)) devices.set(sn, { sn, clientId: `dev_${sn}`, online: false, lastSeen: 0 });
      }
      payload = { code: 0, msg: 'ok', data: {
        access_token: token, expires_in: 604800, scope: 'all', token_type: 'Bearer' } };
      vlog(`device/login from ${sn}`);

    } else if (url.includes('/device/mqtt/info')) {
      const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const sn = tokens.get(auth) || lastSn || '';
      // We are the broker and accept anything, so these only need to be stable.
      payload = { code: 0, msg: 'ok', data: {
        clientId: `dev_${sn}`,
        username: crypto.createHash('sha1').update(`u:${sn}`).digest('hex'),
        password: crypto.createHash('sha1').update(`p:${sn}`).digest('hex') } };
      log(`issued broker credentials to ${sn}`);

    } else if (url.includes('/time/second')) {
      payload = { code: 0, msg: 'ok', data: Math.floor(Date.now() / 1000) };

    } else if (url.includes('/weather/current')) {
      // The clock's zone rides along in this response, exactly as it does in the
      // cloud's, even though it has nothing to do with the weather.
      const timeZone = resolveTimezone();
      payload = { code: 0, msg: 'ok', data: {
        ...weather.snapshot(), time_zone: timeZone, zone_offset: zoneOffset(timeZone) } };

    } else if (url.startsWith('/local/devices')) {
      // Not part of AOHI's API: how the Home Assistant integration discovers
      // which chargers are attached to this server, replacing the cloud's
      // /iot1/device/list.
      payload = { code: 0, msg: 'ok', data: [...devices.values()] };

    } else {
      vlog(`unhandled ${req.method} ${url}`);
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
}

/* ------------------------------------------------------------------ boot -- */

weather.start();

const { cert, key } = ensureCert();
const tls = { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };

const httpServer = http.createServer(bootstrapHandler);
httpServer.listen(HTTP_PORT, '0.0.0.0', () =>
  log(`bootstrap (host1) on http://0.0.0.0:${HTTP_PORT}`));

// The broker port also answers the bootstrap endpoints over HTTPS, so a charger
// pointed entirely at this port still works.
const mqttServer = https.createServer(tls, bootstrapHandler);
attachBroker(new WebSocketServer({
  server: mqttServer,
  // RFC 6455 requires a client that asked for a subprotocol to fail the
  // connection when the handshake comes back without one, so answering only
  // "mqtt" would drop any client asking for the MQTT 3.1 spelling
  // "mqttv3.1" — which is exactly the protocol level the charger speaks.
  // Prefer "mqtt", otherwise echo whatever was offered.
  handleProtocols: (protocols) => (protocols && protocols.has('mqtt')
    ? 'mqtt'
    : protocols.values().next().value),
}));
mqttServer.on('tlsClientError', (err, sock) =>
  vlog(`TLS handshake failed from ${sock.remoteAddress}: ${err.code || err.message}`));
mqttServer.listen(MQTT_PORT, '0.0.0.0', () => {
  log(`broker  (host2) on wss://0.0.0.0:${MQTT_PORT}/ws/`);
  if (LAN_IP) {
    log('');
    log('provision a charger with these values:');
    log(`   host1   http://${LAN_IP}:${HTTP_PORT}`);
    log(`   host2   wss://${LAN_IP}:${MQTT_PORT}/ws/`);
    log('');
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log(`shutting down on ${sig}`); process.exit(0); });
}
