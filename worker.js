// Parses dropped klippy logs off the main thread. Files never leave the browser.
// SPDX-License-Identifier: MIT
import { parseLog, analyze, formatConfig } from './calib.js';

async function readText(file) {
  if (/\.gz$/i.test(file.name)) {
    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }
  return await file.text();
}

self.onmessage = async (ev) => {
  const { files, options } = ev.data;
  try {
    const parsed = [];
    for (let i = 0; i < files.length; i++) {
      self.postMessage({ progress: `Reading ${files[i].name} (${i + 1}/${files.length})` });
      const text = await readText(files[i]);
      parsed.push({ name: files[i].name, sessions: parseLog(text, files[i].name) });
    }
    self.postMessage({ progress: 'Fitting' });
    const result = analyze(parsed, options);
    self.postMessage({ result, config: formatConfig(result.results) });
  } catch (e) {
    self.postMessage({ error: String(e && e.message || e) });
  }
};
