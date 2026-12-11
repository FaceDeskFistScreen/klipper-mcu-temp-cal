// Runs the analysis on real log files: node test/run.mjs [--mode boot|settled] <klippy.log> [...]
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { basename } from 'node:path';
import { parseLog, analyze, formatConfig } from '../calib.js';

const args = process.argv.slice(2);
const opts = {};
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--mode') opts.mode = args[++i];
  else files.push(args[i]);
}
const input = files.map(f => {
  let buf = readFileSync(f);
  if (f.endsWith('.gz')) buf = gunzipSync(buf);
  return { name: basename(f), sessions: parseLog(buf.toString('utf8'), basename(f)) };
});
const res = analyze(input, opts);
console.log(`sessions ${res.sessions}, power-on boots ${res.powerOnBoots}`);
for (const n of res.notes) console.log('note:', n);
for (const r of res.results) {
  console.log(`\n== ${r.name} (mcu ${r.mcu}, ${r.mcuType || '?'}) ref=${r.reference} samples=${r.samples} bins=${r.bins.length} mode=${r.mode}`);
  for (const a of r.anchors) console.log(`  anchor ${a.when}: room ${a.temp.toFixed(2)} adc ${a.adc.toFixed(5)} (${a.n} lines, ${a.refs}/${a.total} sensors)`);
  if (r.points) {
    console.log(`  slope ${r.mvPerC.toFixed(3)} mV/C (${r.slopeSource})  rms ${r.rms?.toFixed(2)}  mean ${r.meanErr?.toFixed(2)}`);
    console.log(`  points ${r.points.t1}/${r.points.adc1.toFixed(5)}  ${r.points.t2}/${r.points.adc2.toFixed(5)}`);
    const show = r.bins.filter((b, i) => i % Math.max(1, Math.floor(r.bins.length / 6)) === 0);
    for (const b of show) console.log(`   T ${b.temp.toFixed(1)} n=${b.n} old ${b.oldErr.toFixed(2)} new ${b.newErr.toFixed(2)}`);
  }
  for (const w of r.warnings) console.log('  WARN', w);
}
console.log('\n' + formatConfig(res.results));
