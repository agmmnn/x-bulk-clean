#!/usr/bin/env node
// Compare the current list and cleanup-queue algorithms with the pre-audit revision.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const baselineRevision = process.argv.find(arg => !arg.startsWith('-') && arg !== process.argv[0] && arg !== process.argv[1]) || '6872934';
const baseline = execFileSync('git', ['show', `${baselineRevision}:src/sidepanel/sidepanel.js`], { encoding: 'utf8' });
const current = fs.readFileSync(new URL('../src/sidepanel/sidepanel.js', import.meta.url), 'utf8');

function loadFilter(source, items) {
  const start = source.indexOf('function computeFilteredAndSorted()');
  assert.ok(start >= 0);
  const end = source.indexOf('\n}', start) + 2;
  const implementation = source.slice(start, end);
  return new Function('items', `
    const currentCache = () => ({ items });
    const $ = () => ({ value: '', checked: false });
    const isFollowingType = () => false;
    const isPhotoMediaView = () => false;
    const resolveDateRange = () => ({ from: null, to: null });
    const viewMode = 'review', currentSort = 'newest';
    ${implementation}
    return computeFilteredAndSorted;
  `)(items);
}

function sourceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Missing ${name}`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}

function medianTime(operation, samples = 5) {
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    operation();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(samples / 2)];
}

function logResult(label, before, after) {
  console.log(`${label}: ${before.toFixed(2)} → ${after.toFixed(2)} ms (${(before / Math.max(after, 0.001)).toFixed(1)}×)`);
}

for (const size of [1000, 10000, 100000]) {
  let seed = 11;
  const items = Array.from({ length: size }, (_, id) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return { id, date: new Date(1700000000000 + seed * 100).toISOString() };
  });
  const oldFilter = loadFilter(baseline, items);
  const newFilter = loadFilter(current, items);
  assert.deepEqual(oldFilter().map(item => item.id), newFilter().map(item => item.id));
  logResult(`${size} records, actual date sort`, medianTime(oldFilter), medianTime(newFilter));
}

// Isolate queue traversal from network, delays and Chrome messaging. The two
// implementations mirror the worker's old full-list filtering and current iterator.
for (const size of [1000, 10000, ...(process.argv.includes('--full') ? [100000] : [])]) {
  const items = new Map(Array.from({ length: size }, (_, id) => [id, { id }]));
  const before = () => {
    const processed = new Set();
    while (processed.size < size) {
      const pending = Array.from(items.values()).filter(item => !processed.has(item.id));
      for (const item of pending.slice(0, 4)) processed.add(item.id);
    }
    return processed;
  };
  const after = () => {
    const processed = new Set();
    for (const item of items.values()) processed.add(item.id);
    return processed;
  };
  const oldTime = medianTime(() => assert.equal(before().size, size), 1);
  const newTime = medianTime(() => assert.equal(after().size, size), 5);
  logResult(`${size} records, synthetic queue traversal`, oldTime, newTime);
}

if (process.argv.includes('--panel')) {
  const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && fs.existsSync(p));
  assert.ok(chrome, 'Chrome is required for the DOM benchmark; set CHROME_PATH.');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xbc-benchmark-'));
  try {
    const panelSource = (source, updated) => `
      (() => {
        const $ = id => document.getElementById(id), currentType = 'tweets', viewMode = 'review';
        const activeAccount = { username: 'test' }, whitelist = new Set(), isFollowingType = () => false;
        const itemDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        let renderedCount, cachedFiltered = [];
        const currentCache = () => ({ items: cachedFiltered });
        ${sourceFunction(source, 'formatItemDate')}
        ${sourceFunction(source, 'isSelectable')}
        ${updated ? sourceFunction(source, 'safeXUrl') + '\n' + sourceFunction(source, 'safeMediaUrl') : ''}
        ${sourceFunction(source, 'createRowElement')}
        ${sourceFunction(source, 'renderVirtualWindow')}
        ${updated ? sourceFunction(source, 'updateRenderedSelection') : ''}
        return (items, count) => {
          cachedFiltered = items;
          renderedCount = count;
          $('virtualWindow').replaceChildren();
          for (const item of items) item.selected = false;
          window.gc?.();
          const beforeHeap = performance.memory?.usedJSHeapSize || 0;
          const measure = fn => { const start = performance.now(); fn(); return performance.now() - start; };
          const renderMs = measure(() => renderVirtualWindow());
          const samples = [];
          for (let i = 0; i < 5; i++) {
            samples.push(measure(() => {
              for (const item of items) item.selected = i % 2 === 0;
              ${updated ? 'updateRenderedSelection()' : 'renderVirtualWindow()'};
            }));
          }
          const rows = $('virtualWindow').children.length;
          const selected = $('virtualWindow').querySelectorAll('.selected').length;
          window.gc?.();
          const heapDelta = (performance.memory?.usedJSHeapSize || 0) - beforeHeap;
          return { renderMs, selectionMs: samples.sort((a,b) => a-b)[2], heapDelta, rows, selected };
        };
      })()
    `;
    const html = `<!doctype html><meta charset="utf-8"><body><input id="minLikes"><div id="virtualWindow"></div><div id="emptyResults"></div><pre id="out"></pre><script>
      const oldPanel = ${panelSource(baseline, false)};
      const newPanel = ${panelSource(current, true)};
      const results = [];
      for (const [size, rows] of [[1000, 120], [10000, 120], [100000, 1000]]) {
        const items = Array.from({ length: size }, (_, id) => ({ id: String(id), text: 'Synthetic post ' + id, type: 'tweet', author: 'test', date: '2026-01-01T00:00:00Z', likes: id % 9, url: '/test/status/' + id }));
        const before = oldPanel(items, rows);
        const after = newPanel(items, rows);
        results.push({ size, rows, before, after });
      }
      document.getElementById('out').textContent = JSON.stringify(results);
    </script>`;
    const file = path.join(temp, 'benchmark.html');
    fs.writeFileSync(file, html);
    const output = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--enable-precise-memory-info', '--js-flags=--expose-gc', ...(process.env.CI ? ['--no-sandbox'] : []), `--user-data-dir=${path.join(temp, 'profile')}`, '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 90000, maxBuffer: 16 * 1024 * 1024 });
    const result = output.match(/<pre id="out">([^<]+)<\/pre>/)?.[1];
    assert.ok(result, 'The Chrome panel benchmark did not produce a result');
    for (const row of JSON.parse(result)) {
      assert.equal(row.before.rows, row.rows);
      assert.equal(row.after.rows, row.rows);
      assert.equal(row.before.selected, row.rows);
      assert.equal(row.after.selected, row.rows);
      logResult(`${row.size} records / ${row.rows} rendered, DOM render`, row.before.renderMs, row.after.renderMs);
      logResult(`${row.size} records / ${row.rows} rendered, DOM selection`, row.before.selectionMs, row.after.selectionMs);
      console.log(`  Approx. retained JS heap delta: ${(row.before.heapDelta / 1048576).toFixed(2)} → ${(row.after.heapDelta / 1048576).toFixed(2)} MiB`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
