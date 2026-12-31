/**
 * TOKYO ATOS-23 — Incident Engine, Weather & Protection Radio Manager (src/sim/incidents.ts)
 *
 * シナリオ内スクリプト障害（遅延無線ログ含む）、フリーモード手動障害8種、
 * 防護無線発報、閉塞見合わせ・信号故障・TSR 適用/復旧、
 * 降水エコーセル（2400x1800 ドリフト）、橋梁強風規制エリア、時間帯フェーズ管理を
 * 純粋 TypeScript で実装する。
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  AudioEvent,
  DirectionId,
  FreeModeConfig,
  IncidentSeverity,
  IncidentState,
  IncidentType,
  LightingOverride,
  LineId,
  ManualIncidentInput,
  RadioCategory,
  RainCell,
  ScenarioDef,
  ScriptedIncidentDef,
  TimeOfDayPhase,
  TrackNetwork,
  TrainRunState,
  TrainState,
  WeatherCondition,
  WeatherState,
  WindZone,
} from './types';
import { LINES } from './data/lines';
import { MANUAL_INCIDENT_TEMPLATES } from './data/scenarios';
import { STATIONS } from './data/stations';
import { getSectionBlocksBothDirections, getSectionBlocksDirectional } from './dispatch';

// ============================================================================
// 1. Constants & Bridge Wind Zone Definitions
// ============================================================================

const WORLD_WIDTH = 2400;
const WORLD_HEIGHT = 1800;

/** 保護無線がマップ・UI上で強調発報される初期秒数 */
const PROTECTION_RADIO_DURATION_SEC = 120;

interface BridgeWindTemplate {
  id: string;
  label: string;
  stationA: string;
  stationB: string;
  radius: number;
  affectedLineIds: LineId[];
  affectedStationPairs: Array<[string, string]>;
  windBonusMs: number;
}

const BRIDGE_WIND_TEMPLATES: readonly BridgeWindTemplate[] = [
  {
    id: 'wind-arakawa-bay',
    label: '荒川河口橋梁（京葉線）',
    stationA: 'shin-kiba',
    stationB: 'kasai-rinkai-koen',
    radius: 170,
    affectedLineIds: ['JE'],
    affectedStationPairs: [
      ['shiomi', 'shin-kiba'],
      ['shin-kiba', 'kasai-rinkai-koen'],
    ],
    windBonusMs: 2.0,
  },
  {
    id: 'wind-arakawa-sobu',
    label: '荒川・中川橋梁（総武線）',
    stationA: 'hirai',
    stationB: 'shin-koiwa',
    radius: 180,
    affectedLineIds: ['JB', 'JO'],
    affectedStationPairs: [
      ['hirai', 'shin-koiwa'],
      ['shin-koiwa', 'kinshicho'],
      ['shin-koiwa', 'koiwa'],
    ],
    windBonusMs: 1.5,
  },
  {
    id: 'wind-sumida-joban',
    label: '隅田川橋梁（常磐線）',
    stationA: 'kita-senju',
    stationB: 'minami-senju',
    radius: 140,
    affectedLineIds: ['JJ'],
    affectedStationPairs: [['kita-senju', 'minami-senju']],
    windBonusMs: 0.5,
  },
  {
    id: 'wind-sumida-sobu',
    label: '隅田川橋梁（総武各駅）',
    stationA: 'asakusabashi',
    stationB: 'ryogoku',
    radius: 120,
    affectedLineIds: ['JB'],
    affectedStationPairs: [['asakusabashi', 'ryogoku']],
    windBonusMs: 0.0,
  },
  {
    id: 'wind-arakawa-north',
    label: '荒川・新河岸川橋梁（北部）',
    stationA: 'akabane',
    stationB: 'higashi-jujo',
    radius: 155,
    affectedLineIds: ['JK', 'JT', 'JA'],
    affectedStationPairs: [
      ['akabane', 'higashi-jujo'],
      ['akabane', 'oku'],
      ['ukima-funado', 'kita-akabane'],
    ],
    windBonusMs: 0.5,
  },
];

/** 障害種別ごとの日本語タイトル */
export const INCIDENT_TYPE_LABEL: Record<IncidentType, string> = {
  MEDICAL_EMERGENCY: '急病人救護',
  VEHICLE_FAULT: '車両故障',
  SIGNAL_FAILURE: '信号故障',
  TRESPASS: '線路内人立ち入り',
  HUMAN_ACCIDENT: '人身事故',
  HIGH_WIND: '強風規制',
  HEAVY_RAIN: '降雨規制',
  OVERHEAD_WIRE: '架線支障',
};

/** 運転再開前に現場安全確認完了が必須となる障害種別か判定する */
export function requiresClearance(type: IncidentType): boolean {
  return (
    type === 'HUMAN_ACCIDENT' ||
    type === 'TRESPASS' ||
    type === 'OVERHEAD_WIRE' ||
    type === 'VEHICLE_FAULT' ||
    type === 'MEDICAL_EMERGENCY'
  );
}

interface PendingScriptedIncident {
  def: ScriptedIncidentDef;
  triggerAtSec: number;
  triggered: boolean;
}

interface PendingRadioMessage {
  incidentId?: string;
  deliverAtSec: number;
  category: RadioCategory;
  lineId: LineId | null;
  stationId: string | null;
  trainNumber: string | null;
  text: string;
}

export interface IncidentCallbacks {
  addLog: (
    category: RadioCategory,
    lineId: LineId | null,
    stationId: string | null,
    trainNumber: string | null,
    text: string,
  ) => void;
  emitAudio: (cue: AudioEvent) => void;
}

// ============================================================================
// 2. Time-of-Day & Weather Generation Helpers
// ============================================================================

/**
 * シミュレーション時刻と照明オーバーライドから時間帯フェーズを返す。
 * DAWN: 05:00-06:30 / DAY: 06:30-16:30 / DUSK: 16:30-18:30 / NIGHT: 18:30-05:00
 */
export function computeTimeOfDayPhase(
  simTimeSec: number,
  lightingOverride: LightingOverride,
): TimeOfDayPhase {
  if (lightingOverride === 'DAY') return 'DAY';
  if (lightingOverride === 'NIGHT') return 'NIGHT';

  const normalizedSec = ((simTimeSec % 86400) + 86400) % 86400;
  const hour = normalizedSec / 3600;
  if (hour >= 5.0 && hour < 6.5) return 'DAWN';
  if (hour >= 6.5 && hour < 16.5) return 'DAY';
  if (hour >= 16.5 && hour < 18.5) return 'DUSK';
  return 'NIGHT';
}

function getDefaultPrecipitationMmH(condition: WeatherCondition): number {
  switch (condition) {
    case 'CLEAR':
    case 'CLOUDY':
    case 'HIGH_WIND':
      return 0;
    case 'RAIN':
      return 12;
    case 'HEAVY_RAIN':
      return 32;
    case 'STORM':
      return 45;
  }
}

function buildRainCells(condition: WeatherCondition, precipitationMmH: number): RainCell[] {
  const count =
    condition === 'STORM'
      ? 8
      : condition === 'HEAVY_RAIN'
        ? 6
        : condition === 'RAIN'
          ? 3
          : precipitationMmH >= 20
            ? 5
            : precipitationMmH >= 5
              ? 3
              : 0;

  if (count === 0) return [];

  const cells: RainCell[] = [];
  for (let i = 0; i < count; i += 1) {
    const intensityBase = Math.max(8, precipitationMmH || getDefaultPrecipitationMmH(condition));
    cells.push({
      id: `rain-${i + 1}`,
      x: (320 + i * 310) % WORLD_WIDTH,
      y: 260 + ((i * 290) % 1280),
      radius: 210 + (i % 3) * 65,
      intensityMmH: Math.round(intensityBase * (0.75 + (i % 3) * 0.22)),
      vx: 14 + (i % 4) * 4,
      vy: -4 + (i % 3) * 3,
    });
  }
  return cells;
}

function buildBridgeWindZones(condition: WeatherCondition, windSpeedMs: number): WindZone[] {
  const shouldActivate =
    windSpeedMs >= 15 || condition === 'HIGH_WIND' || condition === 'STORM';
  if (!shouldActivate) return [];

  const zones: WindZone[] = [];
  for (const tpl of BRIDGE_WIND_TEMPLATES) {
    const a = STATIONS[tpl.stationA];
    const b = STATIONS[tpl.stationB];
    const x = a && b ? Math.round((a.x + b.x) / 2) : 1500;
    const y = a && b ? Math.round((a.y + b.y) / 2) : 900;
    zones.push({
      id: tpl.id,
      label: tpl.label,
      x,
      y,
      radius: tpl.radius,
      windSpeedMs: Math.round((windSpeedMs + tpl.windBonusMs) * 10) / 10,
      affectedLineIds: [...tpl.affectedLineIds],
      affectedStationPairs: tpl.affectedStationPairs.map(([s1, s2]) => [s1, s2]),
    });
  }
  return zones;
}

function getStationName(stationId: string | null): string {
  if (!stationId) return '対象区間';
  return STATIONS[stationId]?.nameJa ?? stationId;
}

function getLineShortName(lineId: LineId | null): string {
  if (!lineId) return '全線';
  return LINES[lineId]?.shortName ?? lineId;
}

function getMidpointForStations(
  stationId: string | null,
  toStationId: string | null,
): { x: number; y: number } {
  const a = stationId ? STATIONS[stationId] : undefined;
  const b = toStationId ? STATIONS[toStationId] : undefined;
  if (a && b) {
    return { x: Math.round((a.x + b.x) / 2), y: Math.round((a.y + b.y) / 2) };
  }
  if (a) return { x: a.x, y: a.y };
  return { x: 1500, y: 850 };
}

function resolveIncidentBlockIds(
  network: TrackNetwork,
  lineId: LineId | null,
  stationId: string | null,
  toStationId: string | null,
  includeAdjacentWhenSuspended: boolean,
  direction?: DirectionId,
): string[] {
  const collected = new Set<string>();

  if (lineId && stationId && toStationId) {
    const segBlocks = direction
      ? getSectionBlocksDirectional(network, lineId, stationId, toStationId, direction)
      : getSectionBlocksBothDirections(network, lineId, stationId, toStationId);
    for (const blk of segBlocks) {
      collected.add(blk.id);
    }
  } else if (stationId) {
    const layout = network.stationLayouts[stationId];
    if (layout) {
      for (const plat of layout.platforms) {
        if ((!lineId || plat.lineIds.includes(lineId)) && (!direction || plat.directions.includes(direction))) {
          collected.add(plat.blockId);
        }
      }
    }
    if (includeAdjacentWhenSuspended && lineId) {
      for (const blk of Object.values(network.blocks)) {
        if (blk.id.startsWith('PLAT:')) continue;
        if (!blk.lineIds.includes(lineId)) continue;
        if (direction && blk.direction !== direction) continue;
        if (blk.fromStationId === stationId || blk.toStationId === stationId) {
          collected.add(blk.id);
        }
      }
    }
  }

  return Array.from(collected);
}

// ============================================================================
// 3. IncidentManager Class
// ============================================================================

/**
 * 輸送障害・気象・防護無線・時間帯フェーズを統合管理するクラス。
 */
export class IncidentManager {
  private incidents: IncidentState[] = [];
  private pendingScripted: PendingScriptedIncident[] = [];
  private pendingRadios: PendingRadioMessage[] = [];
  private weather: WeatherState;
  private resolvedCount = 0;
  private nextId = 1;

  /** 障害解除時に元の走行状態へ戻すためのマップ */
  private savedTrainStates = new Map<string, TrainRunState>();

  /** 障害によって適用された閉塞状態の追跡（重複障害による早期解除を防止） */
  private baselineBlockTsr = new Map<string, number | null>();
  private baselineBlockSuspended = new Map<string, boolean>();
  private blockSuspendedByIncident = new Set<string>();
  private blockFailedByIncident = new Set<string>();

  /** 強風・大雨障害が一時的に引き上げた気象値のベースライン（全件解消時に復元） */
  private baselineWeather: {
    condition: WeatherCondition;
    precipitationMmH: number;
    windSpeedMs: number;
  } | null = null;

  /** 天候規制によって自動付与した TSR の追跡 */
  private weatherTsrBlocks = new Set<string>();

  constructor() {
    this.weather = {
      condition: 'CLEAR',
      precipitationMmH: 0,
      windSpeedMs: 3,
      rainCells: [],
      windZones: [],
      timeOfDayPhase: 'DAY',
      lightingOverride: 'AUTO',
    };
  }

  // --------------------------------------------------------------------------
  // Initialization & Weather Control
  // --------------------------------------------------------------------------

  initForScenario(scenario: ScenarioDef): void {
    this.resetInternal();
    this.weather = {
      condition: scenario.initialWeather,
      precipitationMmH: scenario.initialPrecipitationMmH,
      windSpeedMs: scenario.initialWindMs,
      rainCells: buildRainCells(scenario.initialWeather, scenario.initialPrecipitationMmH),
      windZones: buildBridgeWindZones(scenario.initialWeather, scenario.initialWindMs),
      timeOfDayPhase: computeTimeOfDayPhase(scenario.startTimeSec, 'AUTO'),
      lightingOverride: 'AUTO',
    };

    for (const def of scenario.scriptedIncidents) {
      this.pendingScripted.push({
        def,
        triggerAtSec: scenario.startTimeSec + def.triggerOffsetSec,
        triggered: false,
      });
    }
  }

  initForFreeMode(config: FreeModeConfig, startTimeSec: number): void {
    this.resetInternal();
    const precip = getDefaultPrecipitationMmH(config.weather);
    this.weather = {
      condition: config.weather,
      precipitationMmH: precip,
      windSpeedMs: config.windSpeedMs,
      rainCells: buildRainCells(config.weather, precip),
      windZones: buildBridgeWindZones(config.weather, config.windSpeedMs),
      timeOfDayPhase: computeTimeOfDayPhase(startTimeSec, config.lightingOverride),
      lightingOverride: config.lightingOverride,
    };
  }

  private resetInternal(): void {
    this.incidents = [];
    this.pendingScripted = [];
    this.pendingRadios = [];
    this.resolvedCount = 0;
    this.nextId = 1;
    this.savedTrainStates.clear();
    this.baselineBlockTsr.clear();
    this.baselineBlockSuspended.clear();
    this.blockSuspendedByIncident.clear();
    this.blockFailedByIncident.clear();
    this.weatherTsrBlocks.clear();
    this.baselineWeather = null;
  }

  setLightingOverride(override: LightingOverride, simTimeSec: number): void {
    this.weather.lightingOverride = override;
    this.weather.timeOfDayPhase = computeTimeOfDayPhase(simTimeSec, override);
  }

  setWeatherCondition(
    condition: WeatherCondition,
    windSpeedMs: number | undefined,
    network: TrackNetwork,
    simTimeSec: number,
    callbacks: IncidentCallbacks,
  ): void {
    this.baselineWeather = null;
    const resolvedWind =
      windSpeedMs !== undefined && Number.isFinite(windSpeedMs)
        ? Math.max(0, Math.min(45, windSpeedMs))
        : condition === 'STORM'
          ? 24
          : condition === 'HIGH_WIND'
            ? 20
            : condition === 'HEAVY_RAIN'
              ? 12
              : condition === 'RAIN'
                ? 8
                : 4;
    const precip = getDefaultPrecipitationMmH(condition);

    this.weather = {
      ...this.weather,
      condition,
      precipitationMmH: precip,
      windSpeedMs: resolvedWind,
      rainCells: buildRainCells(condition, precip),
      windZones: buildBridgeWindZones(condition, resolvedWind),
      timeOfDayPhase: computeTimeOfDayPhase(simTimeSec, this.weather.lightingOverride),
    };

    // 前回の天候自動 TSR を解除してから必要なら再適用
    for (const bid of this.weatherTsrBlocks) {
      const blk = network.blocks[bid];
      if (!blk) continue;
      const ownedByIncident = this.incidents.some(
        (inc) => inc.active && !inc.resolved && inc.blockIds.includes(bid) && inc.tsrSpeedKmh !== null,
      );
      if (!ownedByIncident) {
        blk.tsrSpeedKmh = null;
      }
    }
    this.weatherTsrBlocks.clear();

    if (resolvedWind >= 20 || condition === 'HIGH_WIND' || condition === 'STORM') {
      const limit = resolvedWind >= 25 ? 25 : 45;
      for (const blk of Object.values(network.blocks)) {
        if (!blk.isWindProne) continue;
        if (blk.tsrSpeedKmh === null || limit < blk.tsrSpeedKmh) {
          blk.tsrSpeedKmh = limit;
          this.weatherTsrBlocks.add(blk.id);
        }
      }
      callbacks.emitAudio('ALARM_WIND');
      callbacks.addLog(
        'WEATHER',
        null,
        null,
        null,
        `【気象警報】強風規制発動（風速 ${resolvedWind.toFixed(1)}m/s）。橋梁・湾岸高架区間に ${limit}km/h 速度規制を適用しました。`,
      );
    } else if (condition === 'HEAVY_RAIN') {
      callbacks.emitAudio('RADIO_BEEP');
      callbacks.addLog(
        'WEATHER',
        null,
        null,
        null,
        `【気象情報】大雨（時間雨量 ${precip}mm/h）。降水エコー圏内での視界不良・空転に注意してください。`,
      );
    } else {
      callbacks.addLog(
        'WEATHER',
        null,
        null,
        null,
        `【気象情報】天候を「${condition}」（風速 ${resolvedWind.toFixed(1)}m/s）に更新しました。`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // Getters
  // --------------------------------------------------------------------------

  getWeather(): WeatherState {
    return this.weather;
  }

  getIncidents(): IncidentState[] {
    return this.incidents;
  }

  getActiveIncidents(): IncidentState[] {
    return this.incidents.filter((inc) => inc.active && !inc.resolved);
  }

  getResolvedCount(): number {
    return this.resolvedCount;
  }

  // --------------------------------------------------------------------------
  // Manual Incident Triggering (All 8 IncidentTypes)
  // --------------------------------------------------------------------------

  triggerManualIncident(
    input: ManualIncidentInput,
    network: TrackNetwork,
    trainsById: Record<string, TrainState>,
    simTimeSec: number,
    callbacks: IncidentCallbacks,
  ): IncidentState {
    const template = MANUAL_INCIDENT_TEMPLATES.find((t) => t.type === input.type);
    const durationSec = Math.max(
      60,
      input.durationSec ?? template?.defaultDurationSec ?? 600,
    );
    const stName = getStationName(input.stationId);
    const toName = input.toStationId ? getStationName(input.toStationId) : null;
    const sectionLabel = toName ? `${stName}〜${toName}` : `${stName}駅`;
    const lineName = getLineShortName(input.lineId);

    let severity: IncidentSeverity = 'MEDIUM';
    let suspendsTrack = false;
    let tsrSpeedKmh: number | null =
      input.tsrSpeedKmh !== undefined ? input.tsrSpeedKmh : (template?.defaultTsrKmh ?? null);

    switch (input.type) {
      case 'MEDICAL_EMERGENCY':
        severity = 'MEDIUM';
        suspendsTrack = false;
        if (input.tsrSpeedKmh === undefined) tsrSpeedKmh = 25;
        break;
      case 'TRESPASS':
        severity = 'MEDIUM';
        suspendsTrack = false;
        tsrSpeedKmh = tsrSpeedKmh ?? 25;
        break;
      case 'SIGNAL_FAILURE':
        severity = 'HIGH';
        suspendsTrack = false;
        tsrSpeedKmh = tsrSpeedKmh ?? 25;
        break;
      case 'VEHICLE_FAULT':
        severity = 'HIGH';
        suspendsTrack = true;
        tsrSpeedKmh = null;
        break;
      case 'HUMAN_ACCIDENT':
        severity = 'CRITICAL';
        suspendsTrack = true;
        tsrSpeedKmh = null;
        break;
      case 'OVERHEAD_WIRE':
        severity = 'CRITICAL';
        suspendsTrack = true;
        tsrSpeedKmh = null;
        break;
      case 'HIGH_WIND':
        severity = this.weather.windSpeedMs >= 25 ? 'CRITICAL' : 'HIGH';
        suspendsTrack = this.weather.windSpeedMs >= 25;
        tsrSpeedKmh = suspendsTrack ? null : (tsrSpeedKmh ?? 45);
        break;
      case 'HEAVY_RAIN':
        severity = 'HIGH';
        suspendsTrack = false;
        tsrSpeedKmh = tsrSpeedKmh ?? 55;
        break;
    }

    if (input.severityOverride) {
      severity = input.severityOverride;
    }
    if (input.suspendsTrackOverride !== undefined) {
      suspendsTrack = input.suspendsTrackOverride;
      if (suspendsTrack) {
        tsrSpeedKmh = null;
      }
    }

    const incident = this.spawnIncident(
      {
        type: input.type,
        severity,
        title: input.titleOverride ?? `${lineName} ${sectionLabel} ${INCIDENT_TYPE_LABEL[input.type]}`,
        description:
          input.descriptionOverride ??
          template?.description ??
          `${sectionLabel}で${INCIDENT_TYPE_LABEL[input.type]}が発生。`,
        lineId: input.lineId,
        stationId: input.stationId,
        toStationId: input.toStationId ?? null,
        durationSec,
        tsrSpeedKmh,
        suspendsTrack,
        ...(input.activatesProtectionRadioOverride !== undefined
          ? { activatesProtectionRadio: input.activatesProtectionRadioOverride }
          : {}),
      },
      network,
      trainsById,
      simTimeSec,
      callbacks,
    );

    const emergencyHeader =
      incident.protectionRadioActive ? '【防護無線発報】' : `【${INCIDENT_TYPE_LABEL[input.type]}】`;
    callbacks.addLog(
      input.type === 'HIGH_WIND' || input.type === 'HEAVY_RAIN'
        ? 'WEATHER'
        : incident.protectionRadioActive
          ? 'EMERGENCY'
          : 'ATOS',
      input.lineId,
      input.stationId,
      incident.trainId ? (trainsById[incident.trainId]?.trainNumber ?? null) : null,
      `${emergencyHeader}${incident.title} が発生。${
        incident.suspendsTrack
          ? '当該区間を直ちに運転見合わせ・抑止します。'
          : incident.tsrSpeedKmh !== null
            ? `${incident.tsrSpeedKmh}km/h 徐行・警戒運転を実施します。`
            : '安全確認・停車時間延長を実施します。'
      }`,
    );

    return incident;
  }

  // --------------------------------------------------------------------------
  // Internal Incident Creation & Physical Network Effects
  // --------------------------------------------------------------------------

  private spawnIncident(
    spec: {
      type: IncidentType;
      severity: IncidentSeverity;
      title: string;
      description: string;
      lineId: LineId | null;
      stationId: string | null;
      toStationId: string | null;
      direction?: DirectionId;
      durationSec: number;
      tsrSpeedKmh: number | null;
      suspendsTrack: boolean;
      activatesProtectionRadio?: boolean;
    },
    network: TrackNetwork,
    trainsById: Record<string, TrainState>,
    simTimeSec: number,
    callbacks: IncidentCallbacks,
  ): IncidentState {
    const id = `inc-${this.nextId}`;
    this.nextId += 1;

    const blockIds = resolveIncidentBlockIds(
      network,
      spec.lineId,
      spec.stationId,
      spec.toStationId,
      spec.suspendsTrack,
      spec.direction,
    );

    const activatesProtectionRadio =
      spec.activatesProtectionRadio !== undefined
        ? spec.activatesProtectionRadio
        : spec.type === 'TRESPASS' ||
          spec.type === 'HUMAN_ACCIDENT' ||
          spec.type === 'OVERHEAD_WIRE' ||
          spec.type === 'VEHICLE_FAULT';

    const matchedTrain = this.findAffectedTrain(
      spec.type,
      spec.lineId,
      spec.stationId,
      blockIds,
      trainsById,
      spec.direction,
    );

    const needsClearance =
      spec.activatesProtectionRadio === false && !spec.suspendsTrack
        ? false
        : requiresClearance(spec.type);

    const incident: IncidentState = {
      id,
      type: spec.type,
      severity: spec.severity,
      title: spec.title,
      description: spec.description,
      lineId: spec.lineId,
      stationId: spec.stationId,
      toStationId: spec.toStationId,
      trainId: matchedTrain?.id ?? null,
      blockIds,
      tsrSpeedKmh: spec.tsrSpeedKmh,
      suspendsTrack: spec.suspendsTrack,
      startedAtSec: simTimeSec,
      durationSec: spec.durationSec,
      remainingSec: spec.durationSec,
      resolved: false,
      active: true,
      protectionRadioActive: activatesProtectionRadio,
      requiresSafetyClearance: needsClearance,
      safetyCleared: !needsClearance,
    };

    // --- 閉塞・信号・TSR の物理反映 ---
    for (const bid of blockIds) {
      const blk = network.blocks[bid];
      if (!blk) continue;

      if (!this.baselineBlockTsr.has(bid)) {
        this.baselineBlockTsr.set(bid, blk.tsrSpeedKmh);
      }
      if (spec.suspendsTrack && !this.baselineBlockSuspended.has(bid)) {
        this.baselineBlockSuspended.set(bid, blk.suspended);
      }

      if (spec.suspendsTrack) {
        blk.suspended = true;
        blk.aspect = 'R';
        blk.atcLimitKmh = 0;
        this.blockSuspendedByIncident.add(bid);
      }
      if (spec.type === 'SIGNAL_FAILURE') {
        blk.signalFailed = true;
        this.blockFailedByIncident.add(bid);
      }
      if (spec.tsrSpeedKmh !== null && Number.isFinite(spec.tsrSpeedKmh)) {
        blk.tsrSpeedKmh =
          blk.tsrSpeedKmh === null
            ? spec.tsrSpeedKmh
            : Math.min(blk.tsrSpeedKmh, spec.tsrSpeedKmh);
      }
    }

    // --- 車両への直接影響 ---
    if (matchedTrain) {
      if (spec.type === 'VEHICLE_FAULT' || spec.type === 'OVERHEAD_WIRE' || spec.type === 'HUMAN_ACCIDENT') {
        if (!this.savedTrainStates.has(matchedTrain.id)) {
          this.savedTrainStates.set(matchedTrain.id, matchedTrain.state);
        }
        matchedTrain.state = 'FAULTED';
        matchedTrain.faultRemainingSec = Math.max(matchedTrain.faultRemainingSec, spec.durationSec);
        matchedTrain.betweenStationStoppedSec = 0;
        matchedTrain.speedKmh = 0;
        matchedTrain.targetSpeedKmh = 0;
        matchedTrain.atcLimitKmh = 0;
        matchedTrain.aspect = 'R';
      } else if (spec.type === 'MEDICAL_EMERGENCY') {
        matchedTrain.dwellRemainingSec = Math.max(matchedTrain.dwellRemainingSec, spec.durationSec);
      }
    }

    // --- 気象ビジュアル要素の生成（解消時復元用ベースライン保存） ---
    const mid = getMidpointForStations(spec.stationId, spec.toStationId);
    if (spec.type === 'HIGH_WIND') {
      if (!this.baselineWeather) {
        this.baselineWeather = {
          condition: this.weather.condition,
          precipitationMmH: this.weather.precipitationMmH,
          windSpeedMs: this.weather.windSpeedMs,
        };
      }
      const zoneWind = spec.suspendsTrack ? 30.2 : Math.max(21.5, this.weather.windSpeedMs);
      this.weather.windZones.push({
        id: `wind-${id}`,
        label: `${getStationName(spec.stationId)}${spec.toStationId ? `〜${getStationName(spec.toStationId)}` : ''} 強風規制`,
        x: mid.x,
        y: mid.y,
        radius: 150,
        windSpeedMs: zoneWind,
        affectedLineIds: spec.lineId ? [spec.lineId] : [],
        affectedStationPairs:
          spec.stationId && spec.toStationId ? [[spec.stationId, spec.toStationId]] : [],
      });
      this.weather.windSpeedMs = Math.max(this.weather.windSpeedMs, zoneWind);
    } else if (spec.type === 'HEAVY_RAIN') {
      if (!this.baselineWeather) {
        this.baselineWeather = {
          condition: this.weather.condition,
          precipitationMmH: this.weather.precipitationMmH,
          windSpeedMs: this.weather.windSpeedMs,
        };
      }
      this.weather.rainCells.push({
        id: `rain-${id}`,
        x: mid.x,
        y: mid.y,
        radius: 260,
        intensityMmH: Math.max(36, this.weather.precipitationMmH),
        vx: 14,
        vy: -3,
      });
      this.weather.precipitationMmH = Math.max(this.weather.precipitationMmH, 32);
    }

    // --- サウンドキュー発行 ---
    if (activatesProtectionRadio) {
      callbacks.emitAudio('PROTECTION_RADIO');
      callbacks.emitAudio('ALARM_EMERGENCY');
    } else if (spec.type === 'HIGH_WIND') {
      callbacks.emitAudio('ALARM_WIND');
    } else if (spec.type === 'SIGNAL_FAILURE') {
      callbacks.emitAudio('ALARM_EMERGENCY');
    } else if (spec.type === 'HEAVY_RAIN') {
      callbacks.emitAudio('ALARM_WIND');
    } else {
      callbacks.emitAudio('RADIO_BEEP');
    }

    this.incidents.push(incident);
    return incident;
  }

  private findAffectedTrain(
    type: IncidentType,
    lineId: LineId | null,
    stationId: string | null,
    blockIds: string[],
    trainsById: Record<string, TrainState>,
    direction?: DirectionId,
  ): TrainState | null {
    if (type !== 'VEHICLE_FAULT' && type !== 'MEDICAL_EMERGENCY') {
      return null;
    }

    const ownedIds = new Set(
      this.incidents
        .filter((inc) => inc.active && !inc.resolved && inc.trainId !== null)
        .map((inc) => inc.trainId as string),
    );
    const blockSet = new Set(blockIds);
    const active = Object.values(trainsById).filter(
      (t) =>
        t.state !== 'FINISHED' &&
        t.state !== 'CANCELLED' &&
        t.state !== 'FAULTED' &&
        !ownedIds.has(t.id) &&
        (!lineId || t.lineId === lineId) &&
        (!direction || t.direction === direction),
    );

    if (type === 'MEDICAL_EMERGENCY') {
      const notPassing = (t: TrainState): boolean => {
        const stop = t.stops[t.routeStationIndex];
        return !(stop && stop.stationId === stationId && stop.pass);
      };
      return (
        active.find(
          (t) =>
            t.currentStationId === stationId &&
            (t.state === 'STOPPED_STATION' || t.state === 'HELD' || t.state === 'TURNBACK') &&
            notPassing(t),
        ) ??
        active.find((t) => t.nextStationId === stationId) ??
        null
      );
    }

    // VEHICLE_FAULT: 区間内走行中 or 該当駅停車中を優先
    return (
      active.find((t) => blockSet.has(t.currentBlockId)) ??
      active.find((t) => t.currentStationId === stationId) ??
      null
    );
  }

  // --------------------------------------------------------------------------
  // Resolution Helpers
  // --------------------------------------------------------------------------

  private finalizeIncident(
    inc: IncidentState,
    network: TrackNetwork,
    trainsById: Record<string, TrainState>,
    callbacks: IncidentCallbacks,
    manualReason?: string,
  ): void {
    if (inc.resolved) return;
    inc.resolved = true;
    inc.active = false;
    inc.remainingSec = 0;
    inc.safetyCleared = true;
    inc.protectionRadioActive = false;
    this.resolvedCount += 1;

    // 該当障害に紐付いた未配信無線メッセージを破棄
    this.pendingRadios = this.pendingRadios.filter((rm) => rm.incidentId !== inc.id);

    // 影響列車の FAULTED / 停車延長を復旧（他障害に所有されていない場合のみ）
    if (inc.trainId) {
      const train = trainsById[inc.trainId];
      if (train && train.state !== 'FINISHED' && train.state !== 'CANCELLED') {
        const stillFaultedByOther = this.incidents.some(
          (other) =>
            other.id !== inc.id &&
            other.active &&
            !other.resolved &&
            other.trainId === train.id &&
            (other.type === 'VEHICLE_FAULT' ||
              other.type === 'OVERHEAD_WIRE' ||
              other.type === 'HUMAN_ACCIDENT'),
        );
        if (train.state === 'FAULTED' && !stillFaultedByOther) {
          const prevState = this.savedTrainStates.get(train.id);
          train.faultRemainingSec = 0;
          train.betweenStationStoppedSec = 0;
          train.state = train.heldByDispatcher
            ? 'HELD'
            : prevState === 'TURNBACK'
              ? 'TURNBACK'
              : prevState === 'STOPPED_STATION' ||
                  (train.currentBlockId.startsWith('PLAT:') && train.currentStationId !== null)
                ? 'STOPPED_STATION'
                : 'RUNNING';
          train.cautionMode25 = true;
          this.savedTrainStates.delete(inc.trainId);
        } else if (
          inc.type === 'MEDICAL_EMERGENCY' &&
          (train.state === 'STOPPED_STATION' || train.state === 'HELD')
        ) {
          train.dwellRemainingSec = Math.min(train.dwellRemainingSec, 10);
        }
      } else {
        this.savedTrainStates.delete(inc.trainId);
      }
    }

    // 他の未解決障害が同じ閉塞を占有していない場合のみ解除（ベースライン尊重）
    const incBlockSet = new Set(inc.blockIds);
    for (const bid of inc.blockIds) {
      const blk = network.blocks[bid];
      if (!blk) continue;

      const stillSuspended = this.incidents.some(
        (other) =>
          other.id !== inc.id &&
          other.active &&
          !other.resolved &&
          other.suspendsTrack &&
          other.blockIds.includes(bid),
      );
      if (this.blockSuspendedByIncident.has(bid) && !stillSuspended) {
        blk.suspended = this.baselineBlockSuspended.get(bid) ?? false;
        this.blockSuspendedByIncident.delete(bid);
        this.baselineBlockSuspended.delete(bid);
      }

      const stillFailed = this.incidents.some(
        (other) =>
          other.id !== inc.id &&
          other.active &&
          !other.resolved &&
          other.type === 'SIGNAL_FAILURE' &&
          other.blockIds.includes(bid),
      );
      if (this.blockFailedByIncident.has(bid) && !stillFailed) {
        blk.signalFailed = false;
        this.blockFailedByIncident.delete(bid);
      }

      // TSR 再計算（他障害・天候規制・元値のうち最も厳しい値へ戻す）
      const activeTsrs = this.incidents
        .filter(
          (other) =>
            other.id !== inc.id &&
            other.active &&
            !other.resolved &&
            other.tsrSpeedKmh !== null &&
            other.blockIds.includes(bid),
        )
        .map((other) => other.tsrSpeedKmh as number);

      if (activeTsrs.length > 0) {
        blk.tsrSpeedKmh = Math.min(...activeTsrs);
      } else if (this.weatherTsrBlocks.has(bid)) {
        blk.tsrSpeedKmh = this.weather.windSpeedMs >= 25 ? 25 : 45;
      } else {
        const baseline = this.baselineBlockTsr.get(bid) ?? null;
        // この障害の TSR 値のまま残っている場合のみ復元し、指令員が手動変更した値は保持
        if (inc.tsrSpeedKmh !== null && blk.tsrSpeedKmh === inc.tsrSpeedKmh) {
          blk.tsrSpeedKmh = baseline;
        }
        this.baselineBlockTsr.delete(bid);
      }
    }

    // 強風・大雨障害の解消時に気象ビジュアルとベースライン風速を復元（SC-03 M4 誤爆防止）
    if (inc.type === 'HIGH_WIND') {
      this.weather.windZones = this.weather.windZones.filter((z) => z.id !== `wind-${inc.id}`);
      const hasOtherHighWind = this.incidents.some(
        (other) => other.id !== inc.id && other.active && !other.resolved && other.type === 'HIGH_WIND',
      );
      if (!hasOtherHighWind && this.baselineWeather) {
        this.weather.windSpeedMs = this.baselineWeather.windSpeedMs;
        if (this.weather.windZones.length === 0) {
          this.weather.windZones = buildBridgeWindZones(
            this.baselineWeather.condition,
            this.baselineWeather.windSpeedMs,
          );
        }
      }
    } else if (inc.type === 'HEAVY_RAIN') {
      this.weather.rainCells = this.weather.rainCells.filter((c) => c.id !== `rain-${inc.id}`);
      const hasOtherRain = this.incidents.some(
        (other) => other.id !== inc.id && other.active && !other.resolved && other.type === 'HEAVY_RAIN',
      );
      if (!hasOtherRain && this.baselineWeather) {
        this.weather.precipitationMmH = this.baselineWeather.precipitationMmH;
      }
    }
    const anyWeatherInc = this.incidents.some(
      (other) =>
        other.id !== inc.id &&
        other.active &&
        !other.resolved &&
        (other.type === 'HIGH_WIND' || other.type === 'HEAVY_RAIN'),
    );
    if (!anyWeatherInc && this.baselineWeather) {
      this.weather.windSpeedMs = this.baselineWeather.windSpeedMs;
      this.weather.precipitationMmH = this.baselineWeather.precipitationMmH;
      this.weather.condition = this.baselineWeather.condition;
      this.baselineWeather = null;
    }

    // 抑止・見合わせ区間で待機していた先頭列車の缶詰タイマーをリセットし 25km/h 確認運転を付与
    if (inc.suspendsTrack || inc.requiresSafetyClearance) {
      const leadByDir = new Map<DirectionId, TrainState>();
      for (const train of Object.values(trainsById)) {
        if (train.state === 'FINISHED' || train.state === 'CANCELLED' || train.state === 'FAULTED') continue;
        const onInc =
          incBlockSet.has(train.currentBlockId) ||
          train.occupiedBlockIds.some((bid) => incBlockSet.has(bid));
        const curBlk = network.blocks[train.currentBlockId];
        const approaching = Boolean(curBlk && curBlk.nextBlockIds.some((nid) => incBlockSet.has(nid)));
        if (!onInc && !approaching) continue;
        train.betweenStationStoppedSec = 0;
        const prevLead = leadByDir.get(train.direction);
        if (!prevLead || (onInc && !incBlockSet.has(prevLead.currentBlockId))) {
          leadByDir.set(train.direction, train);
        }
      }
      for (const lead of leadByDir.values()) {
        if (inc.requiresSafetyClearance) {
          lead.cautionMode25 = true;
        }
      }
    }

    if (!manualReason && inc.requiresSafetyClearance) {
      callbacks.addLog(
        inc.type === 'VEHICLE_FAULT' ? 'CONDUCTOR' : 'STATION',
        inc.lineId,
        inc.stationId,
        null,
        `【安全確認完了】${inc.title} の現場支障なしを確認しました。25km/h安全確認運転で再開可能です。`,
      );
    }

    const reasonText = manualReason ? `（${manualReason}）` : '';
    callbacks.addLog(
      'ATOS',
      inc.lineId,
      inc.stationId,
      inc.trainId ? (trainsById[inc.trainId]?.trainNumber ?? null) : null,
      `【復旧通知】${inc.title} の処置・安全確認が完了しました${reasonText}。`,
    );
  }

  /**
   * 指令員の「区間運転再開」操作に合わせて、対象区間の見合わせ障害を部分解除する。
   * 安全確認必須障害・信号故障・強風規制の早期解除は拒否する。
   */
  resolveSectionIncidents(
    lineId: LineId,
    fromStationId: string,
    toStationId: string,
    network: TrackNetwork,
    trainsById: Record<string, TrainState>,
    callbacks: IncidentCallbacks,
    direction?: DirectionId,
  ): void {
    const blocks = direction
      ? getSectionBlocksDirectional(network, lineId, fromStationId, toStationId, direction)
      : getSectionBlocksBothDirections(network, lineId, fromStationId, toStationId);
    const blockSet = new Set(blocks.map((b) => b.id));
    if (blockSet.size === 0) return;

    for (const inc of this.incidents) {
      if (!inc.active || inc.resolved) continue;
      if (!inc.suspendsTrack) continue;
      if (
        (inc.requiresSafetyClearance && !inc.safetyCleared) ||
        inc.type === 'SIGNAL_FAILURE' ||
        inc.type === 'HIGH_WIND'
      ) {
        continue;
      }
      const overlaps = inc.blockIds.some((bid) => blockSet.has(bid));
      if (!overlaps) continue;
      inc.blockIds = inc.blockIds.filter((bid) => !blockSet.has(bid));
      if (inc.blockIds.length === 0) {
        this.finalizeIncident(inc, network, trainsById, callbacks, '指令区間再開指示により解除');
      }
    }
  }

  // --------------------------------------------------------------------------
  // Fixed-Step Update
  // --------------------------------------------------------------------------

  step(
    dtSec: number,
    simTimeSec: number,
    network: TrackNetwork,
    trainsById: Record<string, TrainState>,
    callbacks: IncidentCallbacks,
  ): void {
    // 1. 時間帯フェーズ更新
    this.weather.timeOfDayPhase = computeTimeOfDayPhase(simTimeSec, this.weather.lightingOverride);

    // 2. 降水エコーセルの移動（2400x1800 ラップアラウンド）
    for (const cell of this.weather.rainCells) {
      cell.x += cell.vx * dtSec;
      cell.y += cell.vy * dtSec;
      if (cell.x > WORLD_WIDTH + cell.radius) cell.x = -cell.radius;
      if (cell.x < -cell.radius) cell.x = WORLD_WIDTH + cell.radius;
      if (cell.y > WORLD_HEIGHT + cell.radius) cell.y = -cell.radius;
      if (cell.y < -cell.radius) cell.y = WORLD_HEIGHT + cell.radius;
    }

    // 3. シナリオ内スクリプト障害の発火
    for (const item of this.pendingScripted) {
      if (item.triggered || simTimeSec < item.triggerAtSec) continue;
      item.triggered = true;

      const inc = this.spawnIncident(
        {
          type: item.def.type,
          severity: item.def.severity,
          title: item.def.title,
          description: item.def.description,
          lineId: item.def.lineId,
          stationId: item.def.stationId,
          toStationId: item.def.toStationId ?? null,
          direction: item.def.direction,
          durationSec: item.def.durationSec,
          tsrSpeedKmh: item.def.tsrSpeedKmh ?? null,
          suspendsTrack: Boolean(item.def.suspendsTrack),
        },
        network,
        trainsById,
        simTimeSec,
        callbacks,
      );

      const trainNum = inc.trainId ? (trainsById[inc.trainId]?.trainNumber ?? null) : null;
      for (const rm of item.def.radioMessages) {
        this.pendingRadios.push({
          incidentId: inc.id,
          deliverAtSec: simTimeSec + rm.delayOffsetSec,
          category: rm.category,
          lineId: item.def.lineId,
          stationId: item.def.stationId,
          trainNumber: trainNum,
          text: rm.text,
        });
      }
    }

    // 4. 遅延無線メッセージの配信
    if (this.pendingRadios.length > 0) {
      const remaining: PendingRadioMessage[] = [];
      for (const rm of this.pendingRadios) {
        if (simTimeSec >= rm.deliverAtSec) {
          callbacks.addLog(rm.category, rm.lineId, rm.stationId, rm.trainNumber, rm.text);
          if (rm.category === 'EMERGENCY') {
            callbacks.emitAudio('ALARM_EMERGENCY');
          } else if (rm.category === 'WEATHER') {
            callbacks.emitAudio('RADIO_BEEP');
          }
        } else {
          remaining.push(rm);
        }
      }
      this.pendingRadios = remaining;
    }

    // 5. 発生中障害のカウントダウン・自動復旧・故障/急病人タイマー維持
    for (const inc of this.incidents) {
      if (!inc.active || inc.resolved) continue;
      inc.remainingSec = Math.max(0, inc.remainingSec - dtSec);

      const elapsed = simTimeSec - inc.startedAtSec;
      if (
        inc.protectionRadioActive &&
        (inc.safetyCleared || elapsed >= PROTECTION_RADIO_DURATION_SEC)
      ) {
        inc.protectionRadioActive = false;
      }

      if (inc.trainId) {
        const train = trainsById[inc.trainId];
        if (train && train.state === 'FAULTED') {
          train.faultRemainingSec = Math.max(0, inc.remainingSec);
        } else if (
          train &&
          inc.type === 'MEDICAL_EMERGENCY' &&
          (train.state === 'STOPPED_STATION' || train.state === 'HELD')
        ) {
          train.dwellRemainingSec = Math.max(train.dwellRemainingSec, inc.remainingSec);
        }
      }

      if (inc.remainingSec <= 0) {
        this.finalizeIncident(inc, network, trainsById, callbacks);
      }
    }
  }
}
