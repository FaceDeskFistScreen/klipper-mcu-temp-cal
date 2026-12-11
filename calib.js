// Klipper MCU temperature calibration from klippy.log files.
// Pure module: no DOM, no Node APIs. Used by the web worker and by the Node tests.
// SPDX-License-Identifier: MIT

export const VERSION = '0.1.0';

export const DEFAULTS = {
  mode: 'boot',          // 'boot' = power-on snapshot anchors the line (chip temperature)
                         // 'settled' = fit only samples after warm-up (closer to air temperature)
  refTolerance: 1.5,     // C: unheated sensors must agree this closely to count as one room temperature
  cooldownMin: 30,       // minutes a reference heater must have been off before its reading is trusted
  maxDriftPerMin: 0.2,   // C/min: skip samples while the reference is still changing faster than this
  driftWindow: 180,      // s: half-width of the window the drift is measured over
  bootMaxUptime: 180,    // s: host uptime at "Start printer" below this means a power-on boot
  bootWindow: 60,        // s: average this much of the first Stats lines after a power-on boot
  settleMin: 20,         // minutes after power-on before samples count as "warmed up"
  allNozzlesOff: true,   // only use lines where every extruder heater is off (prints skew parked tools)
  minSpan: 20,           // C: smallest reference span that may set its own slope
  minBinSamples: 5,      // Stats lines a 1 C bin needs before it is used
  fallbackSlope: 0.0012036, // ADC fraction per C (3.97 mV/C rising, AT32F415 measured)
  pointSpan: 50,         // C between the two calibration points written to the config
};

// Klipper's built-in constants (klippy/extras/temperature_mcu.py) for chips that use fixed
// values; used only when a log lacks the "mcu_temperature ... nominal" line.
const STATIC_NOMINAL = [
  ['rp2040', 3.3 / -0.001721, 27, 0.706 / 3.3],
  ['sam3', 3.3 / 0.002650, 27, 0.8 / 3.3],
  ['sam4', 3.3 / 0.004700, 27, 1.44 / 3.3],
  ['same70', 3.3 / 0.002330, 25, 0.72 / 3.3],
  ['stm32f1', 3.3 / -0.004300, 25, 1.43 / 3.3],
  ['stm32f2', 3.3 / 0.002500, 25, 0.76 / 3.3],
];

const NON_REFERENCE_TYPES = new Set(['temperature_mcu', 'temperature_host', 'temperature_combined']);

// ---------------------------------------------------------------- parsing

const PREFIX_RE = /^(?:\d\d-\d\d )?\d\d:\d\d:\d\d\.\d+:/;    // Snapmaker-style line timestamp
const START_RE = /^Start printer at (.+?) \(([\d.]+) ([\d.]+)\)/;
const ROLLOVER_RE = /^=+ Log rollover at (.+?) =+$/;
const NOMINAL_RE = /^mcu_temperature '([^']+)' nominal base=(-?[\d.]+) slope=(-?[\d.]+)/;
const MCU_CONFIG_RE = /^MCU '([^']+)' config: .*?\bMCU=(\S+)/;
const STATS_RE = /^Stats ([\d.]+): (.*)$/;
const STATS_ITEM_RE = /(\S+): ((?:[A-Za-z_]+=\S+ ?)+)/g;

function newSession(file, index) {
  return { file, index, startUnix: null, uptime: null, startText: null, rollover: null,
           config: null, nominal: {}, mcuType: {}, samples: [] };
}

// Parses one log's text into sessions (one per Klipper start, or per rollover chunk).
export function parseLog(text, file = 'klippy.log') {
  const sessions = [];
  let cur = newSession(file, 0);
  sessions.push(cur);
  let cfg = null, section = null;
  const lines = text.split('\n');
  for (let raw of lines) {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const pm = PREFIX_RE.exec(line);
    if (pm) line = line.slice(pm[0].length);
    if (cfg) {                                   // inside a config dump
      if (/^=+$/.test(line)) { cfg = null; continue; }
      const sh = /^\[([^\]]+)\]\s*$/.exec(line);
      if (sh) { section = sh[1].trim(); cfg[section] = cfg[section] || {}; continue; }
      const kv = /^([A-Za-z0-9_]+)\s*[=:]\s*(.*)$/.exec(line);
      if (kv && section) cfg[section][kv[1].toLowerCase()] = kv[2].trim();
      continue;
    }
    if (line.startsWith('===== Config file')) {
      if (cur.config) { cur = newSession(file, sessions.length); sessions.push(cur); }
      cfg = cur.config = {}; section = null;
      continue;
    }
    let m;
    if ((m = START_RE.exec(line))) {
      if (cur.samples.length || cur.startText !== null || cur.rollover !== null) { cur = newSession(file, sessions.length); sessions.push(cur); }
      cur.startText = m[1]; cur.startUnix = +m[2]; cur.uptime = +m[3];
      continue;
    }
    if ((m = ROLLOVER_RE.exec(line))) {
      // A rotated log writes the config dump first, then this line: keep them together.
      if (cur.samples.length) { cur = newSession(file, sessions.length); sessions.push(cur); }
      cur.rollover = m[1];
      continue;
    }
    if ((m = STATS_RE.exec(line))) {
      const vals = {};
      STATS_ITEM_RE.lastIndex = 0;
      let it;
      while ((it = STATS_ITEM_RE.exec(m[2]))) {
        const o = {};
        for (const kv of it[2].trim().split(' ')) {
          const eq = kv.indexOf('=');
          const v = parseFloat(kv.slice(eq + 1));
          if (!Number.isNaN(v)) o[kv.slice(0, eq)] = v;
        }
        if ('temp' in o) vals[it[1]] = o;
      }
      cur.samples.push({ t: +m[1], vals });
      continue;
    }
    if ((m = NOMINAL_RE.exec(line))) { cur.nominal[m[1]] = { base: +m[2], slope: +m[3] }; continue; }
    if ((m = MCU_CONFIG_RE.exec(line))) { cur.mcuType[m[1]] = m[2]; continue; }
  }
  return sessions.filter(s => s.config || s.samples.length);
}

// Rotated logs sort oldest first: klippy.log.15 ... klippy.log.1, klippy.log.
export function logOrder(name) {
  const m = /\.log(?:\.(\d+))?(?:\.gz)?$/.exec(name);
  return m && m[1] ? -parseInt(m[1], 10) : 0;
}

// ---------------------------------------------------------------- calibration model

function nominalFor(session, mcu) {
  if (session.nominal[mcu]) return session.nominal[mcu];
  const type = session.mcuType[mcu] || '';
  for (const [name, slope, t, adc] of STATIC_NOMINAL)
    if (type.startsWith(name)) return { base: t - adc * slope, slope, guessed: true };
  return null;
}

// Effective temp = base + adc * slope, as Klipper applies it (temperature_mcu.py handle_mcu_identify).
function effectiveCal(session, sec, mcu) {
  const nom = nominalFor(session, mcu);
  let slope = nom ? nom.slope : null, base = nom ? nom.base : null;
  const t1 = sec.sensor_temperature1, a1 = sec.sensor_adc1;
  const t2 = sec.sensor_temperature2, a2 = sec.sensor_adc2;
  let overridden = false;
  if (t1 !== undefined && a1 !== undefined) {
    if (t2 !== undefined && a2 !== undefined) slope = (+t2 - +t1) / (+a2 - +a1);
    if (slope === null) return null;
    base = +t1 - +a1 * slope;
    overridden = true;
  }
  if (slope === null) return null;
  return { base, slope, overridden, guessed: !!(nom && nom.guessed) };
}

function shortName(section) {
  const sp = section.indexOf(' ');
  return sp < 0 ? section : section.slice(sp + 1).trim();
}

function pinMcu(pin) {
  if (!pin) return 'mcu';
  const p = pin.replace(/^[!^~\s]+/, '');
  const c = p.indexOf(':');
  return c < 0 ? 'mcu' : p.slice(0, c).replace(/^[!^~\s]+/, '');
}

// Describes the sensors one session's config defines.
function describeConfig(session) {
  const cfg = session.config || {};
  const mcuSensors = [], heaters = [], refSensors = [];
  for (const [sec, o] of Object.entries(cfg)) {
    const kind = sec.split(' ')[0];
    if (kind === 'temperature_sensor' && o.sensor_type === 'temperature_mcu') {
      const mcu = o.sensor_mcu || 'mcu';
      mcuSensors.push({ name: shortName(sec), mcu, cal: effectiveCal(session, o, mcu), section: sec,
                        mcuType: session.mcuType[mcu] || '' });
    } else if (/^extruder\d*$/.test(sec) || sec === 'heater_bed' || kind === 'heater_generic') {
      if (o.heater_pin || o.sensor_type)
        heaters.push({ name: kind === 'heater_generic' ? shortName(sec) : sec,
                       mcu: pinMcu(o.sensor_pin || o.heater_pin), extruder: sec.startsWith('extruder') });
    } else if ((kind === 'temperature_sensor' || kind === 'temperature_fan')
               && o.sensor_type && !NON_REFERENCE_TYPES.has(o.sensor_type)) {
      refSensors.push({ name: shortName(sec), mcu: pinMcu(o.sensor_pin) });
    }
  }
  return { mcuSensors, heaters, refSensors };
}

// Picks the thermistor physically closest to an MCU: an extruder on that MCU, then any
// other heater or sensor wired to it.
function pickReference(desc, mcu) {
  const ex = desc.heaters.find(h => h.extruder && h.mcu === mcu);
  if (ex) return { name: ex.name, heater: true };
  const h = desc.heaters.find(h => h.mcu === mcu);
  if (h) return { name: h.name, heater: true };
  const s = desc.refSensors.find(s => s.mcu === mcu);
  if (s) return { name: s.name, heater: false };
  return null;
}

function median(a) {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN;
}

function heaterBusy(v) { return v && ((v.target || 0) > 0 || (v.pwm || 0) > 0); }

// Room temperature from all unheated sensors, when enough of them agree.
function roomTemp(sample, desc, tol) {
  const temps = [];
  for (const h of desc.heaters) { const v = sample.vals[h.name]; if (v && !heaterBusy(v)) temps.push(v.temp); }
  for (const s of desc.refSensors) { const v = sample.vals[s.name]; if (v) temps.push(v.temp); }
  if (temps.length < 2) return null;
  const med = median(temps);
  const near = temps.filter(t => Math.abs(t - med) <= tol);
  if (near.length < 2 || near.length < 0.6 * temps.length) return null;
  return { temp: near.reduce((a, b) => a + b, 0) / near.length, count: near.length, total: temps.length };
}

// ---------------------------------------------------------------- analysis

// sessionsByFile: [{ name, sessions }] in any order. Returns per-sensor results.
export function analyze(sessionsByFile, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const files = [...sessionsByFile].sort((a, b) => logOrder(a.name) - logOrder(b.name) || a.name.localeCompare(b.name));
  const sessions = files.flatMap(f => f.sessions);
  const notes = [];

  // Assign each session to a host boot so heater history carries across Klipper restarts.
  let boot = -1, lastT = Infinity;
  for (const s of sessions) {
    const first = s.samples.length ? s.samples[0].t : null;
    const powerOn = s.uptime !== null && s.uptime < o.bootMaxUptime;
    if (powerOn || (first !== null && first < lastT) || boot < 0) boot++;
    s.boot = boot; s.powerOn = powerOn;
    if (s.samples.length) lastT = s.samples[s.samples.length - 1].t;
    s.desc = describeConfig(s);
  }

  const sensors = {};   // name -> accumulated data
  const lastBusy = {};  // `${boot}|${heater}` -> eventtime the heater was last on
  for (const s of sessions) {
    if (!s.config) { if (s.samples.length) notes.push(`${s.file}: ${s.samples.length} Stats lines before any config dump were skipped.`); continue; }
    const bootStart = s.powerOn ? s.samples.length ? s.samples[0].t - s.uptime : null : null;
    for (const ms of s.desc.mcuSensors) {
      const ref = pickReference(s.desc, ms.mcu);
      const acc = sensors[ms.name] = sensors[ms.name] || {
        name: ms.name, mcu: ms.mcu, mcuType: ms.mcuType, ref: ref ? ref.name : null,
        samples: [], anchors: [], lastCal: null, inverted: null,
      };
      acc.lastCal = ms.cal;
      if (ms.mcuType) acc.mcuType = ms.mcuType;
      if (ref) acc.ref = ref.name;
      if (!ms.cal) acc.noCal = true;
    }
    // Power-on snapshot: first bootWindow seconds of Stats, room temperature from all sensors.
    if (s.powerOn && s.samples.length) {
      const t0 = s.samples[0].t;
      const snap = s.samples.filter(x => x.t - t0 <= o.bootWindow);
      for (const ms of s.desc.mcuSensors) {
        if (!ms.cal) continue;
        const pts = [];
        for (const x of snap) {
          const v = x.vals[ms.name], room = roomTemp(x, s.desc, o.refTolerance);
          if (v && room) pts.push({ adc: (v.temp - ms.cal.base) / ms.cal.slope, temp: room.temp, refs: room.count, total: room.total });
        }
        if (pts.length) {
          const avg = k => pts.reduce((a, p) => a + p[k], 0) / pts.length;
          sensors[ms.name].anchors.push({ file: s.file, when: s.startText, adc: avg('adc'), temp: avg('temp'),
                                          n: pts.length, refs: pts[0].refs, total: pts[0].total });
        }
      }
    }
    // Reference samples.
    const sm = s.samples;
    for (let i = 0; i < sm.length; i++) {
      const x = sm[i];
      for (const h of s.desc.heaters) if (heaterBusy(x.vals[h.name])) lastBusy[`${s.boot}|${h.name}`] = x.t;
      if (bootStart !== null && x.t - bootStart < o.settleMin * 60) continue;
      if (o.allNozzlesOff && s.desc.heaters.some(h => h.extruder && heaterBusy(x.vals[h.name]))) continue;
      for (const ms of s.desc.mcuSensors) {
        const acc = sensors[ms.name];
        if (!ms.cal || !acc.ref) continue;
        const v = x.vals[ms.name], r = x.vals[acc.ref];
        if (!v || !r || heaterBusy(r)) continue;
        const lb = lastBusy[`${s.boot}|${acc.ref}`];
        if (lb !== undefined && x.t - lb < o.cooldownMin * 60) continue;
        // drift of the reference over +-driftWindow (needs most of that window logged)
        let j = i, k = i;
        while (j > 0 && x.t - sm[j - 1].t <= o.driftWindow) j--;
        while (k < sm.length - 1 && sm[k + 1].t - x.t <= o.driftWindow) k++;
        const ra = sm[j].vals[acc.ref], rb = sm[k].vals[acc.ref];
        if (!ra || !rb || sm[k].t - sm[j].t < o.driftWindow) continue;
        if (Math.abs(rb.temp - ra.temp) / ((sm[k].t - sm[j].t) / 60) > o.maxDriftPerMin) continue;
        acc.samples.push({ adc: (v.temp - ms.cal.base) / ms.cal.slope, temp: r.temp, shown: v.temp });
      }
    }
  }

  const results = Object.values(sensors).map(acc => fitSensor(acc, o));
  if (!results.length) notes.push(sessions.some(s => s.config)
    ? 'No [temperature_sensor] with sensor_type: temperature_mcu is defined in these logs. Add one per MCU (uncalibrated is fine), restart, and collect a new log.'
    : 'No Klipper config dump was found. Is this a klippy.log?');
  return { version: VERSION, options: o, notes, sessions: sessions.length,
           powerOnBoots: sessions.filter(s => s.powerOn).length, results };
}

function binSamples(samples, minN) {
  const bins = new Map();
  for (const p of samples) {
    const k = Math.round(p.temp);
    const b = bins.get(k) || { temp: 0, adc: 0, shown: 0, n: 0 };
    b.temp += p.temp; b.adc += p.adc; b.shown += p.shown; b.n++;
    bins.set(k, b);
  }
  return [...bins.values()].filter(b => b.n >= minN)
    .map(b => ({ temp: b.temp / b.n, adc: b.adc / b.n, shown: b.shown / b.n, n: b.n }))
    .sort((a, b) => a.temp - b.temp);
}

function fitSensor(acc, o) {
  const r = { name: acc.name, mcu: acc.mcu, mcuType: acc.mcuType, reference: acc.ref, warnings: [],
              anchors: acc.anchors, bins: binSamples(acc.samples, o.minBinSamples), samples: acc.samples.length,
              currentCal: acc.lastCal };
  if (acc.noCal || !acc.lastCal) { r.warnings.push('No usable calibration found for this MCU (missing "mcu_temperature nominal" line and unknown chip), so its readings cannot be converted back to raw ADC.'); return r; }
  if (!acc.ref) r.warnings.push('No thermistor is wired to this MCU, so only power-on snapshots can be used and the slope falls back to the default.');
  const bins = r.bins;
  let anchor = null;
  if (acc.anchors.length) {
    const n = acc.anchors.length;
    anchor = { temp: acc.anchors.reduce((a, x) => a + x.temp, 0) / n, adc: acc.anchors.reduce((a, x) => a + x.adc, 0) / n };
  }
  let mode = o.mode, slope = null, a0 = null, t0 = null, slopeSource = '';
  if (mode === 'boot' && !anchor) {
    r.warnings.push('No power-on boot with agreeing room sensors was found, so the warmed-up ("settled") fit is used instead. Include the log that holds a cold power-on.');
    mode = 'settled';
  }
  // Slope always comes from warmed-up samples (least squares, free offset), so the chip's
  // self-heating, which is about constant once warm, cannot leak into it.
  if (bins.length) {
    const tmin = bins[0].temp, tmax = bins[bins.length - 1].temp;
    const n = bins.length, mx = bins.reduce((a, b) => a + b.temp, 0) / n, my = bins.reduce((a, b) => a + b.adc, 0) / n;
    if (tmax - tmin >= o.minSpan) {
      let sxy = 0, sxx = 0;
      for (const b of bins) { sxy += (b.temp - mx) * (b.adc - my); sxx += (b.temp - mx) ** 2; }
      slope = sxy / sxx; slopeSource = `least-squares fit over ${(tmax - tmin).toFixed(0)} °C of warmed-up readings`;
    }
    if (mode === 'settled') { t0 = mx; a0 = my; }
  }
  if (mode === 'boot') { t0 = anchor.temp; a0 = anchor.adc; }
  if (t0 === null) { r.warnings.push('Not enough usable samples: no power-on snapshot and no unheated reference readings.'); return r; }
  if (slope === null) {
    slope = o.fallbackSlope; slopeSource = `default slope (less than ${o.minSpan} °C of usable reference span)`;
    r.warnings.push(`Slope uses the default ${(o.fallbackSlope * 3300).toFixed(2)} mV/°C. Run a heat soak with the nozzle heaters off (or let it cool down from one) to measure it.`);
  }
  r.mode = mode; r.slope = slope; r.slopeSource = slopeSource; r.mvPerC = slope * 3300;
  const nom = acc.lastCal;
  // Nominal direction: Klipper's slope is C per ADC; the fitted slope is ADC per C.
  r.inverted = Math.sign(1 / slope) !== Math.sign(nom.slope) && !nom.overridden ? true : null;
  const measured = !slopeSource.startsWith('default');
  if (measured && Math.abs(slope / o.fallbackSlope - 1) > 0.03)
    r.warnings.push(`Measured slope ${(slope * 3300).toFixed(2)} mV/°C differs from the default by ${((slope / o.fallbackSlope - 1) * 100).toFixed(1)} %. That's expected for a different chip. If it is the same chip type, check the chart.`);
  const adcAt = t => a0 + slope * (t - t0);
  const T1 = Math.round((anchor ? anchor.temp : (bins[0] ? bins[0].temp : t0)) * 10) / 10;
  const T2 = Math.round((T1 + o.pointSpan) * 10) / 10;
  r.points = { t1: T1, adc1: adcAt(T1), t2: T2, adc2: adcAt(T2) };
  if (r.points.adc1 < 0 || r.points.adc1 > 1 || r.points.adc2 < 0 || r.points.adc2 > 1)
    r.warnings.push('Calibration points fall outside 0..1, so Klipper would reject them. This data is probably not usable.');
  const newTemp = adc => T1 + (adc - r.points.adc1) / slope;
  const oldTemp = adc => nom.base + adc * nom.slope;  // calibration in the newest log
  r.bins = bins.map(b => ({ ...b, oldErr: oldTemp(b.adc) - b.temp, newErr: newTemp(b.adc) - b.temp }));
  r.anchorsOut = acc.anchors.map(a => ({ ...a, oldErr: oldTemp(a.adc) - a.temp, newErr: newTemp(a.adc) - a.temp }));
  const errs = r.bins.map(b => b.newErr);
  r.rms = errs.length ? Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length) : null;
  r.meanErr = errs.length ? errs.reduce((a, e) => a + e, 0) / errs.length : null;
  if (mode === 'boot' && r.meanErr !== null)
    r.selfHeating = r.meanErr; // chip above its reference once warmed up
  return r;
}

export function formatConfig(results) {
  const out = [];
  for (const r of results) {
    if (!r.points) continue;
    out.push(`[temperature_sensor ${r.name}]`, 'sensor_type: temperature_mcu', `sensor_mcu: ${r.mcu}`,
      `sensor_temperature1: ${r.points.t1.toFixed(1)}`, `sensor_adc1: ${r.points.adc1.toFixed(5)}`,
      `sensor_temperature2: ${r.points.t2.toFixed(1)}`, `sensor_adc2: ${r.points.adc2.toFixed(5)}`, '');
  }
  return out.join('\n');
}
