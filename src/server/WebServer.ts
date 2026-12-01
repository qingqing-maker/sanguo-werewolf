import express from 'express';
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import { randomBytes } from 'node:crypto';
import { EventBus, GameEventBus } from '../game/EventBus';
import { EventPlayerSnapshot, GameUIEvent } from '../game/GameEvents';
import { GameController } from './GameController';
import { EventLog } from './EventLog';
import { GameCheckpoint } from '../game/GameEngine';
import { createCheckpointCodec, GameCheckpointCodec, MAX_CHECKPOINT_LENGTH } from './GameCheckpointCodec';
import { getTTSService } from '../tts/TTSServiceFactory';
import { TTSService } from '../tts/TTSService';
import { TTSErrorReason, TTSServiceError } from '../tts/TTSProvider';
import { readSettings, writeSettings } from './EnvConfig';
import { resetBudgetLedger } from '../llm/BudgetLedger';
import { EVENT_POLICIES, projectEventForPublicReplay, projectEventForViewer, projectPlayersForViewer, ViewerContext } from './EventVisibility';
import { SessionRecord, SessionRegistry } from './SessionRegistry';
import { ClientCommand, decodeClientCommand, decodeGameConfig, transportEvent, TransportCapabilities, TransportReasonCode } from './WebProtocol';

interface ConnectionContext {
  ws: WebSocket;
  connectionId: string;
  session: SessionRecord | null;
  authTimer: NodeJS.Timeout | null;
  isPresentationClient: boolean;
  pageVisible: boolean;
  awaitingPong: boolean;
}

export interface WebServerOptions {
  port?: number;
  controller?: GameController;
  eventLog?: EventLog;
  authTimeoutMs?: number;
  sessionRegistry?: SessionRegistry;
  ttsService?: TTSService;
  eventBus?: GameEventBus;
  hostDisconnectGraceMs?: number;
  hostPauseGraceMs?: number;
  heartbeatIntervalMs?: number;
  controlCooldownMs?: number;
  minorControlCooldownMs?: number;
  checkpointKey?: string;
  gateway?: { roomId?: string; onRoomClosed?: () => void };
}

type CheckpointStatus = 'available' | 'restored' | 'invalid' | 'ended' | 'disabled' | 'unavailable';
const MAX_COMMAND_BYTES = 32_768;
const MAX_AUTHENTICATION_BYTES = MAX_CHECKPOINT_LENGTH + 512;
const TTS_CLIP_TTL_MS = 10 * 60_000;
const TTS_CLIP_LIMIT = 6;

/** Express + WebSocket 服务；认证、座位与权限均绑定到服务端会话。 */
export class WebServer {
  private readonly app = express();
  private readonly server = createServer(this.app);
  private readonly wss: WebSocketServer;
  private readonly gateway: WebServerOptions['gateway'];
  private readonly clients = new Set<ConnectionContext>();
  private readonly gameController: GameController;
  private readonly eventLog: EventLog;
  private readonly sessions: SessionRegistry;
  private readonly ttsService: TTSService;
  private readonly ttsClips = new Map<string, { audio: Buffer; expiresAt: number }>();
  private readonly eventBus: GameEventBus;
  private readonly checkpointCodec?: GameCheckpointCodec;
  private readonly authTimeoutMs: number;
  private readonly hostDisconnectGraceMs: number;
  private readonly hostPauseGraceMs: number;
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly controlCooldownMs: number;
  private readonly minorControlCooldownMs: number;
  private readonly controlTimestamps = new Map<string, Map<string, number>>();
  private unsubscribeEventBus: (() => void) | null = null;
  private hostReleaseTimer: NodeJS.Timeout | null = null;
  private hostPauseTimer: NodeJS.Timeout | null = null;
  private pendingHostReleaseSession: SessionRecord | null = null;
  private presentationConnectionId: string | null = null;
  private presentationToken: string | null = null;
  private spectatorResult: { gameId: string; players: EventPlayerSnapshot[] } | null = null;
  private port: number;
  private nextConnectionId = 1;

  constructor(options: WebServerOptions = {}) {
    this.port = options.port ?? parseInt(process.env.PORT || '3000', 10);
    this.gateway = options.gateway;
    this.wss = new WebSocketServer({
      ...(this.gateway ? { noServer: true } : { server: this.server }), maxPayload: MAX_AUTHENTICATION_BYTES,
    });
    this.eventBus = options.eventBus ?? new EventBus();
    this.checkpointCodec = createCheckpointCodec(options.checkpointKey);
    this.gameController = options.controller ?? new GameController(
      undefined,
      this.eventBus,
      this.checkpointCodec ? checkpoint => this.publishCheckpoint(checkpoint) : undefined,
    );
    this.eventLog = options.eventLog ?? new EventLog();
    this.sessions = options.sessionRegistry ?? new SessionRegistry();
    this.ttsService = options.ttsService ?? getTTSService();
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.hostDisconnectGraceMs = options.hostDisconnectGraceMs ?? this.readNonNegativeInt('HOST_DISCONNECT_GRACE_MS', 90_000);
    this.hostPauseGraceMs = options.hostPauseGraceMs ?? 750;
    this.controlCooldownMs = options.controlCooldownMs ?? this.readNonNegativeInt('CONTROL_COOLDOWN_MS', 10_000);
    this.minorControlCooldownMs = options.minorControlCooldownMs ?? this.readNonNegativeInt('MINOR_CONTROL_COOLDOWN_MS', 1_000);
    this.setupExpress();
    this.setupWebSocket();
    this.unsubscribeEventBus = this.eventBus.onAll(event => this.handleGameEvent(event));
    this.heartbeatTimer = setInterval(() => this.checkConnections(), options.heartbeatIntervalMs ?? 10_000).unref();
  }

  handleHttp(request: IncomingMessage, response: ServerResponse): void {
    this.app(request, response);
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, client => this.wss.emit('connection', client));
  }

  reserveRoom(token: string): boolean {
    const roomId = this.gateway?.roomId;
    const session = roomId && this.sessions.authenticate(token);
    return !!session && this.sessions.createRoom(session, roomId) === 'created';
  }

  hasConnectedHost(): boolean {
    return !!this.presentationConnectionId;
  }

  isGameRunning(): boolean {
    return this.gameController.getState().isRunning;
  }

  private setupExpress(): void {
    this.app.disable('x-powered-by');
    if (process.env.TRUST_PROXY === '1') this.app.set('trust proxy', 1);
    this.app.use((req, res, next) => {
      if (req.path === '/' || req.path === '/index.html') res.setHeader('X-Sanguo-App-Shell', '1');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; " +
        "media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
      next();
    });
    this.app.use(express.json({ limit: '32kb' }));
    this.app.get('/healthz', (_req, res) => {
      const state = this.gameController.getState();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ status: 'ok', roomCreated: this.sessions.hasRoom(), gameRunning: state.isRunning, checkpoints: !!this.checkpointCodec });
    });
    const assets = path.resolve(__dirname, '../../public');
    this.app.use('/images', express.static(path.join(assets, 'images'), { maxAge: '1d' }));
    this.app.use(express.static(assets));

    const authenticatedOnly: express.RequestHandler = (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      const session = this.sessions.findBearer(req.header('authorization'));
      if (!session) { res.status(401).json({ success: false, reason: 'authentication_required' }); return; }
      next();
    };
    const hostOnly: express.RequestHandler = (req, res, next) => {
      const session = this.sessions.findBearer(req.header('authorization'));
      if (!session) { res.status(401).json({ success: false, reason: 'authentication_required' }); return; }
      if (!session.isHost) { res.status(403).json({ success: false, reason: 'forbidden' }); return; }
      res.setHeader('Cache-Control', 'no-store');
      next();
    };
    const noStore: express.RequestHandler = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };

    this.app.post('/api/game/start', hostOnly, async (req, res) => {
      const session = this.sessions.findBearer(req.header('authorization'))!;
      const retryAfterSeconds = this.consumeControlPermit(session, 'start_restart', this.controlCooldownMs);
      if (retryAfterSeconds !== null) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({ success: false, reason: 'rate_limited', retryAfterSeconds });
        return;
      }
      const rawConfig = req.body?.config;
      const config = decodeGameConfig(rawConfig);
      if (config === null) { res.status(400).json({ success: false, reason: 'invalid_message' }); return; }
      try {
        const run = this.gameController.startGame(rawConfig === undefined ? undefined : config);
        res.json({ success: true, message: '游戏已启动' });
        run.catch(error => console.error('[API] 游戏错误:', error instanceof Error ? error.message : String(error)));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'GAME_BUSY') { res.status(409).json({ success: false, reason: 'busy' }); return; }
        console.error('[API] 游戏错误:', message);
        res.status(500).json({ success: false, reason: 'server_error' });
      }
    });
    this.app.post('/api/game/pause', hostOnly, (req, res) => this.handleHttpControl(req, res, 'pause', () => this.gameController.pauseGame()));
    this.app.post('/api/game/resume', hostOnly, (req, res) => this.handleHttpControl(req, res, 'resume', () => this.gameController.resumeGame()));
    this.app.post('/api/game/cancel', hostOnly, (req, res) => this.handleHttpControl(req, res, 'cancel', () => this.gameController.cancelGame()));
    this.app.post('/api/game/join', hostOnly, (_req, res) => res.status(410).json({ success: false, reason: 'deprecated' }));
    this.app.post('/api/game/leave', hostOnly, (_req, res) => res.status(410).json({ success: false, reason: 'deprecated' }));

    this.app.get('/api/game/state', noStore, (_req, res) => {
      const state = this.gameController.getState();
      res.json({ ...state, humanCharacterName: null, players: projectPlayersForViewer(state.players, { kind: 'spectator', omniscient: false }) });
    });
    this.app.get('/api/game/players', noStore, (_req, res) => {
      res.json({ players: projectPlayersForViewer(this.gameController.getPlayers(), { kind: 'spectator', omniscient: false }) });
    });

    this.app.get('/api/tts/status', authenticatedOnly, (_req, res) => {
      res.json(this.ttsService.status());
    });
    this.app.get('/api/tts/clips/:clipId.mp3', noStore, (req, res) => {
      const clipId = req.params.clipId as string;
      const clip = this.ttsClips.get(clipId);
      if (!clip || clip.expiresAt <= Date.now()) {
        this.ttsClips.delete(clipId);
        res.sendStatus(404);
        return;
      }
      const length = clip.audio.length;
      const ranges = req.range(length);
      res.setHeader('Accept-Ranges', 'bytes');
      if (ranges === -1) {
        res.setHeader('Content-Range', `bytes */${length}`);
        res.sendStatus(416);
        return;
      }
      res.type('audio/mpeg');
      if (ranges && ranges !== -2 && ranges.type === 'bytes' && ranges.length === 1) {
        const { start, end } = ranges[0];
        res.setHeader('Content-Range', `bytes ${start}-${end}/${length}`);
        res.status(206).send(clip.audio.subarray(start, end + 1));
        return;
      }
      res.send(clip.audio);
    });
    this.app.post('/api/tts', hostOnly, async (req, res) => {
      const session = this.sessions.findBearer(req.header('authorization'))!;
      const presenter = this.presentationConnectionId
        ? [...this.clients].find(context => context.connectionId === this.presentationConnectionId)
        : null;
      if (
        !presenter
        || presenter.session !== session
        || req.header('x-presentation-token') !== this.presentationToken
      ) {
        res.status(403).json({ success: false, reason: 'forbidden' });
        return;
      }
      try {
        const result = await this.ttsService.synthesize({
          sessionId: session.sessionId,
          ip: this.requestIp(req),
          text: req.body?.text,
          playerName: typeof req.body?.playerName === 'string' ? req.body.playerName.slice(0, 64) : undefined,
        });
        // 媒体标签可以用短期随机链接发起自己的 HTTP Range 请求，无需持有主持人凭证。
        res.vary('Accept');
        if (req.get('accept') === 'application/json') {
          const id = randomBytes(24).toString('base64url');
          if (this.ttsClips.size >= TTS_CLIP_LIMIT) this.ttsClips.delete(this.ttsClips.keys().next().value!);
          this.ttsClips.set(id, { audio: result.audio, expiresAt: Date.now() + TTS_CLIP_TTL_MS });
          res.json({ clip: `/api/tts/clips/${id}.mp3` });
          return;
        }
        res.type('audio/mpeg').send(result.audio);
      } catch (error: unknown) {
        const stable = error instanceof TTSServiceError
          ? error
          : new TTSServiceError('tts_provider_unavailable', 'TTS provider 调用失败', undefined, error);
        const status = this.ttsHttpStatus(stable.reason);
        if (status === 503) console.warn('[TTS]', JSON.stringify({ roomId: this.gateway?.roomId, reason: stable.reason }));
        if (stable.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(stable.retryAfterSeconds));
        res.status(status).json({ success: false, reason: stable.reason });
      }
    });

    if (this.gateway) return; // 共享的模型、语音和预算配置由部署环境管理。

    this.app.get('/api/settings', hostOnly, (_req, res) => {
      try { res.json({ success: true, settings: readSettings() }); }
      catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
    });
    this.app.post('/api/settings', hostOnly, (req, res) => {
      try {
        const updates = req.body?.settings;
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) { res.status(400).json({ success: false, error: '缺少 settings 对象' }); return; }
        const { applied, errors } = writeSettings(updates);
        const budgetKeys = ['LLM_PROVIDER', 'LLM_MODEL_ID', 'LLM_TOKEN_BUDGET', 'LLM_CALL_BUDGET'];
        if (applied.some(key => budgetKeys.includes(key))) resetBudgetLedger();
        res.json({ success: Object.keys(errors).length === 0, applied, errors });
      } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
    });
    this.app.post('/api/settings/test-mode', hostOnly, (_req, res) => {
      try {
        const current = readSettings();
        const isMock = (current.LLM_PROVIDER?.value || '').toLowerCase() === 'mock';
        const updates = isMock ? { LLM_PROVIDER: 'volcengine', FAST_MODE: '0', TTS_PROVIDER: 'volc' } : { LLM_PROVIDER: 'mock', FAST_MODE: '1', TTS_PROVIDER: 'edge' };
        const { applied, errors } = writeSettings(updates);
        resetBudgetLedger();
        res.json({ success: true, enabled: !isMock, provider: updates.LLM_PROVIDER, testMode: !isMock, applied, errors });
      } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
    });
  }

  private setupWebSocket(): void {
    this.wss.on('connection', ws => {
      const context: ConnectionContext = {
        ws,
        connectionId: `connection-${this.nextConnectionId++}`,
        session: null,
        authTimer: null,
        isPresentationClient: false,
        pageVisible: true,
        awaitingPong: false,
      };
      this.clients.add(context);
      ws.on('pong', () => { context.awaitingPong = false; });
      context.authTimer = setTimeout(() => {
        if (!context.session) ws.close(4001, 'authentication required');
      }, this.authTimeoutMs);
      ws.on('message', raw => {
        const rawText = raw.toString();
        const bytes = Buffer.byteLength(rawText, 'utf8');
        if (bytes > (context.session ? MAX_COMMAND_BYTES : MAX_AUTHENTICATION_BYTES)) { this.sendError(context, 'invalid_message'); return; }
        let parsed: unknown;
        try { parsed = JSON.parse(rawText); } catch { this.sendError(context, 'invalid_message'); return; }
        const command = decodeClientCommand(parsed);
        if (!command || (bytes > MAX_COMMAND_BYTES && command.type !== 'authenticate')) { this.sendError(context, 'invalid_message'); return; }
        this.handleClientMessage(context, command);
      });
      ws.on('close', () => {
        if (context.authTimer) clearTimeout(context.authTimer);
        this.clients.delete(context);
        const session = context.session;
        this.reconcilePresentationClient();
        if (session) this.handleHostPresenceChange(session);
      });
      ws.on('error', () => { /* close 事件负责清理 */ });
    });
  }

  private checkConnections(): void {
    for (const context of this.clients) {
      if (context.ws.readyState !== WebSocket.OPEN) continue;
      if (context.awaitingPong) context.ws.terminate();
      else {
        context.awaitingPong = true;
        context.ws.ping();
      }
    }
  }

  private handleClientMessage(context: ConnectionContext, command: ClientCommand): void {
    if (command.type === 'ping') { this.send(context, transportEvent('pong', {})); return; }
    if (command.type === 'authenticate') { this.authenticate(context, command.token, command.checkpoint, command.deferCheckpoint); return; }
    if (!context.session) { this.sendError(context, 'authentication_required'); return; }
    const session = context.session;
    if (command.type === 'score_wolf_guess') {
      const result = this.spectatorResult;
      // 仅使用本房间已结束的全 AI 对局，公开时间线和其他观众均收不到猜测。
      const wolves = result?.gameId === command.gameId && !session.seatId
        ? result.players.filter(player => player.faction === 'wolf') : [];
      const hits = wolves.length === 4 ? wolves.filter(player => command.picks.includes(player.id)).length : null;
      this.send(context, transportEvent('wolf_guess_result', { gameId: command.gameId, hits }));
      return;
    }
    if (command.type === 'spectator_roles') {
      const state = this.gameController.getState();
      const current = state.isRunning && state.gameId === command.gameId && !this.gameController.getHumanPlayerId()
        ? state.players : undefined;
      const previous = !state.isRunning && this.spectatorResult?.gameId === command.gameId
        ? this.spectatorResult.players : undefined;
      const players = current ?? previous;
      if (!players || session.seatId) { this.sendError(context, 'forbidden'); return; }
      this.send(context, transportEvent('spectator_roles', {
        gameId: command.gameId, enabled: command.enabled,
        players: projectPlayersForViewer(players, { kind: 'observer', showRoles: command.enabled }),
      }));
      return;
    }
    if (command.type === 'page_visibility') {
      if (context.pageVisible !== command.visible) {
        context.pageVisible = command.visible;
        if (session.isHost) this.reconcilePresentationClient();
      }
      return;
    }
    if (command.type === 'create_room') {
      if (this.gateway) { this.sendError(context, 'forbidden'); return; }
      const result = this.sessions.createRoom(session);
      if (result === 'created' || result === 'already_creator') {
        this.cancelHostRelease(session);
        this.reconcilePresentationClient(false);
        this.sendSessionUpdated(session, {
          isHost: true,
          seatId: session.seatId,
          room: this.roomStateFor(session),
          capabilities: this.capabilities(session),
        });
        this.broadcastRoomState();
      } else {
        this.send(context, transportEvent('room_create_result', { success: false, reason: result }));
      }
      return;
    }
    if (command.type === 'close_room') {
      if (!session.isHost) { this.sendError(context, 'forbidden'); return; }
      if (this.gameController.getState().isRunning) { this.sendError(context, 'busy'); return; }
      const result = this.sessions.closeRoom(session);
      if (result === 'closed') {
        this.cancelHostRelease(session);
        this.reconcilePresentationClient(false);
        this.sendSessionUpdated(session, {
          isHost: false,
          seatId: null,
          room: this.roomStateFor(session),
          capabilities: this.capabilities(session),
        });
        this.broadcastRoomState();
        this.gateway?.onRoomClosed?.();
      } else {
        this.send(context, transportEvent('error', { reason: result }));
      }
      return;
    }
    if (command.type === 'human_input') {
      if (!session.seatId || session.gameId !== command.data.gameId) { this.send(context, transportEvent('human_input_result', { accepted: false, reason: 'not_owner' })); return; }
      const result = this.gameController.handleHumanInput(command.data.gameId, command.data.requestId, session.seatId, command.data.input);
      this.send(context, transportEvent('human_input_result', result as unknown as Record<string, unknown>));
      return;
    }
    if (command.type === 'speech_presented') {
      if (!session.isHost || context.connectionId !== this.presentationConnectionId) { this.sendError(context, 'forbidden'); return; }
      if (session.gameId !== command.data.gameId) { this.sendError(context, 'wrong_game'); return; }
      this.gameController.handleSpeechPresented(command.data.gameId, command.data.sequence);
      return;
    }
    if (!session.isHost) { this.sendError(context, 'forbidden'); return; }
    switch (command.type) {
      case 'start_game':
        if (this.guardWebSocketControl(context, session, 'start_restart', this.controlCooldownMs)) void this.startForSession(session, command.config, false);
        break;
      case 'restart_game':
        if (this.guardWebSocketControl(context, session, 'start_restart', this.controlCooldownMs)) void this.startForSession(session, command.config, true);
        break;
      case 'pause_game':
        if (this.guardWebSocketControl(context, session, 'pause', this.minorControlCooldownMs)) this.gameController.pauseGame();
        break;
      case 'resume_game':
        if (this.guardWebSocketControl(context, session, 'resume', this.minorControlCooldownMs)) this.gameController.resumeGame();
        break;
      case 'cancel_game':
        if (this.guardWebSocketControl(context, session, 'cancel', this.minorControlCooldownMs)) this.gameController.cancelGame();
        break;
    }
  }

  private authenticate(context: ConnectionContext, token: string, checkpoint?: string, deferCheckpoint = false): void {
    if (context.session) { this.sendError(context, 'invalid_message'); return; }
    const session = this.sessions.authenticate(token);
    if (!session) { this.sendError(context, 'invalid_token'); context.ws.close(4002, 'invalid token'); return; }
    context.session = session;
    const lobby = !!this.gateway && !this.gateway.roomId;
    const checkpointStatus = checkpoint ? this.tryRestoreCheckpoint(session, checkpoint, deferCheckpoint || lobby) : undefined;
    if (this.sessions.isRoomCreator(session)) this.cancelHostRelease(session);
    this.reconcilePresentationClient(false);
    if (context.authTimer) { clearTimeout(context.authTimer); context.authTimer = null; }
    const state = this.gameController.getState();
    const viewer = this.viewerFor(session);
    const privateSnapshot = session.seatId ? this.gameController.getSeatPrivateSnapshot(session.seatId) : null;
    const replay = lobby || state.isRunning || checkpointStatus === 'available' ? null : this.getPublicReplay();
    const publicTimeline = state.isRunning && state.gameId ? this.getActivePublicTimeline(state.gameId) : [];
    this.send(context, transportEvent('authenticated', {
      sessionId: session.sessionId,
      isHost: session.isHost,
      isPresentationClient: context.isPresentationClient,
      supportsPageVisibility: true,
      ...(this.gateway ? { roomGateway: true } : {}),
      spectatorRolesAvailable: state.isRunning && !this.gameController.getHumanPlayerId(),
      presentationToken: context.isPresentationClient ? this.presentationToken : null,
      seatId: session.seatId,
      room: this.roomStateFor(session),
      capabilities: this.capabilities(session),
      state: { ...state, humanCharacterName: null, players: projectPlayersForViewer(state.players, viewer) },
      privateSnapshot,
      pendingInput: privateSnapshot?.pendingInput ?? null,
      stateSequence: state.gameId ? this.eventBus.getLatestSequence(state.gameId) : 0,
      hasReplay: !!replay?.events.length,
      replayGameId: replay?.gameId ?? null,
      publicTimeline,
      pendingPresentationSequence: this.gameController.getPendingPresentationSequence(),
      ...(checkpointStatus ? { checkpointStatus } : {}),
    }));
    if (checkpointStatus === 'restored') {
      for (const client of this.clients) {
        if (client !== context && client.session) client.ws.close(1012, 'game restored');
      }
    }
    if (replay?.events.length) {
      this.send(context, transportEvent('replay_start', { gameId: replay.gameId, count: replay.events.length }));
      for (const event of replay.events) this.send(context, event);
      this.send(context, transportEvent('replay_end', { gameId: replay.gameId }));
    }
  }

  private publishCheckpoint(checkpoint: GameCheckpoint): void {
    const owner = this.sessions.getRoomCreator();
    if (!this.checkpointCodec || !owner || owner.gameId !== checkpoint.gameId) return;
    if (!this.hasOpenConnection(owner)) return;
    try {
      const value = this.checkpointCodec.seal({
        checkpoint,
        ...(this.gateway?.roomId ? { roomId: this.gateway.roomId } : {}),
        timeline: this.eventLog.loadEvents(checkpoint.gameId),
        sequence: this.eventBus.getLatestSequence(checkpoint.gameId),
      }, owner.tokenHash);
      this.sendToSession(owner, transportEvent('game_checkpoint', {
        gameId: checkpoint.gameId, value, savedAt: Date.now(), phase: checkpoint.nextPhase,
        ...(this.gateway?.roomId ? { roomId: this.gateway.roomId } : {}),
        round: checkpoint.state.round + (checkpoint.nextPhase === 'night' ? 1 : 0),
      }));
    } catch (error) {
      console.warn('[存档] 写入浏览器存档失败:', error instanceof Error ? error.message : String(error));
    }
  }

  private tryRestoreCheckpoint(session: SessionRecord, value: string, defer: boolean): CheckpointStatus | undefined {
    if (!this.checkpointCodec) return 'disabled';
    if (this.gameController.getState().isRunning || (this.sessions.hasRoom() && !session.isHost)) return undefined;
    const saved = this.checkpointCodec.open(value, session.tokenHash);
    if (!saved) return 'invalid';
    if (this.gateway?.roomId && saved.roomId && saved.roomId !== this.gateway.roomId) return 'invalid';
    const { checkpoint, timeline, sequence } = saved;
    if (this.eventLog.loadEvents(checkpoint.gameId).some(event => event.type === 'game_end' || event.type === 'game_cancelled')) return 'ended';
    if (defer) return 'available';
    try {
      let initialized = false;
      void this.gameController.restoreGame(checkpoint, gameId => {
        this.eventLog.restore(gameId, timeline);
        this.eventBus.restoreGameSequence(gameId, sequence);
        if (!session.isHost) this.sessions.createRoom(session);
        const seat = this.gameController.getHumanPlayerId();
        if (seat) this.sessions.bindSeat(session, gameId, seat);
        else this.sessions.bindGame(session, gameId);
        initialized = true;
      });
      return initialized ? 'restored' : 'unavailable';
    } catch (error) {
      console.warn('[存档] 恢复对局失败:', error instanceof Error ? error.message : String(error));
      return 'unavailable';
    }
  }

  private async startForSession(session: SessionRecord, config?: Record<string, unknown>, restart = false): Promise<void> {
    const initialize = (gameId: string, players: ReturnType<GameController['getPlayers']>) => {
      // start/restart 已被控制器接受且新引擎已初始化后，才清理旧局绑定。
      this.sessions.clearGame();
      const name = typeof config?.humanCharacterName === 'string' ? config.humanCharacterName : null;
      const seat = name ? players.find(player => player.name === name) : null;
      if (seat) this.sessions.bindSeat(session, gameId, seat.id);
      else this.sessions.bindGame(session, gameId);
      // 绑定发生在 game_start 投影之前；立即把服务端权威座位和新能力同步到同 token 的全部连接。
      this.sendSessionUpdated(session, {
        seatId: session.seatId,
        room: this.roomStateFor(session),
        capabilities: this.capabilities(session),
      });
    };
    try {
      const run = restart
        ? this.gameController.restartGame(config, initialize)
        : this.gameController.startGame(config, initialize);
      await run;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const reason: TransportReasonCode = message === 'GAME_BUSY' ? 'busy' : 'server_error';
      this.sendToSession(session, transportEvent('error', { reason, ...(reason === 'server_error' ? { message } : {}) }));
    }
  }

  private handleGameEvent(source: GameUIEvent): void {
    if (source.type === 'game_start') {
      this.spectatorResult = null;
      this.cancelHostPause();
      this.syncHostPause();
      source = { ...source, data: { ...source.data, model: this.gameController.getState().model } };
    }
    if (this.gateway && (source.type === 'game_start' || source.type === 'phase_change' || source.type === 'game_end'
      || source.type === 'game_cancelled' || source.type === 'game_paused' || source.type === 'llm_alert')) {
      console.info('[对局]', JSON.stringify({
        roomId: this.gateway.roomId, gameId: source.data.gameId, event: source.type, sequence: source.sequence,
        ...(source.type === 'phase_change' ? { round: source.data.round, phase: source.data.phase } : {}),
        ...(source.type === 'llm_alert' ? { kind: source.data.kind } : {}),
      }));
    }
    if (EVENT_POLICIES[source.type] === 'diagnostic') return;
    if (source.type === 'game_end' && source.data.gameId && !this.gameController.getHumanPlayerId()) {
      this.spectatorResult = { gameId: source.data.gameId, players: source.data.players };
    }
    if (source.type === 'night_action_done' && !this.gameController.getHumanPlayerId()) {
      const { gameId, roleName, targetName, reasoning } = source.data;
      const action = reasoning === '使用解药' ? 'save' : reasoning === '使用毒药' ? 'poison' : undefined;
      source = { ...source, type: 'night_story', data: { gameId, roleName, targetName, ...(action ? { action } : {}) } };
    }
    const publicReplay = projectEventForPublicReplay(source);
    if (publicReplay) this.eventLog.record(publicReplay);
    for (const context of this.clients) {
      if (!context.session) continue;
      const projected = projectEventForViewer(source, this.viewerFor(context.session));
      if (projected) this.send(context, projected);
    }
    if (source.type === 'game_end' || source.type === 'game_cancelled') {
      this.cancelHostPause();
      this.sessions.clearGame(source.data.gameId);
      setTimeout(() => this.maybeScheduleDisconnectedHostRelease(), 0);
    }
    if (source.type === 'game_resumed') this.syncHostPause();
  }

  private viewerFor(session: SessionRecord): ViewerContext {
    if (session.seatId && session.gameId === this.gameController.getState().gameId) {
      const player = this.gameController.getPlayers().find(candidate => candidate.id === session.seatId);
      return player?.faction ? { kind: 'player', seatId: session.seatId, faction: player.faction } : { kind: 'player', seatId: session.seatId };
    }
    return { kind: 'observer' };
  }

  private capabilities(session: SessionRecord): TransportCapabilities {
    const pending = session.seatId ? this.gameController.getPendingHumanInput() : null;
    const state = this.gameController.getState();
    return {
      createRoom: this.gateway ? !this.gateway.roomId : !this.sessions.hasRoom(),
      closeRoom: session.isHost,
      startGame: session.isHost, pauseGame: session.isHost, resumeGame: session.isHost,
      cancelGame: session.isHost, restartGame: session.isHost,
      humanInput: !!(pending && pending.playerId === session.seatId && pending.gameId === session.gameId),
    };
  }

  private requestIp(req: express.Request): string {
    return req.ip || req.socket.remoteAddress || 'unknown';
  }

  private ttsHttpStatus(reason: TTSErrorReason): number {
    switch (reason) {
      case 'authentication_required': return 401;
      case 'invalid_message': return 400;
      case 'tts_rate_limited': case 'tts_concurrency_limited': return 429;
      case 'tts_budget_exhausted': case 'tts_quota_exhausted': return 402;
      case 'tts_timeout': case 'tts_provider_unavailable': return 503;
    }
  }

  private getPublicReplay(): { gameId: string; events: GameUIEvent[] } | null {
    const replay = this.eventLog.loadLatestEvents();
    if (!replay) return null;
    const events: GameUIEvent[] = [];
    for (const source of replay.events) {
      try {
        const projected = projectEventForPublicReplay(source);
        if (!projected) continue;
        // 同时验证最终传输对象可序列化；单条坏日志不能阻断认证恢复。
        JSON.stringify(projected);
        events.push(projected);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[WebServer] 跳过无法投影的回放事件 ${source.type}: ${message}`);
      }
    }
    return { gameId: replay.gameId, events };
  }

  private sendError(context: ConnectionContext, reason: TransportReasonCode): void {
    this.send(context, transportEvent('error', { reason }));
  }
  private sendToSession(session: SessionRecord, event: ReturnType<typeof transportEvent>): void {
    for (const context of this.clients) if (context.session === session) this.send(context, event);
  }

  private sendSessionUpdated(session: SessionRecord, data: Record<string, unknown>): void {
    for (const context of this.clients) {
      if (context.session !== session) continue;
      this.send(context, transportEvent('session_updated', {
        ...data,
        isPresentationClient: context.isPresentationClient,
        presentationToken: context.isPresentationClient ? this.presentationToken : null,
      }));
    }
  }

  /** 活动局刷新时恢复完整的安全公共时间线，不包含座位私密事件或内心信息。 */
  private getActivePublicTimeline(gameId: string): GameUIEvent[] {
    const events: GameUIEvent[] = [];
    for (const source of this.eventLog.loadEvents(gameId)) {
      try {
        const projected = projectEventForPublicReplay(source);
        if (!projected) continue;
        JSON.stringify(projected);
        events.push(projected);
      } catch (error: unknown) {
        console.warn(`[WebServer] 跳过无法恢复的活动局事件 ${source.type}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return events;
  }

  /** 保持恰好一个在线主持人连接负责 TTS；断线时由同会话的其他标签页接管。 */
  private reconcilePresentationClient(notify = true): void {
    const previousId = this.presentationConnectionId;
    const previous = previousId
      ? [...this.clients].find(context => context.connectionId === previousId)
      : null;
    const selected = previous && this.isEligiblePresentationClient(previous)
      ? previous
      : [...this.clients].find(context => this.isEligiblePresentationClient(context)) ?? null;
    this.presentationConnectionId = selected?.connectionId ?? null;
    if (this.presentationConnectionId !== previousId) {
      this.presentationToken = this.presentationConnectionId ? randomBytes(32).toString('base64url') : null;
    }

    for (const context of this.clients) {
      const wasPresentationClient = context.isPresentationClient;
      context.isPresentationClient = context.connectionId === this.presentationConnectionId;
      if (notify && wasPresentationClient !== context.isPresentationClient && context.session?.isHost) {
        this.send(context, transportEvent('presentation_role', {
          isPresentationClient: context.isPresentationClient,
          presentationToken: context.isPresentationClient ? this.presentationToken : null,
          pendingPresentationSequence: this.gameController.getPendingPresentationSequence(),
        }));
      }
    }
    this.gameController.setPresentationClientAvailable(!!selected);
    this.syncHostPause();
  }

  private isEligiblePresentationClient(context: ConnectionContext): boolean {
    return !!context.session?.isHost && context.pageVisible && context.ws.readyState === WebSocket.OPEN;
  }

  private syncHostPause(): void {
    const { gameId, isRunning, paused } = this.gameController.getState();
    if (!this.unsubscribeEventBus || !isRunning || paused || !gameId || this.presentationConnectionId) {
      this.cancelHostPause();
      return;
    }
    if (this.hostPauseTimer) return;
    this.hostPauseTimer = setTimeout(() => {
      this.hostPauseTimer = null;
      const state = this.gameController.getState();
      if (state.isRunning && !state.paused && state.gameId === gameId && !this.presentationConnectionId) {
        this.gameController.pauseGame('host_away');
      }
    }, this.hostPauseGraceMs);
  }

  private cancelHostPause(): void {
    if (this.hostPauseTimer) clearTimeout(this.hostPauseTimer);
    this.hostPauseTimer = null;
  }

  private hasOpenConnection(session: SessionRecord): boolean {
    return [...this.clients].some(context => context.session === session && context.ws.readyState === WebSocket.OPEN);
  }

  private handleHostPresenceChange(session: SessionRecord): void {
    if (!this.sessions.isRoomCreator(session)) return;
    if (this.hasOpenConnection(session)) {
      this.cancelHostRelease(session);
      return;
    }
    if (this.gameController.getState().isRunning) {
      this.pendingHostReleaseSession = session;
      return;
    }
    this.scheduleHostRelease(session);
  }

  private maybeScheduleDisconnectedHostRelease(): void {
    const creator = this.sessions.getRoomCreator();
    if (creator && !this.hasOpenConnection(creator)) this.scheduleHostRelease(creator);
  }

  private scheduleHostRelease(session: SessionRecord): void {
    if (!this.unsubscribeEventBus || !this.sessions.isRoomCreator(session) || this.hasOpenConnection(session)) return;
    if (this.hostReleaseTimer && this.pendingHostReleaseSession === session) return;
    this.cancelHostRelease();
    this.pendingHostReleaseSession = session;
    this.hostReleaseTimer = setTimeout(() => {
      this.hostReleaseTimer = null;
      const pending = this.pendingHostReleaseSession;
      this.pendingHostReleaseSession = null;
      if (!pending || !this.sessions.isRoomCreator(pending) || this.hasOpenConnection(pending)) return;
      if (this.gameController.getState().isRunning) {
        this.pendingHostReleaseSession = pending;
        return;
      }
      if (this.sessions.closeRoom(pending) === 'closed') {
        this.controlTimestamps.delete(pending.sessionId);
        this.reconcilePresentationClient();
        this.broadcastRoomState();
        this.gateway?.onRoomClosed?.();
        console.log('[WebServer] 主持人离线宽限期结束，已自动释放空闲房间');
      }
    }, this.hostDisconnectGraceMs);
  }

  private cancelHostRelease(session?: SessionRecord): void {
    if (session && this.pendingHostReleaseSession && this.pendingHostReleaseSession !== session) return;
    if (this.hostReleaseTimer) clearTimeout(this.hostReleaseTimer);
    this.hostReleaseTimer = null;
    this.pendingHostReleaseSession = null;
  }

  private consumeControlPermit(session: SessionRecord, bucket: string, cooldownMs: number): number | null {
    if (cooldownMs <= 0) return null;
    const now = Date.now();
    const sessionEntries = this.controlTimestamps.get(session.sessionId) ?? new Map<string, number>();
    const previous = sessionEntries.get(bucket) ?? 0;
    const remaining = previous + cooldownMs - now;
    if (remaining > 0) return Math.max(1, Math.ceil(remaining / 1_000));
    sessionEntries.set(bucket, now);
    this.controlTimestamps.set(session.sessionId, sessionEntries);
    return null;
  }

  private guardWebSocketControl(
    context: ConnectionContext,
    session: SessionRecord,
    bucket: string,
    cooldownMs: number,
  ): boolean {
    const retryAfterSeconds = this.consumeControlPermit(session, bucket, cooldownMs);
    if (retryAfterSeconds === null) return true;
    this.send(context, transportEvent('error', { reason: 'rate_limited', retryAfterSeconds }));
    return false;
  }

  private handleHttpControl(
    req: express.Request,
    res: express.Response,
    bucket: string,
    action: () => void,
  ): void {
    const session = this.sessions.findBearer(req.header('authorization'))!;
    const retryAfterSeconds = this.consumeControlPermit(session, bucket, this.minorControlCooldownMs);
    if (retryAfterSeconds !== null) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({ success: false, reason: 'rate_limited', retryAfterSeconds });
      return;
    }
    action();
    res.json({ success: true });
  }

  private readNonNegativeInt(key: string, fallback: number): number {
    const value = Number(process.env[key]);
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  }
  private roomStateFor(session: SessionRecord): Record<string, unknown> {
    return {
      exists: this.sessions.hasRoom(),
      roomId: this.sessions.getRoomId(),
      isCreator: this.sessions.isRoomCreator(session),
    };
  }
  private broadcastRoomState(): void {
    for (const context of this.clients) {
      if (!context.session) continue;
      this.send(context, transportEvent('room_state', {
        ...this.roomStateFor(context.session),
        capabilities: this.capabilities(context.session),
      }));
    }
  }
  private send(context: ConnectionContext, event: object): void {
    if (context.ws.readyState === WebSocket.OPEN) context.ws.send(JSON.stringify(event));
  }

  /** 启动服务并返回实际端口；port=0 可用于集成测试。 */
  start(port = this.port, host?: string): Promise<number> {
    if (this.server.listening) return Promise.resolve((this.server.address() as AddressInfo).port);
    this.port = port;
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        const actualPort = (this.server.address() as AddressInfo).port;
        console.log(`[WebServer] 服务已启动: http://localhost:${actualPort}`);
        resolve(actualPort);
      });
    });
  }

  /** 关闭连接、监听器与 HTTP 服务；可重复调用。 */
  async stop(): Promise<void> {
    this.unsubscribeEventBus?.();
    this.unsubscribeEventBus = null;
    const stoppingGame = this.gateway?.roomId ? this.gameController.stopGame() : undefined;
    this.cancelHostRelease();
    this.cancelHostPause();
    clearInterval(this.heartbeatTimer);
    for (const context of this.clients) {
      if (context.authTimer) clearTimeout(context.authTimer);
      context.ws.terminate();
    }
    this.clients.clear();
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
    if (this.server.listening) await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    await this.eventLog.close();
    await stoppingGame;
  }

  async dispose(): Promise<void> { await this.stop(); }
}
