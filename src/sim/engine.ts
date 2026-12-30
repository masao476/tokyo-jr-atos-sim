/**
 * TOKYO ATOS-23 — Unified Simulation Engine (src/sim/engine.ts)
 *
 * 東京23区 JR在来線 11路線・77駅+蛇窪信号場・8車両基地を統合実行する
 * 純粋 TypeScript 決定論的シミュレーションエンジン。
 *
 * - 固定 0.25s サブステップ物理積分（最大 20x 倍速対応）
 * - 初期在線配置（二重在線ゼロ構造保証）
 * - 折り返し自動列番生成・臨時特発出区・直通運転系統分離連携
 * - KPI 集計 & S/A/B/C/D シナリオ評価グレード算出
 * - 60fps Canvas 向け軽量 LiveRenderFrame & React UI 向け SimulationSnapshot
 * - 駅発車標（LED 案内表示）生成
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  AudioEvent,
  DepotId,
  DepotSnapshotEntry,
  DepartureStatus,
  DirectionId,
  DispatchCommand,
  DispatchResult,
  FatalSafetyViolation,
  FreeModeConfig,
  IncidentState,
  KpiSnapshot,
  LightingOverride,
  LineId,
  LineSummary,
  LiveRenderFrame,
  ManualIncidentInput,
  RadioCategory,
  RadioLogEntry,
  ScenarioDef,
  ScenarioGrade,
  ScenarioResult,
  ScheduledTrain,
  ScorePopupEvent,
  SectionKeyEntry,
  SimulationSnapshot,
  SpeechQueueItem,
  StationDepartureEntry,
  StationLayout,
  ThroughServiceKey,
  TimePeriod,
  TimetableStop,
  TrackNetwork,
  TrainState,
  TrainType,
  WeatherCondition,
} from './types';
import { LINE_ORDER, LINES } from './data/lines';
import { ROLLING_STOCK } from './data/rollingStock';
import { getScenarioById, SCENARIOS } from './data/scenarios';
import { STATIONS } from './data/stations';
import { buildTrackNetwork, getSegmentBlocks } from './data/tracks';
import { generateTimetable } from './data/timetables';
import { CrowdManager, CROWD_THRESHOLDS } from './crowding';
import {
  DEFAULT_THROUGH_SERVICES,
  executeDispatchCommand,
  getSectionBlocksDirectional,
} from './dispatch';
import { IncidentManager } from './incidents';
import { releaseAllRoutesForTrain, selectBestPlatformForTrain } from './interlocking';
import { MissionManager, type MissionResolveResult } from './missions';
import {
  occupyBlockExclusive,
  recomputeTrainCoordinates,
  stepTrainPhysics,
  type PhysicsEvent,
} from './physics';
import { canEnterBlock, evaluateAllBlockSignals } from './signaling';

export { DEFAULT_THROUGH_SERVICES } from './dispatch';

// ============================================================================
// 1. Constants & Formatting Helpers
// ============================================================================

const FIXED_SUBSTEP_SEC = 0.25;
const MAX_REAL_DELTA_SEC = 0.25;
const MAX_SUBSTEPS_PER_TICK = 40;
const MAX_RADIO_LOGS = 250;
const MAX_AUDIO_QUEUE = 32;
const MAX_SPEECH_QUEUE = 6;
const MAX_SCORE_POPUPS = 24;
const DEFAULT_POPUP_DURATION_REAL_SEC = 3.2;
const ON_TIME_THRESHOLD_SEC = 120;
const DELAYED_KPI_THRESHOLD_SEC = 60;
const DEPOT_COOLDOWN_SEC = 60;
const FREE_MODE_HORIZON_SEC = 14400; // 4 hours of rolling timetable

const PERIOD_START_SEC: Record<TimePeriod, number> = {
  MORNING_RUSH: 28800, // 08:00
  DAYTIME: 43200, // 12:00
  EVENING_RUSH: 63000, // 17:30
  LATE_NIGHT: 84600, // 23:30
};

const TRAIN_NUMBER_SUFFIX: Record<LineId, Record<string, string>> = {
  JY: { CW: 'G', CCW: 'G' },
  JK: { DOWN: 'A', UP: 'B' },
  JC: { DOWN: 'T', UP: 'H' },
  JB: { DOWN: 'B', UP: 'C' },
  JO: { DOWN: 'F', UP: 'F' },
  JT: { DOWN: 'E', UP: 'E' },
  JJ: { DOWN: 'H', UP: 'H' },
  JL: { DOWN: 'K', UP: 'K' },
  JA: { DOWN: 'K', UP: 'K' },
  JS: { DOWN: 'Y', UP: 'Y' },
  JE: { DOWN: 'Y', UP: 'Y' },
};

/** 秒数を `HH:MM:SS`（24時間折り返し）に整形 */
export function formatClockHHMMSS(sec: number): string {
  const norm = Math.floor(((sec % 86400) + 86400) % 86400);
  const hh = Math.floor(norm / 3600);
  const mm = Math.floor((norm % 3600) / 60);
  const ss = norm % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** 秒数を `HH:MM`（24時間折り返し）に整形 */
export function formatClockHHMM(sec: number): string {
  const norm = Math.floor(((sec % 86400) + 86400) % 86400);
  const hh = Math.floor(norm / 3600);
  const mm = Math.floor((norm % 3600) / 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function getReverseDirection(lineId: LineId, dir: DirectionId): DirectionId {
  const line = LINES[lineId];
  if (line?.isLoop) {
    return dir === 'CW' ? 'CCW' : 'CW';
  }
  return dir === 'DOWN' ? 'UP' : 'DOWN';
}

function buildRouteStationsFromStation(
  lineId: LineId,
  startStationId: string,
  direction: DirectionId,
): string[] {
  const line = LINES[lineId];
  if (!line) return [];
  const base = line.stations;
  const n = base.length;
  const idx = base.indexOf(startStationId);
  if (idx === -1 || n < 2) return [];

  if (line.isLoop) {
    const out: string[] = [];
    const step = direction === 'CW' ? 1 : -1;
    for (let k = 0; k < n; k += 1) {
      out.push(base[((idx + k * step) % n + n) % n]);
    }
    out.push(base[idx]);
    return out;
  }

  if (direction === 'DOWN') {
    return base.slice(idx);
  }
  return base.slice(0, idx + 1).reverse();
}

function resolveDefaultDestination(
  lineId: LineId,
  direction: DirectionId,
  trainType: TrainType,
  rollingStockId: string,
): string {
  if (lineId === 'JY') {
    return direction === 'CW' ? '渋谷・新宿方面' : '東京・上野方面';
  }
  if (lineId === 'JE' && rollingStockId === 'e231-musashino') {
    return direction === 'DOWN' ? '府中本町' : '東京';
  }
  switch (lineId) {
    case 'JK':
      return direction === 'DOWN' ? '大船' : '大宮';
    case 'JC':
      return direction === 'DOWN' ? (trainType === 'SPECIAL_RAPID' ? '高尾' : '立川') : '東京';
    case 'JB':
      return direction === 'DOWN' ? '千葉' : '三鷹';
    case 'JO':
      return direction === 'DOWN' ? '逗子' : '千葉';
    case 'JT':
      return direction === 'DOWN' ? '熱海' : '宇都宮';
    case 'JJ':
      return direction === 'DOWN' ? '品川' : '取手';
    case 'JL':
      return direction === 'DOWN' ? '取手' : '代々木上原';
    case 'JA':
      return direction === 'DOWN' ? '大崎' : '大宮';
    case 'JS':
      return direction === 'DOWN' ? '小田原' : '宇都宮';
    case 'JE':
      return direction === 'DOWN' ? (trainType === 'RAPID' ? '蘇我' : '海浜幕張') : '東京';
  }
}

function buildSimpleStops(
  lineId: LineId,
  routeStations: string[],
  trainType: TrainType,
  rollingStockId: string,
  period: TimePeriod,
): TimetableStop[] {
  const line = LINES[lineId];
  const stock = ROLLING_STOCK[rollingStockId];
  const segLookup = new Map<string, { distanceM: number; maxSpeedKmh: number }>();
  if (line) {
    for (const seg of line.segments) {
      segLookup.set(`${seg.fromStationId}__${seg.toStationId}`, seg);
      segLookup.set(`${seg.toStationId}__${seg.fromStationId}`, seg);
    }
  }

  const rapidPass = new Set<string>(
    trainType === 'LOCAL' || trainType === 'OUT_OF_SERVICE'
      ? []
      : (line?.rapidPassStations?.[trainType] ??
          ((trainType === 'SPECIAL_RAPID' || trainType === 'COMMUTER_RAPID')
            ? (line?.rapidPassStations?.['RAPID'] ?? [])
            : [])),
  );
  const periodBonus =
    period === 'MORNING_RUSH' ? 4 : period === 'EVENING_RUSH' ? 3 : period === 'LATE_NIGHT' ? -4 : 0;

  const accelMs2 = Math.max(0.45, (stock?.accelKmhPerSec ?? 2.8) / 3.6);
  const decelMs2 = Math.max(0.55, (stock?.serviceDecelKmhPerSec ?? 3.8) / 3.6);
  const minDwell = stock?.minDwellSec ?? 18;
  const stdDwell = stock?.standardDwellSec ?? 26;

  const stops: TimetableStop[] = [];
  let cursorSec = 0;

  for (let i = 0; i < routeStations.length; i += 1) {
    const stationId = routeStations[i];
    const isTerminal = i === 0 || i === routeStations.length - 1;
    const isJunction = stationId === 'hebikubo-jn';
    const isPass = isJunction || (!isTerminal && rapidPass.has(stationId));

    if (i > 0) {
      const prev = routeStations[i - 1];
      const seg = segLookup.get(`${prev}__${stationId}`);
      const distM = seg?.distanceM ?? 1400;
      const segMax = Math.min(seg?.maxSpeedKmh ?? 95, line?.maxSpeedKmh ?? 95, stock?.maxSpeedKmh ?? 100);
      const vCruise = Math.max(38, segMax * 0.9) / 3.6;
      const dAcc = (vCruise * vCruise) / (2 * accelMs2);
      const dDec = (vCruise * vCruise) / (2 * decelMs2);
      const runSec =
        dAcc + dDec <= distM
          ? vCruise / accelMs2 + vCruise / decelMs2 + (distM - dAcc - dDec) / vCruise
          : Math.sqrt(distM / (1 / (2 * accelMs2) + 1 / (2 * decelMs2))) * (1 / accelMs2 + 1 / decelMs2);
      cursorSec += Math.max(20, Math.round(runSec + 7));
    }

    const arrivalOffsetSec = cursorSec;
    const dwellSec = isPass
      ? 0
      : i === 0
        ? 0
        : isTerminal
          ? 20
          : Math.max(minDwell, stdDwell + periodBonus + (STATIONS[stationId]?.isMajorHub ? 8 : 0));
    const departureOffsetSec = arrivalOffsetSec + dwellSec;

    stops.push({
      stationId,
      arrivalOffsetSec,
      departureOffsetSec,
      dwellSec: isPass ? 0 : Math.max(i === 0 ? minDwell : dwellSec, 0),
      ...(isPass ? { pass: true } : {}),
    });

    cursorSec = departureOffsetSec;
  }

  return stops;
}

function getLineShortName(lineId: LineId): string {
  return LINES[lineId]?.shortName ?? lineId;
}

// ============================================================================
// 2. AtosSimulationEngine Class
// ============================================================================

/**
 * TOKYO ATOS-23 統合運行シミュレーションエンジン。
 */
export class AtosSimulationEngine {
  private network: TrackNetwork;
  private trainsById: Record<string, TrainState> = {};
  private trainsListCache: TrainState[] = [];
  private scheduledQueue: ScheduledTrain[] = [];
  private cancelledEntries: Array<{ train: ScheduledTrain; cancelledAtSec: number }> = [];
  private stationHeld: Record<string, boolean> = {};
  private scopedStationHolds: Record<string, boolean> = {};
  private throughServices: Record<ThroughServiceKey, boolean> = { ...DEFAULT_THROUGH_SERVICES };
  private incidentManager: IncidentManager;
  private crowdManager = new CrowdManager();
  private missionManager = new MissionManager();
  private radioLogs: RadioLogEntry[] = [];
  private audioQueue: AudioEvent[] = [];
  private speechQueue: SpeechQueueItem[] = [];
  private scorePopups: ScorePopupEvent[] = [];
  private popupRemainingRealSec = new Map<string, number>();
  private prevActiveIncidentIds = new Set<string>();

  private mode: 'SCENARIO' | 'FREE' = 'SCENARIO';
  private period: TimePeriod = 'MORNING_RUSH';
  private scenario: ScenarioDef | null = null;
  private scenarioCompleted = false;
  private scenarioResult: ScenarioResult | null = null;

  private simTimeSec = 28800;
  private paused = false;
  private speedMultiplier = 1;
  private autoSlowdownEnabled = true;
  private autoSlowdownEvent: string | null = null;

  private completedTrains = 0;
  private completedOnTimeTrains = 0;
  private completedDelaySumSec = 0;
  private cancelledTrains = 0;
  private safetyViolations = 0;

  private scorePoints = 0;
  private combo = 0;
  private maxCombo = 0;
  private trustScore = 85;
  private gameOver = false;
  private fatalViolation: FatalSafetyViolation | null = null;
  private doorReopenCount = 0;
  private lastDoorReopenByStation = new Map<string, number>();
  private lastStrandedAlertByTrain = new Map<string, number>();
  private lastStrandedTrustPenaltyByLine = new Map<LineId, number>();
  private urgentPulseAccumRealSec = 0;

  private logSeq = 1;
  private extraSeq = 1;
  private turnbackSeq = 1;
  private speechSeq = 1;
  private popupSeq = 1;
  private freeModeEndSec = 0;

  constructor() {
    this.network = buildTrackNetwork();
    this.incidentManager = new IncidentManager();
    const initialScenario = SCENARIOS[0];
    if (initialScenario) {
      this.loadScenario(initialScenario.id);
    } else {
      this.loadFreeMode({
        period: 'MORNING_RUSH',
        weather: 'CLEAR',
        windSpeedMs: 4,
        lightingOverride: 'AUTO',
      });
    }
  }

  // --------------------------------------------------------------------------
  // Logging, Audio, Speech & Popup Queue Helpers
  // --------------------------------------------------------------------------

  private appendLog(
    category: RadioCategory,
    lineId: LineId | null,
    stationId: string | null,
    trainNumber: string | null,
    text: string,
    speak: boolean,
  ): void {
    const entry: RadioLogEntry = {
      id: `log-${this.logSeq}`,
      simTimeSec: this.simTimeSec,
      timestampStr: formatClockHHMMSS(this.simTimeSec),
      category,
      lineId,
      stationId,
      trainNumber,
      text,
    };
    this.logSeq += 1;
    this.radioLogs.push(entry);
    if (this.radioLogs.length > MAX_RADIO_LOGS) {
      this.radioLogs.splice(0, this.radioLogs.length - MAX_RADIO_LOGS);
    }

    if (speak && category !== 'DISPATCH') {
      const priority: SpeechQueueItem['priority'] =
        category === 'EMERGENCY'
          ? 'EMERGENCY'
          : category === 'WEATHER' ||
              (category === 'CONDUCTOR' && (text.includes('駅間停車') || text.includes('緊急')))
            ? 'HIGH'
            : 'NORMAL';
      const speakerRole: SpeechQueueItem['speakerRole'] =
        category === 'EMERGENCY'
          ? 'EMERGENCY'
          : category === 'STATION'
            ? 'STATION'
            : category === 'DRIVER'
              ? 'DRIVER'
              : category === 'CONDUCTOR'
                ? 'CONDUCTOR'
                : 'ATOS';
      this.pushSpeech({
        category,
        priority,
        speakerRole,
        text,
      });
    }
  }

  private addLog = (
    category: RadioCategory,
    lineId: LineId | null,
    stationId: string | null,
    trainNumber: string | null,
    text: string,
  ): void => {
    this.appendLog(category, lineId, stationId, trainNumber, text, true);
  };

  private emitAudio = (cue: AudioEvent): void => {
    this.audioQueue.push(cue);
    if (this.audioQueue.length > MAX_AUDIO_QUEUE) {
      this.audioQueue.splice(0, this.audioQueue.length - MAX_AUDIO_QUEUE);
    }
  };

  private pushSpeech(
    item: Omit<SpeechQueueItem, 'id' | 'simTimeSec'> & { id?: string; simTimeSec?: number },
  ): void {
    const entry: SpeechQueueItem = {
      id: item.id ?? `speech-eng-${this.speechSeq++}`,
      category: item.category,
      priority: item.priority,
      speakerRole: item.speakerRole,
      text: item.text,
      simTimeSec: item.simTimeSec ?? this.simTimeSec,
    };
    this.speechQueue.push(entry);
    if (this.speechQueue.length > MAX_SPEECH_QUEUE) {
      this.speechQueue.splice(0, this.speechQueue.length - MAX_SPEECH_QUEUE);
    }
  }

  private pushPopup(
    popup: Omit<ScorePopupEvent, 'id' | 'createdAtSimSec'> & { id?: string; createdAtSimSec?: number },
  ): void {
    const entry: ScorePopupEvent = {
      id: popup.id ?? `popup-eng-${this.popupSeq++}`,
      x: popup.x,
      y: popup.y,
      text: popup.text,
      tone: popup.tone,
      createdAtSimSec: popup.createdAtSimSec ?? this.simTimeSec,
      durationRealSec: Math.max(0.5, popup.durationRealSec || DEFAULT_POPUP_DURATION_REAL_SEC),
    };
    this.scorePopups.push(entry);
    this.popupRemainingRealSec.set(entry.id, entry.durationRealSec);
    while (this.scorePopups.length > MAX_SCORE_POPUPS) {
      const dropped = this.scorePopups.shift();
      if (dropped) {
        this.popupRemainingRealSec.delete(dropped.id);
      }
    }
  }

  private applyMissionOutcome(
    res: MissionResolveResult,
    lineId: LineId | null,
    stationId: string | null,
  ): void {
    for (const relief of res.crowdReliefs) {
      this.crowdManager.applyCrowdRelief(relief.stationId, relief.pct);
    }
    this.scorePoints += res.scoreDelta;
    this.trustScore = Math.max(0, Math.min(100, this.trustScore + res.trustDelta));
    this.combo = res.comboAfter;
    this.maxCombo = Math.max(this.maxCombo, this.combo);

    for (const p of res.popups) {
      this.pushPopup(p);
    }
    this.emitAudio(res.audioCue);
    if (res.speechItem) {
      this.pushSpeech(res.speechItem);
    }
    this.appendLog('DISPATCH', lineId, stationId, null, res.message, false);
  }

  private rebuildTrainsCache(): void {
    this.trainsListCache = Object.values(this.trainsById).filter(
      (t) => t.state !== 'FINISHED' && t.state !== 'CANCELLED',
    );
  }

  private resetCommonState(startTimeSec: number, period: TimePeriod, isScenario: boolean): void {
    this.network = buildTrackNetwork();
    this.trainsById = {};
    this.trainsListCache = [];
    this.scheduledQueue = [];
    this.cancelledEntries = [];
    this.stationHeld = {};
    this.scopedStationHolds = {};
    this.throughServices = { ...DEFAULT_THROUGH_SERVICES };
    this.radioLogs = [];
    this.audioQueue = [];
    this.speechQueue = [];
    this.scorePopups = [];
    this.popupRemainingRealSec.clear();
    this.prevActiveIncidentIds.clear();
    this.autoSlowdownEvent = null;
    this.simTimeSec = startTimeSec;
    this.period = period;
    this.paused = false;
    this.scenarioCompleted = false;
    this.scenarioResult = null;
    this.completedTrains = 0;
    this.completedOnTimeTrains = 0;
    this.completedDelaySumSec = 0;
    this.cancelledTrains = 0;
    this.safetyViolations = 0;
    this.scorePoints = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.trustScore = isScenario ? 85 : 100;
    this.gameOver = false;
    this.fatalViolation = null;
    this.doorReopenCount = 0;
    this.lastDoorReopenByStation.clear();
    this.lastStrandedAlertByTrain.clear();
    this.lastStrandedTrustPenaltyByLine.clear();
    this.urgentPulseAccumRealSec = 0;
    this.logSeq = 1;
    this.extraSeq = 1;
    this.turnbackSeq = 1;
    this.speechSeq = 1;
    this.popupSeq = 1;
  }

  // --------------------------------------------------------------------------
  // Scenario & Free Mode Loaders
  // --------------------------------------------------------------------------

  loadScenario(scenarioId: string): void {
    const sc = getScenarioById(scenarioId) ?? SCENARIOS[0];
    if (!sc) return;

    this.mode = 'SCENARIO';
    this.scenario = sc;
    this.resetCommonState(sc.startTimeSec, sc.period, true);
    this.speedMultiplier = Math.max(0.5, Math.min(20, sc.recommendedSpeed ?? 1));
    this.incidentManager.initForScenario(sc);
    this.crowdManager.init(sc.period, sc.startTimeSec);
    this.missionManager.init(sc, sc.startTimeSec);

    const timetable = generateTimetable(sc.period, sc.startTimeSec, sc.durationSec + 900);
    this.scheduledQueue = timetable;
    this.freeModeEndSec = sc.startTimeSec + sc.durationSec + 900;

    this.spawnInitialTrains();
    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      this.incidentManager.getActiveIncidents(),
    );

    this.addLog(
      'ATOS',
      sc.focusLineIds[0] ?? null,
      sc.focusStationId,
      null,
      `【業務開始】${sc.title} を開始しました。現在 ${this.trainsListCache.length} 編成が管内で稼働中です。`,
    );
  }

  loadFreeMode(config: FreeModeConfig): void {
    const startSec = PERIOD_START_SEC[config.period] ?? 28800;
    this.mode = 'FREE';
    this.scenario = null;
    this.resetCommonState(startSec, config.period, false);
    this.incidentManager.initForFreeMode(config, startSec);
    this.crowdManager.init(config.period, startSec);
    this.missionManager.init(null, startSec);

    if (config.windSpeedMs >= 20 || config.weather === 'HIGH_WIND' || config.weather === 'STORM') {
      this.incidentManager.setWeatherCondition(
        config.weather,
        config.windSpeedMs,
        this.network,
        this.simTimeSec,
        { addLog: this.addLog, emitAudio: this.emitAudio },
      );
    }

    const timetable = generateTimetable(config.period, startSec, FREE_MODE_HORIZON_SEC);
    this.scheduledQueue = timetable;
    this.freeModeEndSec = startSec + FREE_MODE_HORIZON_SEC;

    this.spawnInitialTrains();
    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      this.incidentManager.getActiveIncidents(),
    );

    this.addLog(
      'ATOS',
      null,
      'tokyo',
      null,
      `【フリーモード起動】全11路線 ${this.trainsListCache.length} 編成で運行管理を開始しました。`,
    );
  }

  // --------------------------------------------------------------------------
  // Runtime Controls
  // --------------------------------------------------------------------------

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  setSpeedMultiplier(mult: number): void {
    if (!Number.isFinite(mult)) return;
    this.speedMultiplier = Math.max(0.5, Math.min(20, mult));
  }

  setAutoSlowdownEnabled(enabled: boolean): void {
    this.autoSlowdownEnabled = enabled;
  }

  isAutoSlowdownEnabled(): boolean {
    return this.autoSlowdownEnabled;
  }

  drainAutoSlowdownEvent(): string | null {
    const ev = this.autoSlowdownEvent;
    this.autoSlowdownEvent = null;
    return ev;
  }

  setLightingOverride(override: LightingOverride): void {
    this.incidentManager.setLightingOverride(override, this.simTimeSec);
  }

  setWeatherCondition(condition: WeatherCondition, windSpeedMs?: number): void {
    this.incidentManager.setWeatherCondition(
      condition,
      windSpeedMs,
      this.network,
      this.simTimeSec,
      { addLog: this.addLog, emitAudio: this.emitAudio },
    );
    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      this.incidentManager.getActiveIncidents(),
    );
  }

  triggerManualIncident(input: ManualIncidentInput): DispatchResult {
    const inc = this.incidentManager.triggerManualIncident(
      input,
      this.network,
      this.trainsById,
      this.simTimeSec,
      { addLog: this.addLog, emitAudio: this.emitAudio },
    );
    this.prevActiveIncidentIds.add(inc.id);
    if (inc.stationId) {
      const spike = inc.severity === 'CRITICAL' ? 22 : inc.severity === 'HIGH' ? 16 : 10;
      this.crowdManager.applyCrowdSpike(inc.stationId, spike);
    }
    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      this.incidentManager.getActiveIncidents(),
    );
    return {
      ok: true,
      code: 'INCIDENT_TRIGGERED',
      message: `${inc.title} を発生させました。`,
      soundCue: inc.protectionRadioActive
        ? 'PROTECTION_RADIO'
        : inc.type === 'HIGH_WIND'
          ? 'ALARM_WIND'
          : 'ALARM_EMERGENCY',
    };
  }

  // --------------------------------------------------------------------------
  // Dispatch & Mission Resolution Bridge
  // --------------------------------------------------------------------------

  private dispatchInternal(cmd: DispatchCommand): DispatchResult {
    const result = executeDispatchCommand(cmd, {
      network: this.network,
      trainsById: this.trainsById,
      stationHeld: this.stationHeld,
      scopedStationHolds: this.scopedStationHolds,
      throughServices: this.throughServices,
      simTimeSec: this.simTimeSec,
      addLog: this.addLog,
      emitAudio: this.emitAudio,
      spawnExtraTrain: (depotId, lineId, direction, trainType) =>
        this.spawnExtraTrain(depotId, lineId, direction, trainType),
      executeTurnbackNow: (train) => this.executeTurnback(train),
      resolveSectionIncidents: (lineId, fromStationId, toStationId) => {
        this.incidentManager.resolveSectionIncidents(
          lineId,
          fromStationId,
          toStationId,
          this.network,
          this.trainsById,
          { addLog: this.addLog, emitAudio: this.emitAudio },
        );
      },
    });

    if (cmd.type === 'CANCEL_TRAIN' && result.ok) {
      this.cancelledTrains += 1;
    }

    this.rebuildTrainsCache();
    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      this.incidentManager.getActiveIncidents(),
    );
    return result;
  }

  private checkFatalSafetyViolation(cmd: DispatchCommand): FatalSafetyViolation | null {
    const activeIncidents = this.incidentManager.getActiveIncidents();
    const targetTrain =
      cmd.type === 'RESUME_TRAIN' ? (this.trainsById[cmd.trainId] ?? null) : null;

    const sectionOverlapsIncident = (
      inc: IncidentState,
      lineId: LineId,
      fromStationId: string,
      toStationId: string,
      direction: DirectionId | undefined,
      matchEndpointOnly: boolean,
    ): boolean => {
      const targetBlocks = getSectionBlocksDirectional(
        this.network,
        lineId,
        fromStationId,
        toStationId,
        direction,
      );
      if (targetBlocks.length > 0 && inc.blockIds.length > 0) {
        const incSet = new Set(inc.blockIds);
        if (targetBlocks.some((b) => incSet.has(b.id))) {
          return true;
        }
      }
      if (inc.lineId === lineId) {
        if (matchEndpointOnly) {
          if (
            inc.stationId === fromStationId ||
            inc.stationId === toStationId ||
            (inc.toStationId !== null &&
              (inc.toStationId === fromStationId || inc.toStationId === toStationId))
          ) {
            return true;
          }
        } else {
          const samePair =
            (inc.stationId === fromStationId && inc.toStationId === toStationId) ||
            (inc.stationId === toStationId && inc.toStationId === fromStationId);
          if (samePair) return true;
        }
      }
      return false;
    };

    // 1. PREMATURE_RESUME_OBSTRUCTION
    for (const inc of activeIncidents) {
      if (!inc.requiresSafetyClearance || inc.safetyCleared) continue;
      if (
        inc.type !== 'HUMAN_ACCIDENT' &&
        inc.type !== 'TRESPASS' &&
        inc.type !== 'OVERHEAD_WIRE' &&
        inc.type !== 'VEHICLE_FAULT'
      ) {
        continue;
      }

      if (
        cmd.type === 'RESUME_SECTION' &&
        sectionOverlapsIncident(inc, cmd.lineId, cmd.fromStationId, cmd.toStationId, cmd.direction, false)
      ) {
        return {
          code: 'PREMATURE_RESUME_OBSTRUCTION',
          title: '安全確認未完了での運転再開（支障物・人身接触）',
          detail: `${inc.title} の現場安全確認が完了する前に区間再開を指示したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId ?? cmd.fromStationId,
          lineId: inc.lineId ?? cmd.lineId,
        };
      }

      if (
        cmd.type === 'RESUME_STATION' &&
        inc.stationId === cmd.stationId &&
        (!cmd.lineId || !inc.lineId || cmd.lineId === inc.lineId)
      ) {
        return {
          code: 'PREMATURE_RESUME_OBSTRUCTION',
          title: '安全確認未完了での駅抑止解除（支障物・人身接触）',
          detail: `${inc.title} の現場安全確認が完了する前に駅抑止を解除したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId,
          lineId: inc.lineId ?? cmd.lineId ?? null,
        };
      }

      if (cmd.type === 'RESUME_TRAIN' && targetTrain) {
        const matchesTrain =
          inc.trainId === targetTrain.id ||
          (targetTrain.state === 'FAULTED' &&
            (!inc.stationId ||
              targetTrain.currentStationId === inc.stationId ||
              inc.blockIds.includes(targetTrain.currentBlockId))) ||
          inc.blockIds.includes(targetTrain.currentBlockId);
        if (matchesTrain) {
          return {
            code: 'PREMATURE_RESUME_OBSTRUCTION',
            title: '安全確認未完了での列車運転再開（支障物・車両故障）',
            detail: `${inc.title} の現場安全確認が完了する前に ${targetTrain.trainNumber} へ運転再開を指示したため、重大保安事故が発生しました。`,
            incidentId: inc.id,
            stationId: inc.stationId ?? targetTrain.currentStationId,
            lineId: inc.lineId ?? targetTrain.lineId,
          };
        }
      }
    }

    // 2. PREMATURE_DEPARTURE_MEDICAL
    for (const inc of activeIncidents) {
      if (inc.type !== 'MEDICAL_EMERGENCY' || !inc.requiresSafetyClearance || inc.safetyCleared) {
        continue;
      }

      if (
        cmd.type === 'RESUME_STATION' &&
        inc.stationId === cmd.stationId &&
        (!cmd.lineId || !inc.lineId || cmd.lineId === inc.lineId)
      ) {
        return {
          code: 'PREMATURE_DEPARTURE_MEDICAL',
          title: '救護活動中の発車指示（急病人対応未完了）',
          detail: `${inc.title} の救護・安全確認が完了する前に駅抑止を解除したため、旅客事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId,
          lineId: inc.lineId ?? cmd.lineId ?? null,
        };
      }

      if (
        cmd.type === 'RESUME_TRAIN' &&
        targetTrain &&
        inc.stationId !== null &&
        targetTrain.currentStationId === inc.stationId &&
        (targetTrain.state === 'STOPPED_STATION' ||
          targetTrain.state === 'HELD' ||
          targetTrain.state === 'WAITING_SIGNAL' ||
          targetTrain.state === 'TURNBACK' ||
          targetTrain.state === 'FAULTED') &&
        (!inc.lineId || targetTrain.lineId === inc.lineId)
      ) {
        return {
          code: 'PREMATURE_DEPARTURE_MEDICAL',
          title: '救護活動中の列車発車指示（急病人対応未完了）',
          detail: `${inc.title} の救護・安全確認が完了する前に ${targetTrain.trainNumber} へ発車指示を出したため、旅客事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId,
          lineId: inc.lineId ?? targetTrain.lineId,
        };
      }
    }

    // 3. PROTECTION_RADIO_VIOLATION
    for (const inc of activeIncidents) {
      if (inc.protectionRadioActive !== true) continue;

      if (
        cmd.type === 'RESUME_SECTION' &&
        sectionOverlapsIncident(inc, cmd.lineId, cmd.fromStationId, cmd.toStationId, cmd.direction, true)
      ) {
        return {
          code: 'PROTECTION_RADIO_VIOLATION',
          title: '防護無線発報中の区間再開違反',
          detail: `${inc.title} による防護無線発報中に周辺区間の運転再開を指示したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId ?? cmd.fromStationId,
          lineId: inc.lineId ?? cmd.lineId,
        };
      }

      if (cmd.type === 'RESUME_TRAIN' && targetTrain) {
        const trainBlock = this.network.blocks[targetTrain.currentBlockId];
        const sameLineOrCorridor =
          !inc.lineId ||
          targetTrain.lineId === inc.lineId ||
          (trainBlock !== undefined &&
            (trainBlock.lineIds.includes(inc.lineId) ||
              inc.blockIds.some(
                (bid) =>
                  !bid.startsWith('PLAT:') &&
                  this.network.blocks[bid]?.corridorId === trainBlock.corridorId,
              )));
        const atOrHeadingToIncident =
          (inc.stationId !== null &&
            (targetTrain.currentStationId === inc.stationId ||
              targetTrain.nextStationId === inc.stationId)) ||
          (inc.toStationId !== null &&
            (targetTrain.currentStationId === inc.toStationId ||
              targetTrain.nextStationId === inc.toStationId)) ||
          inc.blockIds.includes(targetTrain.currentBlockId);

        if (sameLineOrCorridor && atOrHeadingToIncident) {
          return {
            code: 'PROTECTION_RADIO_VIOLATION',
            title: '防護無線発報中の列車進行指示違反',
            detail: `${inc.title} による防護無線発報中に ${targetTrain.trainNumber} へ運転再開を指示したため、重大保安事故が発生しました。`,
            incidentId: inc.id,
            stationId: inc.stationId ?? targetTrain.currentStationId,
            lineId: inc.lineId ?? targetTrain.lineId,
          };
        }
      }
    }

    // 4. HIGH_WIND_TSR_VIOLATION
    if (cmd.type === 'SET_TSR') {
      const weather = this.incidentManager.getWeather();
      if (weather.windSpeedMs >= 25 && (cmd.speedKmh === null || cmd.speedKmh > 45)) {
        const blocks = getSectionBlocksDirectional(
          this.network,
          cmd.lineId,
          cmd.fromStationId,
          cmd.toStationId,
          cmd.direction,
        );
        if (blocks.some((blk) => blk.isWindProne === true)) {
          const fromName = STATIONS[cmd.fromStationId]?.nameJa ?? cmd.fromStationId;
          const toName = STATIONS[cmd.toStationId]?.nameJa ?? cmd.toStationId;
          return {
            code: 'HIGH_WIND_TSR_VIOLATION',
            title: '強風規制違反（脱線・架線事故）',
            detail: `風速 ${weather.windSpeedMs.toFixed(1)}m/s の強風下に橋梁・高架区間（${fromName}〜${toName}）の速度規制を${cmd.speedKmh === null ? '解除' : `${cmd.speedKmh}km/hへ緩和`}したため、重大保安事故が発生しました。`,
            stationId: cmd.fromStationId,
            lineId: cmd.lineId,
          };
        }
      }
    }

    return null;
  }

  dispatch(cmd: DispatchCommand): DispatchResult {
    const violation = this.checkFatalSafetyViolation(cmd);
    if (violation) {
      this.fatalViolation = violation;
      this.gameOver = true;
      this.scenarioCompleted = true;
      this.safetyViolations += 1;
      this.trustScore = 0;
      this.scenarioResult = this.buildScenarioResult(true);
      this.emitAudio('FATAL_ACCIDENT');
      this.appendLog(
        'EMERGENCY',
        violation.lineId ?? null,
        violation.stationId ?? null,
        null,
        `【重大保安事故・業務停止】${violation.title} — ${violation.detail}`,
        false,
      );
      this.pushSpeech({
        category: 'EMERGENCY',
        priority: 'EMERGENCY',
        speakerRole: 'EMERGENCY',
        text: `重大保安事故発生。${violation.title}。直ちに総合指令業務を停止します。`,
      });
      return {
        ok: false,
        code: violation.code,
        message: `${violation.title} — ${violation.detail}`,
        soundCue: 'FATAL_ACCIDENT',
      };
    }

    const result = this.dispatchInternal(cmd);
    if (!result.ok) {
      return result;
    }

    if (cmd.type === 'HOLD_STATION') {
      const st = STATIONS[cmd.stationId];
      if (st) {
        this.pushPopup({
          x: st.x,
          y: st.y - 22,
          text: cmd.lineId ? `${getLineShortName(cmd.lineId)}抑止設定` : '駅抑止設定',
          tone: 'WARN',
          durationRealSec: 2.2,
        });
      }
    }

    const mRes = this.missionManager.onManualDispatch(
      cmd,
      result,
      this.simTimeSec,
      this.combo,
      this.trainsById,
    );
    if (mRes) {
      const lineId = 'lineId' in cmd ? (cmd.lineId ?? null) : null;
      const stationId = 'stationId' in cmd ? (cmd.stationId ?? null) : null;
      if (mRes.code === 'MANUAL_STEP_PROGRESS') {
        this.scorePoints += mRes.scoreDelta;
        for (const p of mRes.popups) {
          this.pushPopup(p);
        }
        this.emitAudio(mRes.audioCue);
        this.appendLog('DISPATCH', lineId, stationId, null, mRes.message, false);
        return {
          ...result,
          message: mRes.message,
        };
      }
      this.applyMissionOutcome(mRes, lineId, stationId);
      return {
        ok: true,
        code: mRes.code,
        message: `${result.message} / ${mRes.message}`,
        soundCue: mRes.audioCue,
      };
    }

    return result;
  }

  resolveMissionChoice(missionId: string, choiceId: string): DispatchResult {
    const mission = this.missionManager.getMissions().find((m) => m.id === missionId);
    const mRes = this.missionManager.resolveChoice(
      missionId,
      choiceId,
      this.simTimeSec,
      this.combo,
      (cmd) => this.dispatchInternal(cmd),
      this.network,
    );

    if (!mRes.ok) {
      this.emitAudio(mRes.audioCue);
      return {
        ok: false,
        code: mRes.code,
        message: mRes.message,
        soundCue: mRes.audioCue,
      };
    }

    if (mRes.code === 'MANUAL_MODE_STARTED') {
      this.emitAudio(mRes.audioCue);
      this.appendLog(
        'DISPATCH',
        mission?.lineId ?? null,
        mission?.stationId ?? null,
        null,
        mRes.message,
        false,
      );
      return {
        ok: true,
        code: mRes.code,
        message: mRes.message,
        soundCue: mRes.audioCue,
      };
    }

    this.applyMissionOutcome(mRes, mission?.lineId ?? null, mission?.stationId ?? null);
    return {
      ok: true,
      code: mRes.code,
      message: mRes.message,
      soundCue: mRes.audioCue,
    };
  }

  // --------------------------------------------------------------------------
  // Train Spawning (Pre-populated, Scheduled & Depot Extra)
  // --------------------------------------------------------------------------

  private applyThroughServicePolicyToScheduled(sched: ScheduledTrain): {
    skip: boolean;
    trainType: TrainType;
    stops: TimetableStop[];
    shortTurnStationId: string | null;
    destinationName: string;
  } {
    let trainType = sched.trainType;
    let stops = sched.stops.map((s) => ({ ...s }));
    let shortTurnStationId: string | null = null;
    let destinationName = sched.destinationName;

    // 湘南新宿ライン直通中止時は新規投入を抑止して蛇窪・埼京共用区間を空ける
    if (!this.throughServices.SHONAN_SHINJUKU && sched.lineId === 'JS' && sched.startStationIndex === undefined) {
      return { skip: true, trainType, stops, shortTurnStationId, destinationName };
    }

    // 京浜東北線 快速中止（KEIHIN_RAPID_SUSPEND === true）時は各駅停車へ変換
    if (this.throughServices.KEIHIN_RAPID_SUSPEND && sched.lineId === 'JK' && trainType === 'RAPID') {
      trainType = 'LOCAL';
      const minDwell = ROLLING_STOCK[sched.rollingStockId]?.minDwellSec ?? 18;
      stops = stops.map((s) =>
        s.pass ? { ...s, pass: false, dwellSec: Math.max(minDwell, 22) } : s,
      );
    }

    // 上野東京ライン直通中止時
    if (!this.throughServices.UENO_TOKYO && (sched.lineId === 'JT' || sched.lineId === 'JJ')) {
      const startIdx = sched.startStationIndex ?? 0;
      if (sched.direction === 'DOWN') {
        const uenoIdx = sched.routeStations.indexOf('ueno', startIdx);
        if (uenoIdx > startIdx) {
          shortTurnStationId = 'ueno';
          destinationName = '上野（直通中止）';
        }
      } else {
        const tokyoIdx = sched.routeStations.indexOf('tokyo', startIdx);
        if (tokyoIdx > startIdx) {
          shortTurnStationId = 'tokyo';
          destinationName = '東京（直通中止）';
        }
      }
    }

    // 横須賀・総武快速直通中止時
    if (!this.throughServices.SOBU_YOKOSUKA && sched.lineId === 'JO') {
      const startIdx = sched.startStationIndex ?? 0;
      const tokyoIdx = sched.routeStations.indexOf('tokyo', startIdx);
      if (tokyoIdx > startIdx) {
        shortTurnStationId = 'tokyo';
        destinationName = '東京地下（直通中止）';
      }
    }

    return { skip: false, trainType, stops, shortTurnStationId, destinationName };
  }

  private trySpawnScheduledTrain(sched: ScheduledTrain, staggerIndex: number, isInitial: boolean): boolean {
    if (sched.cancelled) return true;
    const policy = this.applyThroughServicePolicyToScheduled(sched);
    if (policy.skip) {
      return true;
    }

    const startIdx = Math.max(0, Math.min(sched.routeStations.length - 2, sched.startStationIndex ?? 0));
    const startStationId = sched.routeStations[startIdx];
    const nextStationId = sched.routeStations[startIdx + 1];
    if (!startStationId || !nextStationId) return true;

    const stock = ROLLING_STOCK[sched.rollingStockId];
    const line = LINES[sched.lineId];
    const maxSpeedKmh = Math.min(stock?.maxSpeedKmh ?? 100, line?.maxSpeedKmh ?? 100);

    const draftTrain: TrainState = {
      id: sched.id,
      trainNumber: sched.trainNumber,
      lineId: sched.lineId,
      direction: sched.direction,
      trainType: policy.trainType,
      rollingStockId: sched.rollingStockId,
      carCount: stock?.carCount ?? 10,
      lengthM: stock?.lengthM ?? 200,
      originName: sched.originName,
      destinationName: policy.destinationName,
      routeStations: [...sched.routeStations],
      routeStationIndex: startIdx,
      stops: policy.stops,
      scheduledDepartureSec: sched.departureTimeSec,
      currentBlockId: '',
      blockProgressM: 0,
      occupiedBlockIds: [],
      speedKmh: 0,
      targetSpeedKmh: 0,
      maxSpeedKmh,
      aspect: 'G',
      atcLimitKmh: maxSpeedKmh,
      state: 'STOPPED_STATION',
      currentStationId: startStationId,
      nextStationId,
      assignedPlatformId: null,
      dwellRemainingSec: isInitial ? 6 + (staggerIndex % 6) * 4 : Math.max(12, stock?.minDwellSec ?? 18),
      delaySec: 0,
      heldByDispatcher: false,
      holdStationId: null,
      shortTurnStationId: policy.shortTurnStationId,
      autoTurnback: policy.shortTurnStationId !== null,
      yieldForOvertake: false,
      isExtra: Boolean(sched.isExtra),
      cautionMode25: false,
      faultRemainingSec: 0,
      turnbackPending: false,
      mapX: STATIONS[startStationId]?.x ?? 1200,
      mapY: STATIONS[startStationId]?.y ?? 900,
      headingRad: 0,
      distanceTraveledM: 0,
      betweenStationStoppedSec: 0,
    };

    // 1) 空き適合ホームへの排他配置を試行
    const plat = selectBestPlatformForTrain(this.network, startStationId, draftTrain, null);
    if (plat) {
      const platBlk = this.network.blocks[plat.blockId];
      if (platBlk && canEnterBlock(platBlk, draftTrain.id, false) && occupyBlockExclusive(platBlk, draftTrain.id)) {
        plat.occupiedByTrainId = draftTrain.id;
        draftTrain.currentBlockId = platBlk.id;
        draftTrain.occupiedBlockIds = [platBlk.id];
        draftTrain.assignedPlatformId = plat.id;
        draftTrain.blockProgressM = Math.min(platBlk.lengthM, Math.max(platBlk.lengthM * 0.65, draftTrain.lengthM));
        draftTrain.state = 'STOPPED_STATION';
        recomputeTrainCoordinates(draftTrain, this.network);
        this.trainsById[draftTrain.id] = draftTrain;
        return true;
      }
    }

    // 2) ホーム満線時、初期在線列車は駅間の空き閉塞へ配置（二重在線ゼロ維持）
    if (isInitial) {
      const segBlocks = getSegmentBlocks(
        this.network,
        draftTrain.lineId,
        startStationId,
        nextStationId,
        draftTrain.direction,
      );
      for (let i = 0; i < segBlocks.length; i += 1) {
        const blk = segBlocks[i];
        if (canEnterBlock(blk, draftTrain.id, false) && occupyBlockExclusive(blk, draftTrain.id)) {
          draftTrain.currentBlockId = blk.id;
          draftTrain.occupiedBlockIds = [blk.id];
          draftTrain.blockProgressM = blk.lengthM * 0.25;
          draftTrain.currentStationId = null;
          draftTrain.assignedPlatformId = null;
          draftTrain.state = 'RUNNING';
          draftTrain.speedKmh = Math.min(48, blk.baseSpeedLimitKmh * 0.6);
          draftTrain.targetSpeedKmh = draftTrain.speedKmh;
          recomputeTrainCoordinates(draftTrain, this.network);
          this.trainsById[draftTrain.id] = draftTrain;
          return true;
        }
      }
    }

    return false;
  }

  private spawnInitialTrains(): void {
    const remaining: ScheduledTrain[] = [];
    let initialIdx = 0;

    for (const sched of this.scheduledQueue) {
      if (sched.departureTimeSec <= this.simTimeSec) {
        const placed = this.trySpawnScheduledTrain(sched, initialIdx, sched.startStationIndex !== undefined);
        initialIdx += 1;
        if (!placed) {
          remaining.push({ ...sched, departureTimeSec: this.simTimeSec + 18 + (initialIdx % 5) * 4 });
        }
      } else {
        remaining.push(sched);
      }
    }

    remaining.sort((a, b) => a.departureTimeSec - b.departureTimeSec);
    this.scheduledQueue = remaining;
    this.rebuildTrainsCache();
  }

  private drainDueSpawns(): void {
    if (this.scheduledQueue.length === 0) return;
    let changed = false;
    let processed = 0;

    while (processed < this.scheduledQueue.length && this.scheduledQueue[processed].departureTimeSec <= this.simTimeSec) {
      processed += 1;
    }
    if (processed === 0) return;

    const due = this.scheduledQueue.splice(0, processed);
    const deferred: ScheduledTrain[] = [];

    for (let i = 0; i < due.length; i += 1) {
      const sched = due[i];
      if (sched.cancelled) {
        this.cancelledEntries.push({ train: sched, cancelledAtSec: this.simTimeSec });
        continue;
      }
      const placed = this.trySpawnScheduledTrain(sched, i, false);
      if (placed) {
        changed = true;
      } else {
        // 入口ホームが在線中なら数秒後に再試行（二重在線絶対に防止）
        const retryAt = this.simTimeSec + 15;
        if (retryAt - sched.departureTimeSec < 900) {
          deferred.push({ ...sched, departureTimeSec: retryAt });
        }
      }
    }

    if (deferred.length > 0) {
      this.scheduledQueue.push(...deferred);
      this.scheduledQueue.sort((a, b) => a.departureTimeSec - b.departureTimeSec);
    }
    if (changed) {
      this.rebuildTrainsCache();
    }
  }

  private resolveDepotSpawnStationId(depotId: DepotId, lineId: LineId): string | null {
    const depot = this.network.depots[depotId];
    const line = LINES[lineId];
    if (!depot || !line) return null;

    if (line.stations.includes(depot.def.stationId)) {
      return depot.def.stationId;
    }
    if (depotId === 'depot-tamachi' && lineId === 'JT') {
      return 'shinagawa';
    }
    if (depotId === 'depot-oku' && lineId === 'JS') {
      return 'akabane';
    }

    // 近接駅フォールバック
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (const sid of line.stations) {
      const st = STATIONS[sid];
      if (!st) continue;
      const d = Math.hypot(st.x - depot.def.x, st.y - depot.def.y);
      if (d < bestDist) {
        bestDist = d;
        bestId = sid;
      }
    }
    return bestId;
  }

  private spawnExtraTrain(
    depotId: DepotId,
    lineId: LineId,
    direction: DirectionId,
    trainType?: TrainType,
  ): { ok: boolean; train?: TrainState; message: string } {
    const depot = this.network.depots[depotId];
    if (!depot) {
      return { ok: false, message: `指定された車両基地 (${depotId}) が存在しません。` };
    }
    if (!depot.def.supportedLines.includes(lineId)) {
      return {
        ok: false,
        message: `${depot.def.nameJa} は ${getLineShortName(lineId)} に対応していません。`,
      };
    }
    if (depot.spareCount <= 0) {
      return {
        ok: false,
        message: `${depot.def.nameJa} に出区可能な予備編成がありません（残 0 編成）。`,
      };
    }
    if (depot.cooldownRemainingSec > 0) {
      return {
        ok: false,
        message: `${depot.def.nameJa} は出区準備中です（残り ${Math.ceil(depot.cooldownRemainingSec)}秒）。`,
      };
    }

    const line = LINES[lineId];
    if (!line || !line.directions.includes(direction)) {
      return {
        ok: false,
        message: `${getLineShortName(lineId)} に進行方向 (${direction}) は存在しません。`,
      };
    }

    const stationId = this.resolveDepotSpawnStationId(depotId, lineId);
    if (!stationId) {
      return {
        ok: false,
        message: `${depot.def.nameJa} から ${getLineShortName(lineId)} へ出区できる接続駅が見つかりません。`,
      };
    }

    const routeStations = buildRouteStationsFromStation(lineId, stationId, direction);
    if (routeStations.length < 2) {
      return {
        ok: false,
        message: `${STATIONS[stationId]?.nameJa ?? stationId} 駅から ${direction} 方向へは終端のため出区できません。反対方向を指定してください。`,
      };
    }

    const chosenType: TrainType = trainType ?? (lineId === 'JC' || lineId === 'JO' || lineId === 'JJ' ? 'RAPID' : 'LOCAL');
    const stockId =
      chosenType === 'LIMITED_EXPRESS' && line.expressRollingStockId
        ? line.expressRollingStockId
        : line.defaultRollingStockId;
    const stock = ROLLING_STOCK[stockId];
    const seq = this.extraSeq;
    const suffix = TRAIN_NUMBER_SUFFIX[lineId]?.[direction] ?? 'A';
    const trainNumber = `90${String(seq % 100).padStart(2, '0')}${suffix}`;
    const trainId = `extra-${depotId}-${lineId}-${seq}`;

    const stops = buildSimpleStops(lineId, routeStations, chosenType, stockId, this.period);
    const maxSpeedKmh = Math.min(stock?.maxSpeedKmh ?? 100, line.maxSpeedKmh);

    const train: TrainState = {
      id: trainId,
      trainNumber,
      lineId,
      direction,
      trainType: chosenType,
      rollingStockId: stockId,
      carCount: stock?.carCount ?? 10,
      lengthM: stock?.lengthM ?? 200,
      originName: STATIONS[stationId]?.nameJa ?? stationId,
      destinationName: resolveDefaultDestination(lineId, direction, chosenType, stockId),
      routeStations,
      routeStationIndex: 0,
      stops,
      scheduledDepartureSec: Math.round(this.simTimeSec + 12),
      currentBlockId: '',
      blockProgressM: 0,
      occupiedBlockIds: [],
      speedKmh: 0,
      targetSpeedKmh: 0,
      maxSpeedKmh,
      aspect: 'G',
      atcLimitKmh: maxSpeedKmh,
      state: 'STOPPED_STATION',
      currentStationId: stationId,
      nextStationId: routeStations[1] ?? null,
      assignedPlatformId: null,
      dwellRemainingSec: 12,
      delaySec: 0,
      heldByDispatcher: false,
      holdStationId: null,
      shortTurnStationId: null,
      autoTurnback: false,
      yieldForOvertake: false,
      isExtra: true,
      cautionMode25: false,
      faultRemainingSec: 0,
      turnbackPending: false,
      mapX: STATIONS[stationId]?.x ?? depot.def.x,
      mapY: STATIONS[stationId]?.y ?? depot.def.y,
      headingRad: 0,
      distanceTraveledM: 0,
      betweenStationStoppedSec: 0,
    };

    // 基地連絡線または折返し対応番線を優先選定
    const layout = this.network.stationLayouts[stationId];
    const preferredDepotPlat = layout?.platforms.find(
      (p) =>
        p.lineIds.includes(lineId) &&
        (p.isDepotLink || p.isTurnback) &&
        !p.faulted &&
        !p.held &&
        p.occupiedByTrainId === null &&
        (!this.network.blocks[p.blockId] || canEnterBlock(this.network.blocks[p.blockId], trainId, false)),
    );
    const plat = selectBestPlatformForTrain(
      this.network,
      stationId,
      train,
      preferredDepotPlat?.id ?? null,
    );

    if (!plat) {
      return {
        ok: false,
        message: `${STATIONS[stationId]?.nameJa ?? stationId} 駅の対応番線・入出区線が満線のため出区できません。`,
      };
    }

    const platBlk = this.network.blocks[plat.blockId];
    if (!platBlk || !occupyBlockExclusive(platBlk, train.id)) {
      return {
        ok: false,
        message: `${STATIONS[stationId]?.nameJa ?? stationId} ${plat.label} が閉塞占有中のため出区できません。`,
      };
    }

    plat.occupiedByTrainId = train.id;
    train.currentBlockId = platBlk.id;
    train.occupiedBlockIds = [platBlk.id];
    train.assignedPlatformId = plat.id;
    train.blockProgressM = Math.min(platBlk.lengthM, Math.max(platBlk.lengthM * 0.65, train.lengthM));
    recomputeTrainCoordinates(train, this.network);

    this.trainsById[train.id] = train;
    this.extraSeq += 1;
    depot.spareCount -= 1;
    depot.dispatchedCount += 1;
    depot.cooldownRemainingSec = DEPOT_COOLDOWN_SEC;
    this.rebuildTrainsCache();

    return {
      ok: true,
      train,
      message: `${depot.def.nameJa} から臨時特発 ${trainNumber} を出区させました（${plat.label}）。`,
    };
  }

  // --------------------------------------------------------------------------
  // Turnback Execution
  // --------------------------------------------------------------------------

  private executeTurnback(train: TrainState): void {
    const stationId = train.currentStationId ?? this.network.blocks[train.currentBlockId]?.fromStationId;
    if (!stationId) return;

    // 既存進路鎖錠は全解錠しつつ現在ホームの占有は維持
    releaseAllRoutesForTrain(this.network, train.id);
    for (const bid of [...train.occupiedBlockIds]) {
      if (bid === train.currentBlockId) continue;
      const blk = this.network.blocks[bid];
      if (blk) {
        blk.occupiedByTrainIds = blk.occupiedByTrainIds.filter((id) => id !== train.id);
      }
      if (bid.startsWith('PLAT:')) {
        const l = this.network.stationLayouts[blk?.fromStationId ?? ''];
        const p = l?.platforms.find((pl) => pl.blockId === bid);
        if (p && p.occupiedByTrainId === train.id) p.occupiedByTrainId = null;
      }
    }
    train.occupiedBlockIds = [train.currentBlockId];

    const revDir = getReverseDirection(train.lineId, train.direction);
    const revRoute = buildRouteStationsFromStation(train.lineId, stationId, revDir);

    if (revRoute.length < 2) {
      // 折返し先が存在しない場合は安全に営業終了・閉塞解放
      const curBlk = this.network.blocks[train.currentBlockId];
      if (curBlk) {
        curBlk.occupiedByTrainIds = curBlk.occupiedByTrainIds.filter((id) => id !== train.id);
      }
      const layout = this.network.stationLayouts[stationId];
      const plat = layout?.platforms.find((p) => p.blockId === train.currentBlockId);
      if (plat && plat.occupiedByTrainId === train.id) plat.occupiedByTrainId = null;
      train.occupiedBlockIds = [];
      train.state = 'FINISHED';
      train.speedKmh = 0;
      train.targetSpeedKmh = 0;
      this.completedTrains += 1;
      if (train.delaySec < ON_TIME_THRESHOLD_SEC) this.completedOnTimeTrains += 1;
      this.completedDelaySumSec += train.delaySec;
      this.rebuildTrainsCache();
      return;
    }

    const oldNum = train.trainNumber;
    const revSuffix = TRAIN_NUMBER_SUFFIX[train.lineId]?.[revDir] ?? 'A';
    const numericPart = Number.parseInt(oldNum.replace(/\D/g, ''), 10);
    const baseNum = Number.isFinite(numericPart) ? numericPart : 700;
    const nextNum = `${baseNum + 1}${revSuffix}`;
    this.turnbackSeq += 1;

    const effectiveType: TrainType =
      this.throughServices.KEIHIN_RAPID_SUSPEND && train.lineId === 'JK' && train.trainType === 'RAPID'
        ? 'LOCAL'
        : train.trainType;

    train.trainNumber = nextNum || `7${String(this.turnbackSeq).padStart(2, '0')}${revSuffix}`;
    train.direction = revDir;
    train.trainType = effectiveType;
    train.routeStations = revRoute;
    train.routeStationIndex = 0;
    train.stops = buildSimpleStops(train.lineId, revRoute, effectiveType, train.rollingStockId, this.period);
    const carriedDelay = Math.max(0, Math.round(train.delaySec * 0.5));
    train.delaySec = carriedDelay;
    train.scheduledDepartureSec = Math.round(this.simTimeSec + 25 - carriedDelay);
    train.originName = STATIONS[stationId]?.nameJa ?? stationId;
    train.destinationName = resolveDefaultDestination(
      train.lineId,
      revDir,
      effectiveType,
      train.rollingStockId,
    );
    train.nextStationId = revRoute[1] ?? null;
    train.shortTurnStationId = null;
    train.turnbackPending = false;
    train.autoTurnback = false;
    train.state = 'STOPPED_STATION';
    train.dwellRemainingSec = 25;
    train.speedKmh = 0;
    train.targetSpeedKmh = 0;
    train.cautionMode25 = false;

    recomputeTrainCoordinates(train, this.network);

    this.addLog(
      'ATOS',
      train.lineId,
      stationId,
      train.trainNumber,
      `${STATIONS[stationId]?.nameJa ?? stationId} 駅で折り返し運転を実施（${oldNum} → ${train.trainNumber} ${train.destinationName}行）。`,
    );
  }

  // --------------------------------------------------------------------------
  // Main Fixed-Step Tick Loop
  // --------------------------------------------------------------------------

  private stepSubstep(dt: number): {
    autoSlowdownReason: string | null;
    skipStopReason: string | null;
  } {
    const callbacks = { addLog: this.addLog, emitAudio: this.emitAudio };
    let autoSlowdownReason: string | null = null;
    let skipStopReason: string | null = null;

    this.simTimeSec += dt;

    // 車両基地の臨時出区クールダウン減算（全8基地）
    for (const depot of Object.values(this.network.depots)) {
      if (depot.cooldownRemainingSec > 0) {
        depot.cooldownRemainingSec = Math.max(0, depot.cooldownRemainingSec - dt);
      }
    }

    // フリーモードでダイヤ末尾に近づいたら自動補充
    if (this.mode === 'FREE' && this.simTimeSec + 1800 >= this.freeModeEndSec) {
      const extra = generateTimetable(this.period, this.freeModeEndSec, FREE_MODE_HORIZON_SEC);
      const freshOnly = extra.filter((st) => st.startStationIndex === undefined);
      this.scheduledQueue.push(...freshOnly);
      this.scheduledQueue.sort((a, b) => a.departureTimeSec - b.departureTimeSec);
      this.freeModeEndSec += FREE_MODE_HORIZON_SEC;
    }

    this.drainDueSpawns();
    this.incidentManager.step(dt, this.simTimeSec, this.network, this.trainsById, callbacks);

    const activeIncidents = this.incidentManager.getActiveIncidents();
    const currentActiveIds = new Set<string>();
    for (const inc of activeIncidents) {
      currentActiveIds.add(inc.id);
      if (!this.prevActiveIncidentIds.has(inc.id)) {
        if (inc.stationId) {
          const spike = inc.severity === 'CRITICAL' ? 22 : inc.severity === 'HIGH' ? 16 : 10;
          this.crowdManager.applyCrowdSpike(inc.stationId, spike);
        }
        if (!skipStopReason) {
          skipStopReason = `新規障害発生：${inc.title}`;
        }
        if (
          !autoSlowdownReason &&
          (inc.severity === 'MEDIUM' || inc.severity === 'HIGH' || inc.severity === 'CRITICAL')
        ) {
          autoSlowdownReason = `新規障害発生：${inc.title}`;
        }
      }
    }
    this.prevActiveIncidentIds = currentActiveIds;

    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      activeIncidents,
    );

    let listDirty = false;
    const pendingTurnbacks: TrainState[] = [];

    const onPhysicsEvent = (evt: PhysicsEvent): void => {
      if (evt.type === 'ARRIVED_STATION') {
        const train = this.trainsById[evt.trainId];
        if (train) {
          const preArrivalCrowdPct = this.crowdManager.getState(evt.stationId)?.crowdPct ?? 0;
          const crowdEvt = this.crowdManager.onTrainArrive(
            evt.stationId,
            train.carCount,
            train.isExtra,
            this.simTimeSec,
          );
          train.dwellRemainingSec += crowdEvt.extraDwellSec;
          if (crowdEvt.bonusScore > 0) {
            this.scorePoints += crowdEvt.bonusScore;
            const st = STATIONS[evt.stationId];
            this.pushPopup({
              x: st ? st.x : train.mapX,
              y: (st ? st.y : train.mapY) - 24,
              text: `+${crowdEvt.bonusScore} ${train.isExtra ? '臨時増発緩和' : '混雑解消'}`,
              tone: 'GOOD',
              durationRealSec: DEFAULT_POPUP_DURATION_REAL_SEC,
            });
          }

          if (
            (crowdEvt.crowdPctAfter >= 80 || preArrivalCrowdPct >= 80) &&
            this.simTimeSec - (this.lastDoorReopenByStation.get(evt.stationId) ?? -9999) >= 110
          ) {
            const extra =
              15 +
              Math.min(
                20,
                Math.floor(Math.abs(Math.sin(this.simTimeSec + evt.stationId.length)) * 21),
              );
            train.dwellRemainingSec += extra;
            this.doorReopenCount += 1;
            this.lastDoorReopenByStation.set(evt.stationId, this.simTimeSec);
            const st = STATIONS[evt.stationId];
            const stName = st?.nameJa ?? evt.stationId;
            this.addLog(
              'CONDUCTOR',
              train.lineId,
              evt.stationId,
              train.trainNumber,
              `${train.trainNumber}車掌より指令、${stName}駅ホーム混雑で駆け込み・ドア挟まり発生。再開閉のため約${extra}秒遅れます。`,
            );
            this.pushPopup({
              x: st ? st.x : train.mapX,
              y: (st ? st.y : train.mapY) - 40,
              text: `ドア再開閉 +${extra}s`,
              tone: 'WARN',
              durationRealSec: 2.8,
            });
          }
        }
      } else if (evt.type === 'CAUTION_CHECK_COMPLETE') {
        const train = this.trainsById[evt.trainId];
        if (train) {
          const stName = STATIONS[evt.stationId]?.nameJa ?? evt.stationId;
          this.addLog(
            'DRIVER',
            train.lineId,
            evt.stationId,
            train.trainNumber,
            `一番列車 ${train.trainNumber}（${getLineShortName(train.lineId)}）が ${stName} 駅まで25km/h安全確認運転を完了。異常なし。`,
          );
        }
      } else if (evt.type === 'FINISHED') {
        this.completedTrains += 1;
        if (evt.delaySec < ON_TIME_THRESHOLD_SEC) {
          this.completedOnTimeTrains += 1;
        }
        this.completedDelaySumSec += evt.delaySec;
        listDirty = true;
      } else if (evt.type === 'TURNBACK_TRIGGERED') {
        const t = this.trainsById[evt.trainId];
        if (t) pendingTurnbacks.push(t);
      } else if (evt.type === 'SAFETY_VIOLATION') {
        this.safetyViolations += 1;
        this.addLog(
          'EMERGENCY',
          this.trainsById[evt.trainId]?.lineId ?? null,
          null,
          this.trainsById[evt.trainId]?.trainNumber ?? null,
          `【保安違反検知】${evt.reason}`,
        );
        this.emitAudio('ALARM_EMERGENCY');
      }
    };

    for (const train of this.trainsListCache) {
      if (train.state === 'FINISHED' || train.state === 'CANCELLED') continue;
      stepTrainPhysics(
        train,
        dt,
        this.simTimeSec,
        this.network,
        this.trainsById,
        this.stationHeld,
        onPhysicsEvent,
      );
    }

    for (const t of pendingTurnbacks) {
      this.executeTurnback(t);
    }

    if (listDirty) {
      this.rebuildTrainsCache();
    }

    // 車掌ドラマ：駅間缶詰（3分超停車）警告
    for (const t of this.trainsListCache) {
      if (t.state === 'FINISHED' || t.state === 'CANCELLED') continue;
      if (
        (t.betweenStationStoppedSec ?? 0) >= 180 &&
        this.simTimeSec - (this.lastStrandedAlertByTrain.get(t.id) ?? -9999) >= 180
      ) {
        this.lastStrandedAlertByTrain.set(t.id, this.simTimeSec);
        const lastLinePenalty = this.lastStrandedTrustPenaltyByLine.get(t.lineId) ?? -9999;
        if (this.simTimeSec - lastLinePenalty >= 180) {
          const hasLineSuspension = activeIncidents.some(
            (inc) =>
              inc.suspendsTrack &&
              (inc.lineId === t.lineId ||
                inc.blockIds.some((bid) => this.network.blocks[bid]?.lineIds.includes(t.lineId))),
          );
          const penalty = hasLineSuspension ? 1 : 2;
          this.trustScore = Math.max(0, this.trustScore - penalty);
          this.lastStrandedTrustPenaltyByLine.set(t.lineId, this.simTimeSec);
        }
        this.addLog(
          'CONDUCTOR',
          t.lineId,
          t.nextStationId,
          t.trainNumber,
          `${t.trainNumber}車掌より指令、駅間停車が3分を超えました。車内のお客様に不安が広がっています。早期の運転再開または最寄り駅移動をお願いします。`,
        );
        this.pushPopup({
          x: t.mapX,
          y: t.mapY - 18,
          text: '駅間缶詰 3分超',
          tone: 'WARN',
          durationRealSec: 3.0,
        });
      }
    }

    // 駅ホーム混雑シミュレーション
    const crowdRes = this.crowdManager.step(
      dt,
      this.simTimeSec,
      this.period,
      this.network,
      this.stationHeld,
      activeIncidents,
    );
    for (const sid of crowdRes.newlyCriticalStationIds) {
      const st = STATIONS[sid];
      const stName = st ? `${st.nameJa}駅` : sid;
      this.emitAudio('CROWD_WARNING');
      this.appendLog(
        'STATION',
        null,
        sid,
        null,
        `【混雑注意】${stName}ホーム混雑率が80%を超えました。遅延回復・臨時特発を検討してください。`,
        false,
      );
      if (st) {
        this.pushPopup({
          x: st.x,
          y: st.y - 26,
          text: '混雑注意',
          tone: 'WARN',
          durationRealSec: DEFAULT_POPUP_DURATION_REAL_SEC,
        });
      }
    }
    for (const sid of crowdRes.newlyRestrictedStationIds) {
      const st = STATIONS[sid];
      const stName = st ? `${st.nameJa}駅` : sid;
      this.emitAudio('CROWD_WARNING');
      this.appendLog(
        'EMERGENCY',
        null,
        sid,
        null,
        `【入場規制】${stName}ホームが混雑上限に達したため入場規制を実施します！`,
        false,
      );
      this.pushSpeech({
        category: 'EMERGENCY',
        priority: 'EMERGENCY',
        speakerRole: 'EMERGENCY',
        text: `注意。${stName}、ホーム混雑のため入場規制を実施します。`,
      });
      if (st) {
        this.pushPopup({
          x: st.x,
          y: st.y - 26,
          text: '入場規制',
          tone: 'BAD',
          durationRealSec: DEFAULT_POPUP_DURATION_REAL_SEC,
        });
      }
    }
    if (crowdRes.newlyRestrictedStationIds.length > 0) {
      const firstId = crowdRes.newlyRestrictedStationIds[0];
      const stName = STATIONS[firstId]?.nameJa ?? firstId;
      const reason = `入場規制発生：${stName}駅`;
      if (!skipStopReason) skipStopReason = reason;
      if (!autoSlowdownReason) autoSlowdownReason = reason;
    }
    if (crowdRes.trustDrainDelta > 0) {
      this.trustScore = Math.max(0, this.trustScore - crowdRes.trustDrainDelta);
    }

    // 指令要請ミッション進行・期限判定
    const missionRes = this.missionManager.step(
      dt,
      this.simTimeSec,
      this.crowdManager,
      this.trainsById,
      activeIncidents,
      this.network,
    );
    for (const cue of missionRes.audioEvents) {
      this.emitAudio(cue);
    }
    for (const sp of missionRes.speechItems) {
      this.pushSpeech(sp);
    }
    for (const p of missionRes.popups) {
      this.pushPopup(p);
    }
    for (const lg of missionRes.logs) {
      this.appendLog(lg.category, lg.lineId, lg.stationId, null, lg.text, false);
    }
    if (missionRes.newMissions.length > 0) {
      const reason = `新規指令要請：${missionRes.newMissions[0].title}`;
      if (!skipStopReason) skipStopReason = reason;
      if (!autoSlowdownReason) autoSlowdownReason = reason;
    }
    if (missionRes.expiredMissions.length > 0) {
      this.combo = 0;
    }
    if (missionRes.trustDelta !== 0) {
      this.trustScore = Math.max(0, Math.min(100, this.trustScore + missionRes.trustDelta));
    }
    if (missionRes.scoreDelta !== 0) {
      this.scorePoints += missionRes.scoreDelta;
    }

    // 健全運行時の緩やかな信頼度回復
    if (
      crowdRes.crowdedCount === 0 &&
      crowdRes.restrictedCount === 0 &&
      activeIncidents.length === 0 &&
      this.missionManager.getActiveMissions().length === 0
    ) {
      this.trustScore = Math.min(100, this.trustScore + 0.02 * dt);
    }

    // ゲームオーバー判定（シナリオモードで信頼度 0% 到達）
    if (this.mode === 'SCENARIO' && this.trustScore <= 0) {
      this.trustScore = 0;
      this.gameOver = true;
      this.scenarioCompleted = true;
      this.scenarioResult = this.buildScenarioResult(true);
      this.emitAudio('MISSION_FAIL');
      this.appendLog(
        'EMERGENCY',
        this.scenario?.focusLineIds[0] ?? null,
        this.scenario?.focusStationId ?? null,
        null,
        '【業務中断】指令信頼度が 0% に到達したため、総合指令業務は打ち切りとなりました。',
        false,
      );
      this.pushSpeech({
        category: 'EMERGENCY',
        priority: 'EMERGENCY',
        speakerRole: 'EMERGENCY',
        text: '指令信頼度がゼロに達しました。シナリオ失敗です。',
      });
      return {
        autoSlowdownReason,
        skipStopReason: '業務中断（信頼度0%）',
      };
    }

    if (
      this.mode === 'SCENARIO' &&
      this.scenario &&
      this.simTimeSec >= this.scenario.startTimeSec + this.scenario.durationSec
    ) {
      this.completeScenario();
      return {
        autoSlowdownReason,
        skipStopReason: 'シナリオ完了',
      };
    }

    return { autoSlowdownReason, skipStopReason };
  }

  tick(realDeltaSec: number): void {
    if (!Number.isFinite(realDeltaSec) || realDeltaSec <= 0) return;

    const clampedReal = Math.min(realDeltaSec, MAX_REAL_DELTA_SEC);

    // マップ上スコアポップアップは実時間でフェードアウトさせる
    if (this.scorePopups.length > 0) {
      const alive: ScorePopupEvent[] = [];
      for (const popup of this.scorePopups) {
        const nextRem = (this.popupRemainingRealSec.get(popup.id) ?? 0) - clampedReal;
        if (nextRem > 0) {
          this.popupRemainingRealSec.set(popup.id, nextRem);
          alive.push(popup);
        } else {
          this.popupRemainingRealSec.delete(popup.id);
        }
      }
      this.scorePopups = alive;
    }

    if (this.paused || this.scenarioCompleted || this.gameOver) return;

    const simDelta = clampedReal * this.speedMultiplier;
    const rawSubsteps = Math.ceil(simDelta / FIXED_SUBSTEP_SEC);
    const substeps = Math.max(1, Math.min(MAX_SUBSTEPS_PER_TICK, rawSubsteps));
    const dt = simDelta / substeps;

    for (let s = 0; s < substeps; s += 1) {
      const ev = this.stepSubstep(dt);
      if (this.autoSlowdownEnabled && this.speedMultiplier > 2 && ev.autoSlowdownReason) {
        this.speedMultiplier = 1;
        this.autoSlowdownEvent = ev.autoSlowdownReason;
        break;
      }
      if (this.scenarioCompleted || this.gameOver) {
        break;
      }
    }

    // 期限間近（<= 30秒）の指令要請ミッションがあれば約3秒ごとに緊急パルス音を鳴らす
    if (!this.scenarioCompleted && !this.gameOver) {
      const hasUrgentMission = this.missionManager
        .getActiveMissions()
        .some((m) => m.remainingSec > 0 && m.remainingSec <= 30);
      if (hasUrgentMission) {
        this.urgentPulseAccumRealSec += clampedReal;
        if (this.urgentPulseAccumRealSec >= 3.0) {
          this.urgentPulseAccumRealSec = 0;
          this.emitAudio('MISSION_URGENT_PULSE');
        }
      } else {
        this.urgentPulseAccumRealSec = 0;
      }
    }
  }

  /**
   * 次の重要イベント（新規指令要請・新規障害・入場規制・シナリオ終了）まで
   * 固定 0.25s サブステップで早送りし、イベント到達時は 1x 速度へ戻す。
   */
  public skipToNextEvent(maxJumpSec = 360): { jumpedSec: number; reason: string } {
    if (this.scenarioCompleted || this.gameOver) {
      return { jumpedSec: 0, reason: 'シナリオはすでに終了しています。' };
    }

    const safeMax = Number.isFinite(maxJumpSec) ? Math.max(0, maxJumpSec) : 360;
    let jumpedSec = 0;

    while (jumpedSec < safeMax && !this.scenarioCompleted && !this.gameOver) {
      const dt = Math.min(FIXED_SUBSTEP_SEC, safeMax - jumpedSec);
      if (dt <= 0) break;
      const ev = this.stepSubstep(dt);
      jumpedSec += dt;

      if (this.scenarioCompleted || this.gameOver) {
        this.speedMultiplier = 1;
        return {
          jumpedSec: Math.round(jumpedSec),
          reason: this.gameOver ? '業務中断（信頼度0%）' : 'シナリオ完了',
        };
      }
      if (ev.skipStopReason) {
        this.speedMultiplier = 1;
        return {
          jumpedSec: Math.round(jumpedSec),
          reason: ev.skipStopReason,
        };
      }
    }

    return {
      jumpedSec: Math.round(jumpedSec),
      reason: `${Math.round(jumpedSec)}秒進めました（新規イベントなし）。`,
    };
  }

  // --------------------------------------------------------------------------
  // KPI Calculation & Scenario Grading
  // --------------------------------------------------------------------------

  private computeKpi(): KpiSnapshot {
    const active = this.trainsListCache;
    let delayedTrains = 0;
    let heldTrains = 0;
    let faultedTrains = 0;
    let activeOnTime = 0;
    let activeDelaySum = 0;

    for (const t of active) {
      if (t.delaySec >= DELAYED_KPI_THRESHOLD_SEC) delayedTrains += 1;
      if (t.delaySec < ON_TIME_THRESHOLD_SEC) activeOnTime += 1;
      if (t.state === 'HELD' || t.heldByDispatcher) heldTrains += 1;
      if (t.state === 'FAULTED') faultedTrains += 1;
      activeDelaySum += t.delaySec;
    }

    const totalEvaluated = this.completedTrains + active.length;
    const totalOnTime = this.completedOnTimeTrains + activeOnTime;
    const totalDelaySec = this.completedDelaySumSec + activeDelaySum;

    const onTimeRatePct =
      totalEvaluated > 0 ? Math.round((totalOnTime / totalEvaluated) * 1000) / 10 : 100;
    const avgDelayMin =
      totalEvaluated > 0 ? Math.round((totalDelaySec / totalEvaluated / 60) * 10) / 10 : 0;

    const missionStats = this.missionManager.getStats();
    const roundedTrust = Math.round(this.trustScore);

    let crowdedStations = 0;
    let entryRestrictedStations = 0;
    for (const cs of Object.values(this.crowdManager.getStates())) {
      if (cs.crowdPct >= CROWD_THRESHOLDS.BUSY_PCT || cs.level !== 'NORMAL') {
        crowdedStations += 1;
      }
      if (cs.entryRestricted || cs.level === 'RESTRICTED') {
        entryRestrictedStations += 1;
      }
    }

    const rawScore =
      onTimeRatePct * 0.42 +
      Math.max(0, 100 - avgDelayMin * 7) * 0.25 +
      roundedTrust * 0.33 -
      this.safetyViolations * 25 -
      Math.min(15, this.cancelledTrains * 2) -
      missionStats.expired * 8 +
      Math.min(8, missionStats.resolved * 2);
    const reliabilityScore = Math.max(0, Math.min(100, Math.round(rawScore)));

    return {
      onTimeRatePct,
      avgDelayMin,
      activeTrains: active.length,
      delayedTrains,
      heldTrains,
      faultedTrains,
      completedTrains: this.completedTrains,
      cancelledTrains: this.cancelledTrains,
      safetyViolations: this.safetyViolations,
      reliabilityScore,
      activeIncidents: this.incidentManager.getActiveIncidents().length,
      scorePoints: this.scorePoints,
      combo: this.combo,
      maxCombo: this.maxCombo,
      trustScore: roundedTrust,
      missionsResolved: missionStats.resolved,
      missionsExpired: missionStats.expired,
      crowdedStations,
      entryRestrictedStations,
      doorReopenCount: this.doorReopenCount,
    };
  }

  private computeLineSummaries(): LineSummary[] {
    const activeByLine = new Map<LineId, TrainState[]>();
    for (const lid of LINE_ORDER) {
      activeByLine.set(lid, []);
    }
    for (const t of this.trainsListCache) {
      activeByLine.get(t.lineId)?.push(t);
    }

    // 路線別見合わせ区間カウント（重複する方向・閉塞は駅間ペアで集約）
    const suspPairsByLine = new Map<LineId, Set<string>>();
    for (const lid of LINE_ORDER) {
      suspPairsByLine.set(lid, new Set<string>());
    }
    for (const blk of Object.values(this.network.blocks)) {
      if (!blk.suspended || blk.id.startsWith('PLAT:')) continue;
      const pairKey = [blk.fromStationId, blk.toStationId].sort().join('__');
      for (const lid of blk.lineIds) {
        suspPairsByLine.get(lid)?.add(pairKey);
      }
    }

    return LINE_ORDER.map((lineId) => {
      const list = activeByLine.get(lineId) ?? [];
      let delayedCount = 0;
      let heldCount = 0;
      let faultedCount = 0;
      let delaySum = 0;

      for (const t of list) {
        if (t.delaySec >= DELAYED_KPI_THRESHOLD_SEC) delayedCount += 1;
        if (t.state === 'HELD' || t.heldByDispatcher) heldCount += 1;
        if (t.state === 'FAULTED') faultedCount += 1;
        delaySum += t.delaySec;
      }

      return {
        lineId,
        activeCount: list.length,
        delayedCount,
        heldCount,
        faultedCount,
        avgDelayMin: list.length > 0 ? Math.round((delaySum / list.length / 60) * 10) / 10 : 0,
        suspendedSections: suspPairsByLine.get(lineId)?.size ?? 0,
      };
    });
  }

  private buildScenarioResult(failed: boolean): ScenarioResult {
    const kpi = this.computeKpi();
    const incidentsResolved = this.incidentManager.getResolvedCount();
    const missionStats = this.missionManager.getStats();
    const entryRestrictionCount = this.crowdManager.getEntryRestrictionCount();
    const peakCrowdPct = this.crowdManager.getPeakCrowdPct();

    let grade: ScenarioGrade = 'D';
    if (!failed && this.scenario) {
      const grades: readonly ScenarioGrade[] = ['S+', 'S', 'A', 'B', 'C', 'D'];
      for (const g of grades) {
        const th = this.scenario.gradeThresholds[g];
        if (!th) continue;
        const baseOk =
          kpi.reliabilityScore >= th.minScore &&
          kpi.onTimeRatePct >= th.minOnTimePct &&
          kpi.avgDelayMin <= th.maxAvgDelayMin;
        const scorePointsOk =
          th.minScorePoints === undefined || this.scorePoints >= th.minScorePoints;
        const peakCrowdOk =
          th.maxPeakCrowdPct === undefined || peakCrowdPct <= th.maxPeakCrowdPct;
        const expiredOk =
          th.maxExpiredMissions === undefined || missionStats.expired <= th.maxExpiredMissions;
        const entryRestOk =
          th.maxEntryRestrictions === undefined || entryRestrictionCount <= th.maxEntryRestrictions;
        if (baseOk && scorePointsOk && peakCrowdOk && expiredOk && entryRestOk) {
          grade = g;
          break;
        }
      }
      if (
        kpi.safetyViolations > 0 &&
        (grade === 'S+' || grade === 'S' || grade === 'A' || grade === 'B')
      ) {
        grade = 'C';
      }
    }

    const gradeComment: Record<ScenarioGrade, string> = {
      'S+': '伝説級の総合指令長！保安違反ゼロ・混雑抑制・全要請達成の完全なダイヤ統制です。',
      S: '模範的な総合指令判断です。首都圏の過密ダイヤと顧客信頼を高精度で維持しました。',
      A: '優れた指令さばきで障害波及と混雑悪化を最小限に抑え込みました。',
      B: '安定した運行管理で完走しました。さらに早い要請対応と折り返し判断で S 評価が狙えます。',
      C: '一部で遅延や要請失効が発生しましたが、復旧まで運行を維持できました。',
      D: '輸送障害の波及が大きく大幅な遅延・信頼度低下が発生しました。再挑戦をお勧めします。',
    };

    return {
      scenarioId: this.scenario?.id ?? 'unknown',
      grade,
      score: kpi.reliabilityScore,
      onTimeRatePct: kpi.onTimeRatePct,
      avgDelayMin: kpi.avgDelayMin,
      completedTrains: kpi.completedTrains,
      cancelledTrains: kpi.cancelledTrains,
      safetyViolations: kpi.safetyViolations,
      incidentsResolved,
      summaryText: failed
        ? this.fatalViolation
          ? `【重大保安事故・一発アウト】${this.fatalViolation.title}：${this.fatalViolation.detail}`
          : '指令信頼度が 0% に到達し、総合指令業務が打ち切られました。指令要請への迅速な対応と混雑緩和を行って再挑戦してください。'
        : gradeComment[grade],
      failed,
      scorePoints: this.scorePoints,
      maxCombo: this.maxCombo,
      missionsResolved: missionStats.resolved,
      missionsTotal: missionStats.totalTriggered,
      entryRestrictionCount,
      peakCrowdPct,
      fatalViolation: this.fatalViolation,
    };
  }

  private completeScenario(): void {
    if (!this.scenario || this.scenarioCompleted) return;
    this.scenarioCompleted = true;

    const result = this.buildScenarioResult(false);
    this.scenarioResult = result;

    this.addLog(
      'ATOS',
      this.scenario.focusLineIds[0] ?? null,
      this.scenario.focusStationId,
      null,
      `【シナリオ完了】評価 ${result.grade}（スコア ${result.score} / 定時率 ${result.onTimeRatePct}% / 平均遅延 ${result.avgDelayMin}分 / 信頼度 ${Math.round(this.trustScore)}%）`,
    );
    this.emitAudio('ATOS_CHIME');
  }

  // --------------------------------------------------------------------------
  // Audio / Speech Drain, Live Render Frame & UI Snapshot
  // --------------------------------------------------------------------------

  drainAudioEvents(): AudioEvent[] {
    if (this.audioQueue.length === 0) return [];
    const drained = this.audioQueue;
    this.audioQueue = [];
    return drained;
  }

  drainSpeechQueue(): SpeechQueueItem[] {
    if (this.speechQueue.length === 0) return [];
    const drained = this.speechQueue;
    this.speechQueue = [];
    return drained;
  }

  private cloneStationLayoutsForSnapshot(): Record<string, StationLayout> {
    const out: Record<string, StationLayout> = {};
    for (const [stationId, layout] of Object.entries(this.network.stationLayouts)) {
      out[stationId] = {
        ...layout,
        platforms: layout.platforms.map((p) => ({ ...p })),
        turnouts: layout.turnouts.map((t) => ({ ...t })),
        signals: layout.signals.map((s) => ({ ...s })),
        routes: layout.routes.map((r) => ({ ...r })),
      };
    }
    return out;
  }

  getLiveRenderFrame(): LiveRenderFrame {
    return {
      simTimeSec: this.simTimeSec,
      timeOfDayPhase: this.incidentManager.getWeather().timeOfDayPhase,
      weather: this.incidentManager.getWeather(),
      trains: this.trainsListCache,
      blocks: this.network.blocks,
      incidents: this.incidentManager.getIncidents(),
      throughServices: this.throughServices,
      stationHeld: this.stationHeld,
      scopedStationHolds: { ...this.scopedStationHolds },
      stationCrowds: this.crowdManager.getStates(),
      scorePopups: this.scorePopups,
      activeMissions: this.missionManager.getActiveMissions(),
    };
  }

  getSnapshot(): SimulationSnapshot {
    const activeIncidents = this.incidentManager.getActiveIncidents();
    const kpi = this.computeKpi();
    let activeAlertText: string | null = null;
    if (activeIncidents.length > 0) {
      const rank: Record<IncidentState['severity'], number> = {
        CRITICAL: 4,
        HIGH: 3,
        MEDIUM: 2,
        LOW: 1,
      };
      const top = [...activeIncidents].sort((a, b) => rank[b.severity] - rank[a.severity])[0];
      let etaText: string;
      if (top.remainingSec <= 60) {
        etaText = 'まもなく復旧見込み';
      } else {
        const remMin = top.remainingSec / 60;
        const min = Math.max(1, Math.floor(remMin * 0.8));
        const max = Math.max(min + 1, Math.ceil(remMin * 1.25));
        etaText = `残り約${min}〜${max}分見込み`;
      }
      const safetyPrefix =
        top.requiresSafetyClearance && !top.safetyCleared ? '【現場確認中・再開厳禁】' : '';
      const radioPrefix = top.protectionRadioActive ? '【防護無線】' : '';
      activeAlertText = `${safetyPrefix}${radioPrefix}${top.title}（${etaText}）`;
    }

    const depots: DepotSnapshotEntry[] = Object.values(this.network.depots).map((d) => ({
      id: d.def.id,
      nameJa: d.def.nameJa,
      stationId: d.def.stationId,
      supportedLines: [...d.def.supportedLines],
      spareCount: d.spareCount,
      dispatchedCount: d.dispatchedCount,
      cooldownRemainingSec: Math.ceil(d.cooldownRemainingSec),
    }));

    return {
      mode: this.mode,
      scenario: this.scenario,
      scenarioCompleted: this.scenarioCompleted,
      scenarioResult: this.scenarioResult,
      simTimeSec: this.simTimeSec,
      timestampStr: formatClockHHMMSS(this.simTimeSec),
      paused: this.paused,
      speedMultiplier: this.speedMultiplier,
      weather: this.incidentManager.getWeather(),
      kpi,
      lineSummaries: this.computeLineSummaries(),
      trains: this.trainsListCache,
      incidents: this.incidentManager.getIncidents().map((i) => ({ ...i, blockIds: [...i.blockIds] })),
      throughServices: { ...this.throughServices },
      stationHeld: { ...this.stationHeld },
      scopedStationHolds: { ...this.scopedStationHolds },
      depots,
      junctionPriority: { ...this.network.junctionPriority },
      stationLayouts: this.cloneStationLayoutsForSnapshot(),
      blocks: this.network.blocks,
      radioLogs: [...this.radioLogs],
      activeAlertText,
      stationCrowds: { ...this.crowdManager.getStates() },
      missions: this.missionManager.getMissions().map((m) => ({ ...m })),
      scorePopups: this.scorePopups.map((p) => ({ ...p })),
      assistantAdvice: this.missionManager.computeAssistantAdvice(
        this.crowdManager,
        activeIncidents,
        kpi,
      ),
      gameOver: this.gameOver,
      fatalViolation: this.fatalViolation,
    };
  }

  getPeriod(): TimePeriod {
    return this.period;
  }

  getSectionKeys(): SectionKeyEntry[] {
    return this.network.sectionKeys;
  }

  getNetwork(): TrackNetwork {
    return this.network;
  }

  // --------------------------------------------------------------------------
  // Station Departure Board (LED Display)
  // --------------------------------------------------------------------------

  getStationDepartures(stationId: string): StationDepartureEntry[] {
    const layout = this.network.stationLayouts[stationId];
    if (!layout) return [];

    type SortableEntry = StationDepartureEntry & { estDepSec: number };
    const byPlatform = new Map<string, SortableEntry[]>();
    const seenTrainIds = new Set<string>();
    const isStHeld = Boolean(this.stationHeld[stationId]);

    const findDisplayPlatform = (
      lineId: LineId,
      direction: DirectionId,
      preferredId?: string | null,
    ) => {
      if (preferredId) {
        const pref = layout.platforms.find((p) => p.id === preferredId);
        if (pref) return pref;
      }
      return (
        layout.platforms.find(
          (p) => p.lineIds.includes(lineId) && p.directions.includes(direction) && p.isThroughTrack,
        ) ??
        layout.platforms.find((p) => p.lineIds.includes(lineId) && p.directions.includes(direction)) ??
        layout.platforms.find((p) => p.lineIds.includes(lineId)) ??
        layout.platforms[0]
      );
    };

    const pushEntry = (entry: SortableEntry): void => {
      if (seenTrainIds.has(entry.trainId)) return;
      seenTrainIds.add(entry.trainId);
      const list = byPlatform.get(entry.platformId) ?? [];
      list.push(entry);
      byPlatform.set(entry.platformId, list);
    };

    // 1. 運行中列車（停車中・接近中・前方停車予定）
    for (const train of this.trainsListCache) {
      const idx = train.routeStations.indexOf(stationId, Math.max(0, train.routeStationIndex));
      if (idx === -1) continue;
      const stop = train.stops[idx];
      if (stop?.pass && train.shortTurnStationId !== stationId) continue;

      const isHere = train.currentStationId === stationId;
      const isNext = idx === train.routeStationIndex + 1 || (idx === train.routeStationIndex && isHere);
      const plat = findDisplayPlatform(
        train.lineId,
        train.direction,
        isHere ? train.assignedPlatformId : stop?.preferredPlatformId ?? (isNext ? train.assignedPlatformId : null),
      );
      if (!plat) continue;

      const baseDepSec = stop
        ? train.scheduledDepartureSec + stop.departureOffsetSec
        : this.simTimeSec + 60;
      const estDepSec = isHere ? this.simTimeSec + train.dwellRemainingSec : baseDepSec + train.delaySec;

      let status: DepartureStatus;
      if (train.state === 'FAULTED' || train.state === 'HELD' || train.heldByDispatcher || isStHeld || plat.held) {
        status = 'HELD';
      } else if (isHere) {
        status = train.dwellRemainingSec <= 6 ? 'DEPARTING' : 'BOARDING';
      } else if (isNext && idx === train.routeStationIndex + 1) {
        status = 'APPROACHING';
      } else if (train.delaySec >= DELAYED_KPI_THRESHOLD_SEC) {
        status = 'DELAYED';
      } else {
        status = 'ON_TIME';
      }

      pushEntry({
        platformId: plat.id,
        platformLabel: plat.label,
        lineId: train.lineId,
        trainId: train.id,
        trainNumber: train.trainNumber,
        trainType: train.trainType,
        destinationName: train.destinationName,
        scheduledTimeStr: formatClockHHMM(baseDepSec),
        delayMin: Math.floor(train.delaySec / 60),
        carCount: train.carCount,
        status,
        estDepSec,
      });
    }

    // 2. 近未来の投入予定列車（scheduledQueue）
    const horizonSec = this.simTimeSec + 3600;
    for (const sched of this.scheduledQueue) {
      if (sched.departureTimeSec > horizonSec) break;
      const startIdx = sched.startStationIndex ?? 0;
      const idx = sched.routeStations.indexOf(stationId, startIdx);
      if (idx === -1) continue;
      const stop = sched.stops[idx];
      if (stop?.pass) continue;

      const schedDepSec = sched.departureTimeSec + (stop?.departureOffsetSec ?? 0);
      if (schedDepSec < this.simTimeSec - 30) continue;

      const plat = findDisplayPlatform(sched.lineId, sched.direction, stop?.preferredPlatformId);
      if (!plat) continue;

      const stock = ROLLING_STOCK[sched.rollingStockId];
      pushEntry({
        platformId: plat.id,
        platformLabel: plat.label,
        lineId: sched.lineId,
        trainId: sched.id,
        trainNumber: sched.trainNumber,
        trainType:
          this.throughServices.KEIHIN_RAPID_SUSPEND && sched.lineId === 'JK' && sched.trainType === 'RAPID'
            ? 'LOCAL'
            : sched.trainType,
        destinationName: sched.destinationName,
        scheduledTimeStr: formatClockHHMM(schedDepSec),
        delayMin: 0,
        carCount: stock?.carCount ?? 10,
        status: sched.cancelled ? 'CANCELLED' : 'ON_TIME',
        estDepSec: schedDepSec,
      });
    }

    // 3. 運休直後の列車表示（任意・最新のみ）
    for (const train of Object.values(this.trainsById)) {
      if (train.state !== 'CANCELLED') continue;
      const idx = train.routeStations.indexOf(stationId, Math.max(0, train.routeStationIndex));
      if (idx === -1) continue;
      const stop = train.stops[idx];
      const baseDepSec = stop ? train.scheduledDepartureSec + stop.departureOffsetSec : train.scheduledDepartureSec;
      if (baseDepSec < this.simTimeSec - 120 || baseDepSec > this.simTimeSec + 1800) continue;
      const plat = findDisplayPlatform(train.lineId, train.direction, stop?.preferredPlatformId);
      if (!plat) continue;
      pushEntry({
        platformId: plat.id,
        platformLabel: plat.label,
        lineId: train.lineId,
        trainId: train.id,
        trainNumber: train.trainNumber,
        trainType: train.trainType,
        destinationName: train.destinationName,
        scheduledTimeStr: formatClockHHMM(baseDepSec),
        delayMin: 0,
        carCount: train.carCount,
        status: 'CANCELLED',
        estDepSec: baseDepSec,
      });
    }

    // 4. 番線順・発車予定時刻順（各番線最大 4 本）で返却
    const results: StationDepartureEntry[] = [];
    for (const plat of layout.platforms) {
      const list = byPlatform.get(plat.id);
      if (!list || list.length === 0) continue;
      list.sort((a, b) => a.estDepSec - b.estDepSec);
      for (const item of list.slice(0, 4)) {
        const { estDepSec: _unused, ...clean } = item;
        void _unused;
        results.push(clean);
      }
    }

    return results;
  }
}
