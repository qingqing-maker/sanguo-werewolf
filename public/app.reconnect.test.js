'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const EventSequence = require('./event-sequence.js');

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...values) { values.forEach((value) => this.values.add(value)); }
  remove(...values) { values.forEach((value) => this.values.delete(value)); }
  toggle(value, force) {
    if (force === undefined ? !this.values.has(value) : force) this.values.add(value);
    else this.values.delete(value);
  }
  contains(value) { return this.values.has(value); }
}

class FakeElement {
  constructor(tagName = 'div', document = null) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = document;
    this.id = '';
    this.className = '';
    this.classList = new FakeClassList();
    this.style = { removeProperty(name) { delete this[name]; } };
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.clientTop = 0;
    this.listeners = {};
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    if (child.id && this.ownerDocument) this.ownerDocument.elements.set(child.id, child);
    return child;
  }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    if (this.id && this.ownerDocument) this.ownerDocument.elements.delete(this.id);
    this.parentNode = null;
  }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  setAttribute(name, value) { this[name] = String(value); }
  getBoundingClientRect() { return { top: 0, bottom: this.clientHeight }; }
  querySelectorAll() { return []; }
  querySelector(selector) {
    if (selector === '.toast-close') return this.children[0] || new FakeElement('span', this.ownerDocument);
    if (selector === '.vote-container:last-child') {
      return [...this.children].reverse().find((child) => String(child.className).includes('vote-container')) || null;
    }
    return null;
  }
  insertBefore(child, reference) {
    child.parentNode = this;
    const index = this.children.indexOf(reference);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
}

class FakeDocument {
  constructor() {
    this.elements = new Map();
    this.listeners = new Map();
    this.body = this.make('body', 'body');
    this.body.classList = new FakeClassList();
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  make(tag, id) {
    const element = new FakeElement(tag, this);
    element.id = id;
    this.elements.set(id, element);
    return element;
  }
  getElementById(id) {
    if (!this.elements.has(id)) this.body.appendChild(this.make('div', id));
    return this.elements.get(id);
  }
  createElement(tag) { return new FakeElement(tag, this); }
  querySelector(selector) {
    if (selector === '.game-header' || selector === 'header' || selector === '.header-controls') return this.body;
    return null;
  }
}

function makeHarness(savedScroll = new Map(), requireAudioGesture = false) {
  const document = new FakeDocument();
  document.body.classList.add('lobby-view');
  const ids = [
    'humanInputPanel', 'inputOptions', 'inputPrompt', 'inputTextArea', 'humanTextInput',
    'modelInfo', 'btnStart', 'btnJoin', 'btnPause', 'btnResume', 'btnRestart', 'controlBtns',
    'dialogueArea', 'welcomePanel', 'playerList', 'roundInfo', 'phaseBadge',
    'eventLog', 'difficultyBadge', 'toastContainer', 'modeSelect', 'characterPicker',
    'btnCreateRoom', 'btnCloseRoom', 'roomStatus', 'btnSettings',
    'gameEndModal', 'modalHeader', 'modalBody', 'complianceModal',
  ];
  ids.forEach((id) => document.body.appendChild(document.make('div', id)));
  document.getElementById('welcomePanel').parentNode = document.getElementById('dialogueArea');

  const storage = new Map([
    ['sanguo-session-token', 'A'.repeat(43)],
    ['compliance_ack_v1', '1'],
  ]);
  const timers = [];
  const fetchCalls = [];
  const audioInstances = [];
  const windowListeners = new Map();
  let pendingFetch = null;
  let userGesture = false;

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    open() { this.onopen?.(); }
    close(code = 1006) { this.readyState = FakeWebSocket.CLOSED; this.onclose?.({ code }); }
    message(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  }

  class FakeAudio {
    constructor() { this.paused = false; this.played = false; this.playCount = 0; audioInstances.push(this); }
    removeAttribute(name) { delete this[name]; }
    play() {
      if (requireAudioGesture && !this.activated && !userGesture) {
        return Promise.reject(Object.assign(new Error('Gesture required'), { name: 'NotAllowedError' }));
      }
      this.activated = true;
      this.played = true;
      this.paused = false;
      this.playCount++;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  const speechSynthesis = {
    cancelCount: 0, speakCount: 0, pauseCount: 0, resumeCount: 0, utterances: [], onvoiceschanged: null,
    getVoices: () => [],
    cancel() { this.cancelCount++; },
    pause() { this.pauseCount++; },
    resume() { this.resumeCount++; },
    speak(utterance) { this.speakCount++; this.utterances.push(utterance); },
  };
  const context = {
    console: { log() {}, warn() {}, error() {} },
    document,
    history: { scrollRestoration: 'auto' },
    confirm: () => true,
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    sessionStorage: { getItem: (key) => savedScroll.get(key) ?? null, setItem: (key, value) => savedScroll.set(key, value) },
    crypto: { getRandomValues: (array) => array.fill(1) },
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    Uint8Array,
    EventSequence,
    WebSocket: FakeWebSocket,
    location: { protocol: 'http:', host: 'localhost:3000' },
    URLSearchParams,
    setTimeout: (fn, delay) => { const timer = { fn, delay, active: true }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer) timer.active = false; },
    requestAnimationFrame: (fn) => fn(),
    fetch: (url, options) => {
      fetchCalls.push({ url, options });
      if (url === '/api/tts/status') return Promise.resolve({ ok: true, json: async () => ({ enabled: true }) });
      if (pendingFetch) return pendingFetch.promise;
      return Promise.resolve({ ok: true, blob: async () => ({}) });
    },
    speechSynthesis,
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    Audio: FakeAudio,
    AbortController,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    Blob,
    Set,
    Map,
    Date,
    JSON,
    Math,
    Promise,
    Array,
    Object,
    String,
    Number,
    RegExp,
  };
  context.window = { speechSynthesis, addEventListener: (type, listener) => windowListeners.set(type, listener) };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), context, { filename: 'app.js' });

  const evaluate = (expression) => vm.runInContext(expression, context);
  return {
    context, document, timers, fetchCalls, audioInstances, speechSynthesis, windowListeners,
    sockets: FakeWebSocket.instances,
    evaluate,
    click(expression) {
      userGesture = true;
      try { return evaluate(expression); }
      finally { userGesture = false; }
    },
    runNextTimer() {
      const timer = timers.find((candidate) => candidate.active);
      assert.ok(timer, '应存在待执行 timer');
      timer.active = false;
      timer.fn();
    },
    deferFetch() {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      pendingFetch = { promise, resolve };
      return pendingFetch;
    },
  };
}

function state(gameId = null, isRunning = false) {
  return {
    isRunning, paused: false, provider: 'mock', model: 'mock', gameId,
    phase: isRunning ? 'night' : null, round: isRunning ? 1 : 0,
    players: isRunning ? [{ id: 'p1', name: '诸葛亮', title: '卧龙', roleType: 'seer', faction: 'good', isAlive: true }] : [],
    aiDifficulty: 'standard', humanCharacterName: null,
  };
}

function authenticated(data = {}) {
  return {
    type: 'authenticated',
    data: {
      sessionId: 's1', seatId: null,
      isHost: false, isPresentationClient: false, presentationToken: 'P'.repeat(43),
      room: { exists: true, roomId: 'room-1', isCreator: true },
      capabilities: { createRoom: false, closeRoom: true, startGame: true, pauseGame: true, resumeGame: true, cancelGame: true, restartGame: true },
      state: state(), stateSequence: 0, hasReplay: false, pendingInput: null, ...data,
    },
  };
}

function logs(harness) {
  return harness.document.getElementById('eventLog').children.map((child) => child.textContent);
}

const flush = () => new Promise(resolve => setImmediate(resolve));

async function main() {
  console.log('\n=== 前端真实 app.js 重连状态机 VM 测试 ===\n');
  let passed = 0;
  let failed = 0;
  async function check(name, fn) {
    try { await fn(); passed++; process.stdout.write(`  ✓ ${name}\n`); }
    catch (error) { failed++; process.stdout.write(`  ✗ ${name}\n      ${String(error.message || error).split('\n')[0]}\n`); }
  }

  await check('观战猜测按轮保留，刷新后延续，终局只有四个全中才庆祝', async () => {
    const storage = new Map();
    const roster = Array.from({ length: 5 }, (_, i) => ({ id: 'p' + i, name: '武将' + i, title: '', isAlive: true }));
    function join(round) {
      const h = makeHarness(storage);
      h.sockets[0].open();
      h.sockets[0].message(authenticated({ spectatorRolesAvailable: true, state: { ...state('g1', true), round, players: roster } }));
      return h;
    }
    const first = join(1);
    for (const p of roster) first.evaluate(`toggleWolfPick('${p.id}')`);
    assert.equal(first.evaluate('guessPicks().length'), 4);
    for (const hits of [3, 4]) {
      const h = join(2);
      h.evaluate("toggleWolfPick('p0'); toggleWolfPick('p4')");
      assert.equal(h.evaluate("guessPicks(1).join(',')"), 'p0,p1,p2,p3');
      const socket = h.sockets[0];
      socket.message({ type: 'game_end', sequence: 1, data: { gameId: 'g1', winner: 'good', players: roster } });
      assert.deepEqual(socket.sent.at(-1), { type: 'score_wolf_guess', gameId: 'g1', picks: ['p1','p2','p3','p4'] });
      socket.message({ type: 'wolf_guess_result', data: { gameId: 'g1', hits } });
      const section = h.document.getElementById('guessResult');
      assert.equal(section.hidden, false);
      assert.equal(section.children.some(child => child.className === 'guess-confetti'), hits === 4);
      storage.set('sanguo-guess-g1', first.evaluate('JSON.stringify(guess)'));
    }
    const h = join(2);
    h.sockets[0].message({ type: 'spectator_roles', data: { gameId: 'g1', enabled: true, players: roster } });
    assert.equal(join(2).document.getElementById('btnGuess').hidden, true, '刷新保留亮身份后的锁定');
  });

  await check('首次连接只创建一个 socket，open 后只发送一次 authenticate', async () => {
    const h = makeHarness();
    assert.equal(h.sockets.length, 1);
    h.sockets[0].open();
    assert.deepEqual(h.sockets[0].sent, [{ type: 'authenticate', token: 'A'.repeat(43) }]);
    h.sockets[0].message(authenticated());
    assert.equal(h.evaluate('authenticated'), true);
    assert.equal(h.evaluate('isReconnect'), false);
  });

  await check('短断线清 pending、只安排一次 1s 重连，旧 generation 消息无效', async () => {
    const h = makeHarness();
    const first = h.sockets[0];
    first.open();
    first.message(authenticated({ state: state('g1', true), seatId: 'p1', pendingInput: { gameId: 'g1', requestId: 'r1', playerId: 'p1', prompt: '选', options: {} } }));
    assert.equal(h.evaluate('pendingHumanRequest.requestId'), 'r1');
    first.close(1006);
    assert.equal(h.evaluate('pendingHumanRequest'), null);
    assert.equal(h.timers.filter((timer) => timer.active && timer.delay === 1000).length, 1);
    h.runNextTimer();
    assert.equal(h.sockets.length, 2);
    first.message({ type: 'game_cancelled', data: { gameId: 'g1' }, sequence: 99 });
    assert.equal(h.evaluate('gameStarted'), true, '旧 socket 的迟到消息必须忽略');
  });

  await check('展示端 WebSocket 断线立即停止本地语音，避免接管页与旧页重叠', async () => {
    const h = makeHarness();
    const first = h.sockets[0];
    first.open();
    first.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true), stateSequence: 0 }));
    await flush();
    h.evaluate('backendTtsAvailable = true');
    first.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '断线停止' }, sequence: 1 });
    for (let i = 0; i < 8 && !h.evaluate('currentAudio'); i++) await flush();
    const audio = h.audioInstances[0];
    first.close(1006);
    assert.equal(audio.paused, true, '断线时应调用当前 Audio.pause()');
    assert.equal(h.evaluate('isPresentationClient'), false, '断线后展示端标记应立即撤销');
    assert.equal(h.evaluate('presentationToken'), null, '断线后短期展示凭证应立即清空');
  });

  await check('活动局重连恢复权威快照、pending，并用 stateSequence 去重', async () => {
    const h = makeHarness();
    const first = h.sockets[0];
    first.open();
    first.message(authenticated({ state: state('g1', true), seatId: 'p1', stateSequence: 5 }));
    first.close(1006);
    h.runNextTimer();
    const second = h.sockets[1];
    second.open();
    second.message(authenticated({ state: state('g1', true), seatId: 'p1', stateSequence: 5, pendingInput: { gameId: 'g1', requestId: 'r2', playerId: 'p1', prompt: '恢复', options: {} } }));
    assert.equal(h.evaluate('currentGameId'), 'g1');
    assert.equal(h.evaluate('pendingHumanRequest.requestId'), 'r2');
    const before = logs(h).length;
    second.message({ type: 'phase_change', data: { gameId: 'g1', phase: 'day', round: 1 }, sequence: 5 });
    assert.equal(logs(h).length, before);
    second.message({ type: 'phase_change', data: { gameId: 'g1', phase: 'day', round: 1 }, sequence: 6 });
    assert.ok(logs(h).length > before);
  });

  await check('重连后服务端无活动局且无回放，进入 lost-game 状态', async () => {
    const h = makeHarness();
    const first = h.sockets[0];
    first.open(); first.message(authenticated({ state: state('g1', true) }));
    first.close(1006); h.runNextTimer();
    const second = h.sockets[1]; second.open(); second.message(authenticated({ state: state(null, false), hasReplay: false }));
    assert.equal(h.evaluate('gameStarted'), false);
    assert.equal(h.evaluate('currentGameId'), null);
    assert.ok(logs(h).some((entry) => entry.includes('服务器无进行中对局')));
  });

  await check('4002 只呈现 terminal 语义且不自动重连', async () => {
    const h = makeHarness();
    h.sockets[0].open();
    h.sockets[0].close(4002);
    assert.equal(h.evaluate('reconnectStopped'), true);
    assert.equal(h.timers.some((timer) => timer.active && timer.delay === 1000), false);
    const allLogs = logs(h).join('\n');
    assert.ok(allLogs.includes('会话令牌无效'));
    assert.equal(allLogs.includes('正在自动重连'), false);
  });

  await check('公共回放结束明确退出活动局，重复 authenticated/connected 不重复恢复', async () => {
    const h = makeHarness();
    const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ state: state(null, false), hasReplay: true, replayGameId: 'old' }));
    const before = h.document.getElementById('dialogueArea').children.length;
    socket.message(authenticated({ state: state('should-ignore', true) }));
    assert.equal(h.evaluate('currentGameId'), null);
    socket.message({ type: 'connected', data: { message: 'legacy', state: state('legacy', true) } });
    assert.equal(h.evaluate('currentGameId'), null);
    socket.message({ type: 'replay_start', data: { gameId: 'old', count: 1 } });
    const timestamp = Date.UTC(2026, 10, 26, 8, 30, 0);
    socket.message({ type: 'player_speak', data: { gameId: 'old', playerId: 'p1', playerName: '诸葛亮', title: '卧龙', publicSpeech: '历史', innerThoughts: '', round: 1 }, sequence: 1, timestamp });
    socket.message({ type: 'replay_end', data: { gameId: 'old' } });
    assert.equal(h.evaluate('replaying'), false);
    assert.equal(h.evaluate('gameStarted'), false);
    assert.equal(h.evaluate('currentGameId'), null);
    const time = new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    assert.ok(logs(h).includes(`[${time}] 诸葛亮 发言`));
    assert.ok(h.document.getElementById('dialogueArea').children.length > before);
  });

  await check('结束对局返回大厅后刷新，整段历史回放不会盖掉大厅', () => {
    const savedScroll = new Map();
    const first = makeHarness(savedScroll);
    first.sockets[0].open();
    first.sockets[0].message(authenticated({ state: state('old', true) }));
    first.evaluate('restartGame()');
    assert.equal(first.sockets[0].sent.at(-1).type, 'cancel_game');
    assert.equal(first.document.body.classList.contains('lobby-view'), false, '收到终止事件前保留对局');
    first.sockets[0].message({ type: 'game_cancelled', data: { gameId: 'old' }, sequence: 1 });
    assert.equal(first.document.body.classList.contains('lobby-view'), true);

    const refreshed = makeHarness(savedScroll);
    const socket = refreshed.sockets[0];
    socket.open();
    socket.message(authenticated({ state: state('old', false), hasReplay: true, replayGameId: 'old' }));
    const replayStart = { type: 'game_start', sequence: 1, data: { gameId: 'old', players: state('old', true).players } };
    socket.message({ type: 'replay_start', data: { gameId: 'old', count: 1 } });
    socket.message(replayStart);
    socket.message({ type: 'replay_end', data: { gameId: 'old' } });

    assert.equal(refreshed.document.body.classList.contains('lobby-view'), true);
    assert.equal(refreshed.document.getElementById('welcomePanel').style.display, undefined);
    assert.equal(refreshed.evaluate('currentGameId'), null);
    assert.equal(refreshed.evaluate('gameStarted'), false);
    assert.equal(refreshed.evaluate('replaying'), false);
    assert.ok(!logs(refreshed).some(entry => entry.includes('回放')));

    socket.message({ ...replayStart, data: { ...replayStart.data, gameId: 'new' } });
    assert.equal(refreshed.document.body.classList.contains('lobby-view'), false);
    assert.equal(refreshed.evaluate('currentGameId'), 'new');
  });

  await check('主持人的最近存档随重连发送，终止对局时清除', () => {
    const h = makeHarness();
    const first = h.sockets[0];
    first.open();
    first.message(authenticated({ isHost: true, state: state('g1', true), stateSequence: 7 }));
    first.message({ type: 'game_checkpoint', data: { gameId: 'g1', value: 'v1.saved' } });
    first.close(1006);
    h.runNextTimer();
    const second = h.sockets[1];
    second.open();
    assert.equal(second.sent[0].checkpoint, 'v1.saved');
    second.message(authenticated({ isHost: true, state: { ...state('g1', true), paused: true }, stateSequence: 4, checkpointStatus: 'restored' }));
    assert.equal(h.evaluate('gamePaused'), true);
    second.message({ type: 'game_cancelled', data: { gameId: 'g1' }, sequence: 5 });
    assert.equal(h.context.localStorage.getItem('sanguo-game-checkpoint'), null);
    assert.equal(h.evaluate('gameStarted'), false);
  });

  await check('直接打开大厅入口时，旧回放不接管页面', () => {
    const h = makeHarness();
    h.context.location.search = '?view=lobby';
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ hasReplay: true, replayGameId: 'old' }));
    socket.message({ type: 'replay_start', data: { gameId: 'old', count: 1 } });
    assert.equal(h.document.body.classList.contains('lobby-view'), true);
    assert.equal(h.evaluate('replaying'), false);
  });

  await check('开局失败后可重试，等待结果期间只发送一次开局请求', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated());
    h.evaluate('startGame(); startGameAsPlayer("曹操");');
    assert.equal(socket.sent.filter(message => message.type === 'start_game').length, 1);
    assert.equal(h.document.getElementById('btnStart').disabled, true);

    socket.message({ type: 'error', data: { reason: 'rate_limited', retryAfterSeconds: 3 } });
    assert.equal(h.document.getElementById('btnStart').disabled, false);
    assert.match(h.document.getElementById('toastContainer').children.at(-1).innerHTML, /3 秒后重试/);
    h.evaluate('startGameAsPlayer("曹操")');
    assert.equal(socket.sent.at(-1).config.humanCharacterName, '曹操');
  });

  await check('回放按实际结局提示，隐藏暂停和继续', () => {
    const cases = [
      ['game_end', { winner: 'good', players: [] }, '本局已结算'],
      ['game_cancelled', {}, '本局已提前结束'],
      [null, {}, '本局记录止于中途'],
    ];
    for (const [type, data, expected] of cases) {
      const h = makeHarness();
      const socket = h.sockets[0];
      socket.open();
      socket.message(authenticated({ hasReplay: true, replayGameId: 'old' }));
      socket.message({ type: 'replay_start', data: { gameId: 'old', count: 3 } });
      socket.message({ type: 'game_start', data: { gameId: 'old', players: [] }, sequence: 1 });
      if (type) socket.message({ type, data: { ...data, gameId: 'old' }, sequence: 2 });
      socket.message({ type: 'replay_end', data: { gameId: 'old' } });
      assert.equal(h.document.getElementById('stageTitle').textContent, '历史回放');
      assert.equal(h.document.getElementById('btnPause').style.display, 'none');
      assert.equal(h.document.getElementById('btnResume').style.display, 'none');
      assert.ok(logs(h).some(line => line.includes(expected)));
    }
  });

  await check('旧 gameId、重复和倒序 sequence 在 DOM/TTS 前被拒绝', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ state: state('g2', true), stateSequence: 0 }));
    const before = h.document.getElementById('dialogueArea').children.length;
    socket.message({ type: 'player_speak', data: { gameId: 'old', playerName: 'A', title: '', publicSpeech: 'old' }, sequence: 1 });
    assert.equal(h.document.getElementById('dialogueArea').children.length, before);
    const event = { type: 'player_speak', data: { gameId: 'g2', playerName: 'A', title: '', publicSpeech: 'one' }, sequence: 1 };
    socket.message(event); socket.message(event);
    socket.message({ ...event, sequence: 0 });
    assert.equal(h.document.getElementById('dialogueArea').children.length, before + 1);
  });

  await check('开局更新模型名，警长发言保留头像与真人标记', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ seatId: 'p1' }));
    const player = { id: 'p1', name: '典韦', title: '古之恶来', roleType: 'villager', isAlive: true };
    socket.message({ type: 'game_start', data: { gameId: 'g1', players: [player], model: 'new-model' }, sequence: 1 });
    assert.equal(h.document.getElementById('modelInfo').textContent, '模型: new-model');

    const speeches = [
      { type: 'sheriff_speech', data: { playerId: 'p1', playerName: '典韦' }, name: '🏅 典韦' },
      { type: 'sheriff_pk_speech', data: { playerId: 'p1', playerName: '典韦' }, name: '⚔️ 典韦' },
      { type: 'sheriff_final_speech', data: { sheriffId: 'p1', sheriffName: '典韦' }, name: '🏅 警长典韦' },
    ];
    speeches.forEach(({ type, data, name }, index) => {
      socket.message({ type, data: { ...data, gameId: 'g1', speech: '我是典韦。' }, sequence: index + 2 });
      const [avatar, label, badge] = h.document.getElementById('dialogueArea').children.at(-1).children[0].children;
      assert.equal(avatar.children[0].children[0].src, 'images/portraits/dian-wei.webp');
      assert.equal(label.textContent, name);
      assert.equal(badge.textContent, '你');
    });
  });

  await check('大厅展示存档阶段，点继续才恢复并继续原局', () => {
    const h = makeHarness();
    h.context.localStorage.setItem('sanguo-game-checkpoint', JSON.stringify({ gameId: 'g1', value: 'v1.saved', round: 2, phase: 'day', savedAt: 1800000000000 }));
    const first = h.sockets[0];
    first.open();
    assert.equal(first.sent[0].deferCheckpoint, true);
    first.message(authenticated({ checkpointStatus: 'available' }));
    assert.equal(h.document.getElementById('lobbySave').hidden, false);
    assert.match(h.document.getElementById('lobbySaveInfo').textContent, /已保存到第 2 轮白天/);
    h.evaluate('continueSavedGame()');
    const second = h.sockets[1];
    second.open();
    assert.equal(second.sent[0].checkpoint, 'v1.saved');
    assert.equal(second.sent[0].deferCheckpoint, undefined);
    second.message(authenticated({ isHost: true, state: { ...state('g1', true), paused: true }, checkpointStatus: 'restored' }));
    assert.equal(second.sent.at(-1).type, 'resume_game');
  });

  await check('线索板记录公开自称、质疑与票型，刷新沿用本局私有标记', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    const list = [{ id: 'p1', name: '周瑜' }, { id: 'p2', name: '曹操' }];
    socket.message(authenticated());
    socket.message({ type: 'game_start', data: { gameId: 'g1', players: list }, sequence: 1 });
    socket.message({ type: 'phase_change', data: { gameId: 'g1', phase: 'day', round: 2 }, sequence: 2 });
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerId: 'p1', playerName: '周瑜', publicSpeech: '我是预言家，怀疑曹操。', innerThoughts: '隐私' }, sequence: 3 });
    socket.message({ type: 'player_vote', data: { gameId: 'g1', voterId: 'p1', voterName: '周瑜', targetId: 'p2', targetName: '曹操', reason: '私下想法' }, sequence: 4 });
    const notes = h.evaluate('JSON.stringify([...clueRows])');
    assert.match(notes, /自称预言家/);
    assert.match(notes, /受到周瑜质疑/);
    assert.match(notes, /投给 曹操/);
    assert.doesNotMatch(notes, /隐私|私下想法/);
    h.evaluate('cluePerson = "p2"; setClueMark("suspect"); resetClueBoard("g1");');
    assert.equal(h.evaluate('clueMarks.p2'), 'suspect');
    h.evaluate('resetClueBoard("g2")');
    assert.equal(h.evaluate('clueMarks.p2'), undefined);
  });

  await check('后台和页面离开会通知服务端，前台和缓存返回不会自动继续', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, supportsPageVisibility: true, state: state('g1', true) }));
    h.document.hidden = true;
    h.document.listeners.get('visibilitychange')();
    assert.deepEqual(socket.sent.at(-1), { type: 'page_visibility', visible: false });
    socket.message({ type: 'game_paused', data: { gameId: 'g1', reason: 'host_away' }, sequence: 1 });
    assert.ok(logs(h).some(line => line.includes('主持人已离开')));
    h.document.hidden = false;
    h.document.listeners.get('visibilitychange')();
    assert.deepEqual(socket.sent.at(-1), { type: 'page_visibility', visible: true });
    assert.equal(h.evaluate('gamePaused'), true);
    h.windowListeners.get('pagehide')();
    assert.deepEqual(socket.sent.at(-1), { type: 'page_visibility', visible: false });
    h.windowListeners.get('pageshow')({ persisted: true });
    assert.equal(h.sockets.length, 2);
    assert.ok(!h.sockets.flatMap(s => s.sent).some(event => event.type === 'resume_game'));
  });

  await check('模型故障重连仍显示重试，恢复后清除故障提示', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, state: { ...state('g1', true), paused: true, modelFailure: 'timeout' } }));
    assert.equal(h.document.getElementById('btnMobilePause').textContent, '重试 AI');
    assert.match(h.document.getElementById('modelRetryNotice').textContent, /模型请求超时/);
    h.evaluate('toggleMatchPause()');
    assert.equal(socket.sent.at(-1).type, 'resume_game');
    socket.message({ type: 'game_resumed', data: { gameId: 'g1' }, sequence: 1 });
    assert.equal(h.document.getElementById('modelRetryNotice').hidden, true);
    assert.equal(h.document.getElementById('btnMobilePause').textContent, '暂停');
  });

  await check('下一名角色的文字等待上一段 TTS 播放结束后才显示', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true), stateSequence: 0 }));
    await flush();
    h.evaluate('backendTtsAvailable = true');
    const dialogue = h.document.getElementById('dialogueArea');
    const before = dialogue.children.length;

    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '第一段' }, sequence: 1 });
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '乙', title: '', publicSpeech: '第二段' }, sequence: 2 });

    assert.equal(dialogue.children.length, before + 1, '第一名角色应立即显示，第二名角色仍在等待');
    await flush();
    await flush();
    assert.equal(h.audioInstances.length, 1, '第一段后端 TTS 应已创建音频播放器');
    h.audioInstances[0].onended();
    assert.equal(dialogue.children.length, before + 2, '第一段音频结束后才显示第二名角色');
    await flush(); await flush();
    assert.equal(h.audioInstances.length, 1, '下一名角色复用已激活的播放器');
  });

  await check('主持人只在当前发言 TTS 结束后发送对应 sequence 回执', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true), stateSequence: 0 }));
    await flush();
    h.evaluate('backendTtsAvailable = true');
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '等待读完' }, sequence: 4 });
    await flush(); await flush();
    assert.equal(socket.sent.some((message) => message.type === 'speech_presented'), false, '播放结束前不得回执');
    const ttsRequest = h.fetchCalls.find((call) => call.url === '/api/tts');
    assert.equal(ttsRequest.options.headers['X-Presentation-Token'], 'P'.repeat(43));
    h.audioInstances[0].onended();
    assert.deepEqual(socket.sent.at(-1), {
      type: 'speech_presented',
      data: { gameId: 'g1', sequence: 4 },
    });
  });

  await check('暂停会暂停当前音频，继续后恢复且不会提前回执', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true), stateSequence: 0 }));
    await flush();
    h.evaluate('backendTtsAvailable = true');
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '暂停测试' }, sequence: 1 });
    for (let i = 0; i < 5 && !h.evaluate('currentAudio'); i++) await flush();
    const audio = h.audioInstances[0];
    socket.message({ type: 'game_paused', data: { gameId: 'g1' }, sequence: 2 });
    assert.equal(audio.paused, true, '暂停事件应调用当前 Audio.pause()');
    assert.equal(socket.sent.some((message) => message.type === 'speech_presented'), false, '暂停时不得把当前发言标记为已播完');
    socket.message({ type: 'game_resumed', data: { gameId: 'g1' }, sequence: 3 });
    assert.ok(audio.playCount >= 2, '继续后应恢复当前音频');
    assert.ok(h.document.getElementById('dialogueArea').children.some(entry =>
      entry.children[0]?.textContent === '▶ 游戏已继续'));
    audio.onended();
    assert.equal(socket.sent.at(-1).data.sequence, 1, '恢复后真正 ended 才回执原发言 sequence');
  });

  await check('加载语音时快速暂停再继续，旧播放请求中止不会跳过发言', async () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true) }));
    await flush();
    let interruptFirstPlay;
    const playNormally = h.context.Audio.prototype.play;
    h.context.Audio.prototype.play = function () {
      this.play = playNormally;
      return new Promise((_, reject) => { interruptFirstPlay = reject; });
    };
    const voice = h.deferFetch();
    socket.message({ type: 'player_speak', data: { gameId: 'g1', publicSpeech: '加载中暂停' }, sequence: 1 });
    voice.resolve({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({ clip: '/api/tts/clips/' + 'x'.repeat(32) + '.mp3' }) });
    await flush();
    socket.message({ type: 'game_paused', data: { gameId: 'g1' }, sequence: 2 });
    socket.message({ type: 'game_resumed', data: { gameId: 'g1' }, sequence: 3 });
    interruptFirstPlay(Object.assign(new Error('play interrupted by pause'), { name: 'AbortError' }));
    await flush();
    const acknowledgments = () => socket.sent.filter(event => event.type === 'speech_presented');
    assert.equal(acknowledgments().length, 0, '继续后仍要等这段语音读完');
    assert.equal(h.document.getElementById('voiceRecovery').hidden, true);
    h.audioInstances[0].onended();
    assert.deepEqual(acknowledgments().map(event => event.data.sequence), [1]);
  });

  await check('手机在点击开局时激活播放器，后续发言复用同一播放器', async () => {
    const h = makeHarness(new Map(), true);
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, capabilities: { startGame: true } }));
    assert.equal(h.document.getElementById('btnTts')['aria-pressed'], 'true');
    h.click('startGame()');
    assert.equal(h.audioInstances[0].playCount, 1);
    socket.message({
      type: 'game_start', data: { gameId: 'g1', players: [], config: {} }, sequence: 1,
    });
    socket.message({
      type: 'player_speak', data: { gameId: 'g1', publicSpeech: '这是手机上播出的第一段发言' }, sequence: 2,
    });
    await flush();
    assert.equal(h.audioInstances.length, 1);
    assert.equal(h.audioInstances[0].playCount, 2);
    assert.equal(h.speechSynthesis.speakCount, 0);
  });

  await check('语音服务超时且浏览器朗读未启动，文字保留并给原发言回执', async () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true) }));
    await flush();
    const deferred = h.deferFetch();
    socket.message({ type: 'player_speak', data: { gameId: 'g1', publicSpeech: '请听我说' }, sequence: 1 });
    deferred.resolve({ ok: false, status: 503, json: async () => ({ reason: 'tts_timeout' }) });
    await flush();
    assert.equal(h.speechSynthesis.speakCount, 1);
    assert.equal(socket.sent.some(message => message.type === 'speech_presented'), false);
    const startTimeout = h.timers.find(timer => timer.active && timer.delay === 3000);
    assert.ok(startTimeout);
    await startTimeout.fn();
    assert.equal(socket.sent.at(-1).type, 'speech_presented');
    assert.equal(socket.sent.at(-1).data.sequence, 1);
  });

  await check('手机拦截自动播放后保留原生音频入口，对局继续且不会再合成', async () => {
    const h = makeHarness(new Map(), true);
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true) }));
    await flush();
    const voice = h.deferFetch();
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '曹操', publicSpeech: '请听我说' }, sequence: 1 });
    const clip = '/api/tts/clips/' + 'x'.repeat(32) + '.mp3';
    voice.resolve({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({ clip }) });
    await flush();
    assert.equal(h.document.getElementById('voiceRecovery').hidden, false);
    assert.equal(h.document.getElementById('voiceRecoveryAudio').src, clip);
    assert.equal(h.document.getElementById('voiceRecoveryAudio').hidden, false);
    assert.equal(h.speechSynthesis.speakCount, 0);
    assert.equal(socket.sent.at(-1).type, 'speech_presented');
  });

  await check('活动局恢复只朗读服务端仍在等待的当前发言，其余历史只显示文字', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    const speechHistory = [
      { type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '已完成' }, sequence: 1 },
      { type: 'game_paused', data: { gameId: 'g1' }, sequence: 2 },
      { type: 'game_resumed', data: { gameId: 'g1' }, sequence: 3 },
      { type: 'player_speak', data: { gameId: 'g1', playerName: '乙', title: '', publicSpeech: '待完成' }, sequence: 4 },
    ];
    socket.message(authenticated({
      isHost: true,
      isPresentationClient: true,
      state: state('g1', true),
      stateSequence: 4,
      publicTimeline: speechHistory,
      pendingPresentationSequence: 4,
    }));
    await flush();
    assert.deepEqual(h.fetchCalls.filter(call => call.url === '/api/tts').map(call => JSON.parse(call.options.body).text), ['待完成']);
    assert.equal(h.document.getElementById('dialogueArea').children.filter((child) => child.className === 'message').length, 2);
    assert.ok(h.document.getElementById('dialogueArea').children.some(entry =>
      entry.children[0]?.textContent === '▶ 游戏已继续'));
    h.audioInstances[0].onended();
    assert.equal(socket.sent.at(-1).data.sequence, 4);
  });

  await check('历史回放结束仍会保存位置，刷新同一局后恢复三个区域', () => {
    const savedScroll = new Map();
    const replay = (h, gameId) => {
      const socket = h.sockets[0];
      socket.open();
      socket.message(authenticated({ hasReplay: true, replayGameId: gameId }));
      socket.message({ type: 'replay_start', data: { gameId, count: 0 } });
      socket.message({ type: 'replay_end', data: { gameId } });
    };
    const panes = ['dialogueArea', 'eventLog', 'playerList'];
    const first = makeHarness(savedScroll);
    replay(first, 'old');
    for (const [index, id] of panes.entries()) {
      Object.assign(first.document.getElementById(id), { scrollHeight: 600, clientHeight: 100, scrollTop: 120 + index });
    }
    first.document.getElementById('playerList').scrollLeft = 75;
    first.windowListeners.get('pagehide')();

    const reloaded = makeHarness(savedScroll);
    replay(reloaded, 'old');
    assert.deepEqual(panes.map(id => reloaded.document.getElementById(id).scrollTop), [120, 121, 122]);
    assert.equal(reloaded.document.getElementById('playerList').scrollLeft, 75);

    const differentGame = makeHarness(savedScroll);
    replay(differentGame, 'different');
    assert.deepEqual(panes.map(id => differentGame.document.getElementById(id).scrollTop), [0, 0, 0]);
  });

  await check('现场收到新发言时保留正在阅读的位置，位于底部时跟随', () => {
    const h = makeHarness();
    const socket = h.sockets[0];
    socket.open();
    socket.message(authenticated({ state: state('g1', true) }));
    const dialogue = h.document.getElementById('dialogueArea');
    const eventLog = h.document.getElementById('eventLog');
    Object.assign(dialogue, { scrollHeight: 600, clientHeight: 100, scrollTop: 175 });
    Object.assign(eventLog, { scrollHeight: 300, clientHeight: 100, scrollTop: 200 });
    socket.message({ type:'player_speak', data: { gameId: 'g1', playerName: '诸葛亮', publicSpeech: '继续发言' }, sequence: 1 });
    assert.equal(dialogue.scrollTop, 175);
    assert.equal(dialogue.children.at(-1).dataset.eventSequence, '1');
    assert.equal(eventLog.scrollTop, 300);
    assert.equal(eventLog.children.at(-1).dataset.eventSequence, '1');
  });

  await check('replay_start 作废在途 TTS，回放对白静音，结束后实时对白恢复', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: true, state: state('g1', true), stateSequence: 0 }));
    await flush();
    h.evaluate('backendTtsAvailable = true');
    const deferred = h.deferFetch();
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: 'A', title: '', publicSpeech: '在途' }, sequence: 1 });
    assert.ok(h.fetchCalls.some((call) => call.url === '/api/tts'));
    socket.message({ type: 'replay_start', data: { gameId: 'old', count: 1 } });
    assert.ok(h.speechSynthesis.cancelCount > 0);
    socket.message({ type: 'player_speak', data: { gameId: 'old', playerName: 'A', title: '', publicSpeech: '历史' }, sequence: 1 });
    const ttsCallsDuringReplay = h.fetchCalls.filter((call) => call.url === '/api/tts').length;
    deferred.resolve({ ok: true, blob: async () => ({}) });
    await flush();
    assert.equal(h.audioInstances.length, 0, '旧代 fetch 返回后不得创建音频');
    socket.message({ type: 'replay_end', data: { gameId: 'old' } });
    h.evaluate('currentGameId = "g2"; gameStarted = true');
    h.context.fetch = (url, options) => { h.fetchCalls.push({ url, options }); return Promise.resolve({ ok: true, blob: async () => ({}) }); };
    socket.message({ type: 'player_speak', data: { gameId: 'g2', playerName: 'A', title: '', publicSpeech: '实时' }, sequence: 1 });
    await flush();
    assert.ok(h.fetchCalls.filter((call) => call.url === '/api/tts').length > ttsCallsDuringReplay);
  });

  await check('非展示标签页只显示文字，不合成 TTS，也不能发送播放回执', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ isHost: true, isPresentationClient: false, state: state('g1', true), stateSequence: 0 }));
    await flush();
    const before = h.document.getElementById('dialogueArea').children.length;
    socket.message({ type: 'player_speak', data: { gameId: 'g1', playerName: '甲', title: '', publicSpeech: '只显示' }, sequence: 1 });
    assert.equal(h.document.getElementById('dialogueArea').children.length, before + 1);
    assert.equal(h.fetchCalls.filter((call) => call.url === '/api/tts').length, 0);
    assert.equal(socket.sent.some((message) => message.type === 'speech_presented'), false);
  });

  await check('wrong-seat 不污染 pending；拒绝保留、接受清理；提交携带权威标识', async () => {
    const h = makeHarness(); const socket = h.sockets[0]; socket.open();
    socket.message(authenticated({ state: state('g1', true), seatId: 'p1' }));
    socket.message({ type: 'human_input_required', data: { gameId: 'g1', requestId: 'bad', playerId: 'p2', prompt: '错', options: {} }, sequence: 1 });
    assert.equal(h.evaluate('pendingHumanRequest'), null);
    socket.message({ type: 'human_input_required', data: { gameId: 'g1', requestId: 'good', playerId: 'p1', prompt: '对', options: { targets: ['p1'] } }, sequence: 2 });
    h.evaluate('submitHumanChoice("p1")');
    assert.deepEqual(socket.sent.at(-1).data.gameId, 'g1');
    assert.deepEqual(socket.sent.at(-1).data.requestId, 'good');
    socket.message({ type: 'human_input_result', data: { accepted: false, reason: 'stale_request' } });
    assert.equal(h.evaluate('pendingHumanRequest.requestId'), 'good');
    socket.message({ type: 'human_input_result', data: { accepted: true } });
    assert.equal(h.evaluate('pendingHumanRequest'), null);
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  if (failed > 0) process.exitCode = 1;
}

main();
