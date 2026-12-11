// Run with: node --test test/*.test.mjs
// Builds a fake klippy.log from a known chip and checks that the fit gets the chip back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLog, analyze, formatConfig } from '../calib.js';

const BASE = 357.558140, SLOPE = -767.441860;       // Klipper stm32f1 nominal (what the log reports)
const TRUE_SLOPE = 0.0012, ADC_AT_20 = 0.38, SELF_HEAT = 2.0;
const adcOf = die => ADC_AT_20 + TRUE_SLOPE * (die - 20);
const shown = adc => BASE + adc * SLOPE;              // what Klipper prints with the default calibration

function log({ rollover = false, prefix = '12-10 ' } = {}) {
  const L = [];
  const ts = s => `${prefix}${new Date(s * 1000).toISOString().slice(11, 23)}:`;
  const cfg = ['===== Config file =====', '[extruder]', 'heater_pin = e0:PB5', 'sensor_pin = e0:PA2',
    'sensor_type = NTC 100K', '[heater_bed]', 'heater_pin = PA1', 'sensor_type = NTC 100K',
    '[temperature_sensor cavity]', 'sensor_type = NTC 100K', 'sensor_pin = PA3',
    '[temperature_sensor mcu_e0]', 'sensor_type = temperature_mcu', 'sensor_mcu = e0',
    '[temperature_sensor host]', 'sensor_type = temperature_host', '======================='];
  if (!rollover) L.push(`${ts(0)}Start printer at Thu Dec 10 00:00:00 2026 (1796860000.0 14.0)`);
  L.push(...cfg.map((c, i) => i ? c : ts(0) + c));
  if (rollover) L.push(`${ts(0)}=============== Log rollover at Thu Dec 10 00:00:00 2026 ===============`);
  L.push("MCU 'e0' config: ADC_MAX=4095 MCU=stm32f103xe STATS_SUMRY_SIZE=8");
  L.push(`${ts(0)}mcu_temperature 'e0' nominal base=${BASE.toFixed(6)} slope=${SLOPE.toFixed(6)}`);
  let t = 20;                                          // eventtime; host up 14 s at start
  const stat = (amb, die, bedTarget) => {
    const a = adcOf(die);
    L.push(`${ts(t)}Stats ${t.toFixed(1)}: gcodein=0  mcu: mcu_awake=0.001 heater_bed: target=${bedTarget} temp=${amb.toFixed(1)} pwm=0.000 ` +
      `cavity: temp=${amb.toFixed(1)} mcu_e0: temp=${shown(a).toFixed(1)} host: temp=45.0 extruder: target=0 temp=${amb.toFixed(1)} pwm=0.000`);
    t += 2;
  };
  // power-on: die = room (no self-heating yet)
  for (let i = 0; i < 15; i++) stat(22, 22, 0);
  // warm-up idle at room with TARGET=1 trick, self-heating ramps to SELF_HEAT
  for (let i = 0; i < 1500; i++) stat(22, 22 + SELF_HEAT * Math.min(1, i / 300), 1);
  // slow soak 22 -> 60 then a 30 min plateau
  for (let i = 0; i < 2400; i++) { const amb = 22 + 38 * i / 2400; stat(amb, amb + SELF_HEAT, 1); }
  for (let i = 0; i < 900; i++) stat(60, 60 + SELF_HEAT, 1);
  return L.join('\n');
}

function run(text, opts) {
  return analyze([{ name: 'klippy.log', sessions: parseLog(text, 'klippy.log') }], opts).results[0];
}

test('boot mode recovers slope, cold anchor and self-heating', () => {
  const r = run(log(), { mode: 'boot', maxDriftPerMin: 0.5 });
  assert.equal(r.reference, 'extruder');
  assert.equal(r.anchors.length, 1);
  assert.ok(Math.abs(r.anchors[0].temp - 22) < 0.01);
  // Readings are rounded to 0.1 C in the log, so allow 1 % on the slope.
  assert.ok(Math.abs(r.slope / TRUE_SLOPE - 1) < 0.01, `slope ${r.slope}`);
  assert.ok(Math.abs(r.points.adc1 - adcOf(r.points.t1)) < 0.0002, `adc1 ${r.points.adc1}`);
  assert.ok(Math.abs(r.selfHeating - SELF_HEAT) < 0.2, `self-heating ${r.selfHeating}`);
});

test('settled mode reads the warm chip as its reference', () => {
  const r = run(log(), { mode: 'settled', maxDriftPerMin: 0.5 });
  assert.ok(Math.abs(r.slope / TRUE_SLOPE - 1) < 0.01);
  assert.ok(Math.abs(r.meanErr) < 0.05);
  assert.ok(Math.abs(r.points.adc1 - adcOf(r.points.t1 + SELF_HEAT)) < 0.0002);
});

test('rotated log keeps its config with its data, unprefixed lines parse', () => {
  const r = run(log({ rollover: true, prefix: '' }), { mode: 'settled', maxDriftPerMin: 0.5 });
  assert.ok(r.samples > 1000, `samples ${r.samples}`);
});

test('without span the default slope is used and flagged', () => {
  const short = log().split('\n').filter((l, i, a) => !/Stats/.test(l) || i < a.findIndex(x => /Stats/.test(x)) + 1500).join('\n');
  const r = run(short, { mode: 'boot' });
  assert.match(r.slopeSource, /^default/);
  assert.ok(r.warnings.some(w => w.includes('default')));
});

test('config output has both points per sensor', () => {
  const res = analyze([{ name: 'klippy.log', sessions: parseLog(log()) }], { maxDriftPerMin: 0.5 });
  const cfg = formatConfig(res.results);
  assert.match(cfg, /\[temperature_sensor mcu_e0\]\nsensor_type: temperature_mcu\nsensor_mcu: e0\nsensor_temperature1: 22\.0\nsensor_adc1: 0\.382[34]\d\n/);
  assert.match(cfg, /sensor_temperature2: 72\.0\nsensor_adc2: 0\.442\d\d/);
});
