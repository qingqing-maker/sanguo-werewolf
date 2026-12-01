'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { version } = require('../package.json');

const assets = path.join(__dirname, '../public');
const origin = 'https://game.example';

function startWorker() {
  const handlers = {};
  const entries = new Map();
  const fetches = [];
  const cacheNames = new Set();
  const cache = {
    async addAll(paths) {
      for (const pathname of paths) {
        const url = new URL(pathname, origin);
        assert.ok(fs.statSync(path.join(assets, url.pathname)).isFile());
        entries.set(pathname, new Response('cached ' + pathname));
      }
    },
    async put(key, value) { entries.set(key, value); },
    async match(key) {
      const url = new URL(key.url ?? key, origin);
      return entries.get(url.pathname + url.search)?.clone();
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(assets, 'sw.js'), 'utf8'), {
    self: {
      location: { origin },
      addEventListener(type, handler) { handlers[type] = handler; },
      async skipWaiting() {},
    },
    caches: { async open(name) { cacheNames.add(name); return cache; } },
    fetch: async request => {
      fetches.push(request.url ?? request);
      return new Response('online', { headers: { 'X-Sanguo-App-Shell': '1' } });
    },
    URL, Response, AbortController, setTimeout, clearTimeout,
  });
  return {
    entries, fetches, cacheNames,
    async install() {
      let installed;
      handlers.install({ waitUntil(promise) { installed = promise; } });
      await installed;
    },
    load(pathname, mode = 'cors') {
      let response;
      handlers.fetch({
        request: { method: 'GET', mode, url: new URL(pathname, origin).href },
        respondWith(promise) { response = promise; },
      });
      return response;
    },
  };
}

test('页面脚本和样式按发行版本预缓存，重复打开时直接读缓存', async () => {
  const worker = startWorker();
  await worker.install();
  assert.ok(worker.cacheNames.has('sanguo-shell-' + version));
  const html = fs.readFileSync(path.join(assets, 'index.html'), 'utf8');
  const localAssets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:css|js)(?:\?[^"]*)?)"/g)];
  assert.ok(localAssets.length > 0);
  worker.fetches.length = 0;
  for (const [, src] of localAssets) {
    const url = new URL(src, origin);
    assert.equal(url.searchParams.get('v'), version);
    const key = url.pathname + url.search;
    assert.ok(worker.entries.has(key), '离线缓存缺少 ' + key);
    assert.equal(await (await worker.load(key)).text(), 'cached ' + key);
  }
  assert.equal(worker.fetches.length, 0);
});

test('缺失的静态资源和首页仍能联网，接口与其他版本交给浏览器', async () => {
  const worker = startWorker();
  await worker.install();
  const key = '/app.js?v=' + version;
  worker.entries.delete(key);
  assert.equal(await (await worker.load(key)).text(), 'online');
  assert.equal(await (await worker.load('/?room=abc', 'navigate')).text(), 'online');
  assert.equal(worker.load('/app.js?v=next'), undefined);
  assert.equal(worker.load('/api/tts/clips/example.mp3?room=abc'), undefined);
});
