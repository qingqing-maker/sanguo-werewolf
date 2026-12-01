import { CURRENT_EVENT_SCHEMA_VERSION } from '../game/GameEvents';
import { isCheckpointToken } from './GameCheckpointCodec';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_INPUT_JSON = 16_384;

export type ClientCommand =
  | { type: 'authenticate'; token: string; checkpoint?: string; deferCheckpoint?: boolean }
  | { type: 'create_room' | 'close_room' }
  | { type: 'ping' }
  | { type: 'page_visibility'; visible: boolean }
  | { type: 'spectator_roles'; enabled: boolean; gameId: string }
  | { type: 'score_wolf_guess'; gameId: string; picks: string[] }
  | { type: 'start_game'; config?: Record<string, unknown> }
  | { type: 'pause_game' | 'resume_game' | 'cancel_game' }
  | { type: 'restart_game'; config?: Record<string, unknown> }
  | { type: 'speech_presented'; data: { gameId: string; sequence: number } }
  | { type: 'human_input'; data: { gameId: string; requestId: string; input: Record<string, unknown> } };

export type TransportReasonCode =
  | 'authentication_required' | 'invalid_message' | 'invalid_token' | 'forbidden'
  | 'not_running' | 'not_owner' | 'no_pending_input' | 'wrong_game'
  | 'wrong_request' | 'wrong_seat' | 'invalid_input' | 'stale_request' | 'busy'
  | 'room_taken' | 'room_not_found' | 'rate_limited' | 'server_error';

export interface TransportCapabilities {
  createRoom: boolean;
  closeRoom: boolean;
  startGame: boolean;
  pauseGame: boolean;
  resumeGame: boolean;
  cancelGame: boolean;
  restartGame: boolean;
  humanInput: boolean;
}

export interface TransportEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  type: string;
  data: T;
  schemaVersion: typeof CURRENT_EVENT_SCHEMA_VERSION;
  timestamp: number;
}

export function transportEvent<T extends Record<string, unknown>>(type: string, data: T): TransportEvent<T> {
  return { type, data, schemaVersion: CURRENT_EVENT_SCHEMA_VERSION, timestamp: Date.now() };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => keys.includes(key)) && keys.every(key => allowed.includes(key));
}

function validConfig(value: unknown): value is Record<string, unknown> {
  if (value === undefined) return true;
  if (!isPlainObject(value) || !exactKeys(value, ['playerCount', 'roles', 'maxRounds', 'enableInnerThoughts', 'humanCharacterName', 'aiDifficulty'])) return false;
  if (value.humanCharacterName !== undefined && (typeof value.humanCharacterName !== 'string' || value.humanCharacterName.length > 64)) return false;
  if (value.aiDifficulty !== undefined && !['novice', 'standard', 'expert'].includes(String(value.aiDifficulty))) return false;
  if (value.roles !== undefined && (!Array.isArray(value.roles) || value.roles.length > 32 || value.roles.some(role => typeof role !== 'string' || role.length > 32))) return false;
  for (const key of ['playerCount', 'maxRounds'] as const) {
    if (value[key] !== undefined && (!Number.isInteger(value[key]) || Number(value[key]) < 1 || Number(value[key]) > 100)) return false;
  }
  if (value.enableInnerThoughts !== undefined && typeof value.enableInnerThoughts !== 'boolean') return false;
  return true;
}

export function decodeGameConfig(value: unknown): Record<string, unknown> | null {
  return validConfig(value) ? (value === undefined ? {} : { ...value }) : null;
}

/** 严格解码客户端命令；未知字段、原型对象及过长输入默认拒绝。 */
export function decodeClientCommand(value: unknown): ClientCommand | null {
  if (!isPlainObject(value) || typeof value.type !== 'string') return null;
  switch (value.type) {
    case 'authenticate':
      if (!exactKeys(value, ['type', 'token', 'checkpoint', 'deferCheckpoint'], ['type', 'token'])
        || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
        || (value.checkpoint !== undefined && !isCheckpointToken(value.checkpoint))
        || (value.deferCheckpoint !== undefined && (typeof value.deferCheckpoint !== 'boolean' || !value.checkpoint))) return null;
      return {
        type: 'authenticate', token: value.token,
        ...(value.checkpoint === undefined ? {} : { checkpoint: value.checkpoint }),
        ...(value.deferCheckpoint === undefined ? {} : { deferCheckpoint: value.deferCheckpoint }),
      };
    case 'create_room': case 'close_room':
      return exactKeys(value, ['type'], ['type']) ? { type: value.type } : null;
    case 'ping':
      return exactKeys(value, ['type'], ['type']) ? { type: 'ping' } : null;
    case 'page_visibility':
      return exactKeys(value, ['type', 'visible'], ['type', 'visible']) && typeof value.visible === 'boolean'
        ? { type: 'page_visibility', visible: value.visible } : null;
    case 'spectator_roles':
      return exactKeys(value, ['type', 'enabled', 'gameId'], ['type', 'enabled', 'gameId'])
        && typeof value.enabled === 'boolean' && typeof value.gameId === 'string' && ID_PATTERN.test(value.gameId)
        ? { type: 'spectator_roles', enabled: value.enabled, gameId: value.gameId } : null;
    case 'score_wolf_guess': {
      const { gameId, picks } = value;
      if (!exactKeys(value, ['type', 'gameId', 'picks']) || typeof gameId !== 'string' || !ID_PATTERN.test(gameId)
        || !Array.isArray(picks) || picks.length < 1 || picks.length > 4
        || !picks.every(id => typeof id === 'string' && ID_PATTERN.test(id)) || new Set(picks).size !== picks.length) return null;
      return { type: 'score_wolf_guess', gameId, picks };
    }
    case 'pause_game': case 'resume_game': case 'cancel_game':
      return exactKeys(value, ['type'], ['type']) ? { type: value.type } : null;
    case 'start_game': case 'restart_game': {
      if (!exactKeys(value, ['type', 'config'], ['type'])) return null;
      const config = decodeGameConfig(value.config);
      return config === null ? null : { type: value.type, ...(value.config === undefined ? {} : { config }) };
    }
    case 'human_input': {
      if (!exactKeys(value, ['type', 'data'], ['type', 'data']) || !isPlainObject(value.data)) return null;
      const data = value.data;
      if (!exactKeys(data, ['gameId', 'requestId', 'input'], ['gameId', 'requestId', 'input'])) return null;
      if (typeof data.gameId !== 'string' || !ID_PATTERN.test(data.gameId) || typeof data.requestId !== 'string' || !ID_PATTERN.test(data.requestId)) return null;
      if (!isPlainObject(data.input)) return null;
      try { if (JSON.stringify(data.input).length > MAX_INPUT_JSON) return null; } catch { return null; }
      return { type: 'human_input', data: { gameId: data.gameId, requestId: data.requestId, input: { ...data.input } } };
    }
    case 'speech_presented': {
      if (!exactKeys(value, ['type', 'data'], ['type', 'data']) || !isPlainObject(value.data)) return null;
      const data = value.data;
      if (!exactKeys(data, ['gameId', 'sequence'], ['gameId', 'sequence'])) return null;
      if (typeof data.gameId !== 'string' || !ID_PATTERN.test(data.gameId)) return null;
      if (!Number.isSafeInteger(data.sequence) || Number(data.sequence) <= 0) return null;
      return { type: 'speech_presented', data: { gameId: data.gameId, sequence: Number(data.sequence) } };
    }
    default:
      return null;
  }
}
