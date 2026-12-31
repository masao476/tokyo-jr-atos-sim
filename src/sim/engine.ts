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
  DiagramPoint,
  DirectionId,
  DispatchCommand,
  DispatchResult,
  EndlessConfig,
  FatalSafetyViolation,
  FreeModeConfig,
  IncidentState,
  KpiSnapshot,
  LightingOverride,
  LineDiagramSnapshot,
  LineId,
  LineSummary,
  LiveRenderFrame,
  ManualIncidentInput,
  RadioCategory,
  RadioLogEntry,
  RandomIncidentConfig,
  RecoveryWaveEvent,
  ScenarioDef,
  ScenarioGrade,
  ScenarioResult,
  ScheduledTrain,
  ScorePopupEvent,
  SectionKeyEntry,
  ShiftCausalEvent,
  ShiftCausalEventKind,
  ShiftCausalReport,
  ShiftKind,
  ShiftTimelineSample,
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
import { buildLineDiagramSnapshot, computeTrainLinePosIdx } from './diagram';
import { CrowdManager, CROWD_THRESHOLDS } from './crowding';
import {
  DEFAULT_THROUGH_SERVICES,
  executeDispatchCommand,
} from './dispatch';
import { IncidentManager } from './incidents';
import {
  platformSupportsLineDir,
  releaseAllRoutesForTrain,
  selectBestPlatformForTrain,
} from './interlocking';
import { MissionManager, type MissionResolveResult } from './missions';
import {
  occupyBlockExclusive,
  recomputeTrainCoordinates,
  stepTrainPhysics,
  type PhysicsEvent,
} from './physics';
import {
  buildDailyScenario,
  createSeededRng,
  DEFAULT_RANDOM_INCIDENT_CONFIG,
  generateRandomIncidentInput,
  RANDOM_FREQUENCY_META,
  sampleNextRandomIntervalSec,
} from './randomIncidents';
import {
  evaluateFatalSafetyViolation,
  isTrainStoppedBySafetyIncident,
  type SafetyEvalContext,
} from './safety';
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

  private mode: 'SCENARIO' | 'FREE' | 'ENDLESS' = 'SCENARIO';
  private shiftKind: ShiftKind = 'SCENARIO';
  private shiftStartSimSec = 28800;
  private period: TimePeriod = 'MORNING_RUSH';
  private scenario: ScenarioDef | null = null;
  private scenarioCompleted = false;
  private scenarioResult: ScenarioResult | null = null;

  // Phase 3: ランダム障害ジェネレータ・エンドレス進行状態
  private randomIncidentConfig: RandomIncidentConfig = { ...DEFAULT_RANDOM_INCIDENT_CONFIG };
  private randomRng: () => number = Math.random;
  private nextRandomIncidentAtSec: number | null = null;
  private randomIncidentsTriggered = 0;
  private lastRandomIncidentTitle: string | null = null;
  private endlessThreatLevel = 1;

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

  // Phase 1: 予備編成循環・能動ディスパッチ評価・回復ウェーブ・全復旧検知
  private pendingSpareReturns: Array<{ depotId: DepotId; readyAtSec: number }> = [];
  private recoveryWaves: RecoveryWaveEvent[] = [];
  private waveRemainingRealSec = new Map<string, number>();
  private waveSeq = 1;
  private prevActiveIncidentCount = 0;
  private lastSmoothOpsAwardSec = 0;
  private lastProactiveBonusByKey = new Map<string, number>();

  // Phase 2: 2段階決着カウント・ミニダイヤ履歴・因果タイムラインレポート
  private stationPassCounts = new Map<string, number>();
  private stationExtraArrivalCounts = new Map<string, number>();
  private trainHistory = new Map<string, DiagramPoint[]>();
  private lastDiagramSampleSec = -Infinity;
  private timelineSamples: ShiftTimelineSample[] = [];
  private causalEvents: ShiftCausalEvent[] = [];
  private lastTimelineSampleSec = -Infinity;
  private causalEventSeq = 1;
  private lastKeyDispatchCausalSecByType = new Map<string, number>();
  private prevActiveIncidentsById = new Map<string, IncidentState>();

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
    tone?: RadioLogEntry['tone'],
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
      tone,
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

  private pushRecoveryWave(
    x: number,
    y: number,
    color: string,
    label?: string,
    durationRealSec = 1.8,
  ): void {
    const entry: RecoveryWaveEvent = {
      id: `wave-${this.waveSeq++}`,
      x,
      y,
      color,
      label,
      createdAtSimSec: this.simTimeSec,
      durationRealSec: Math.max(0.8, durationRealSec),
    };
    this.recoveryWaves.push(entry);
    this.waveRemainingRealSec.set(entry.id, entry.durationRealSec);
    while (this.recoveryWaves.length > 20) {
      const dropped = this.recoveryWaves.shift();
      if (dropped) {
        this.waveRemainingRealSec.delete(dropped.id);
      }
    }
  }

  private scheduleSpareReturn(train: TrainState): void {
    if (!train.isExtra || !train.sourceDepotId) return;
    const depotId = train.sourceDepotId;
    train.sourceDepotId = null;
    this.pendingSpareReturns.push({
      depotId,
      readyAtSec: this.simTimeSec + 120,
    });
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
    this.shiftStartSimSec = startTimeSec;
    this.period = period;
    this.paused = false;
    this.scenarioCompleted = false;
    this.scenarioResult = null;
    this.randomIncidentConfig = { ...DEFAULT_RANDOM_INCIDENT_CONFIG };
    this.randomRng = Math.random;
    this.nextRandomIncidentAtSec = null;
    this.randomIncidentsTriggered = 0;
    this.lastRandomIncidentTitle = null;
    this.endlessThreatLevel = 1;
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
    this.pendingSpareReturns = [];
    this.recoveryWaves = [];
    this.waveRemainingRealSec.clear();
    this.waveSeq = 1;
    this.prevActiveIncidentCount = 0;
    this.lastSmoothOpsAwardSec = startTimeSec;
    this.lastProactiveBonusByKey.clear();
    this.stationPassCounts.clear();
    this.stationExtraArrivalCounts.clear();
    this.trainHistory.clear();
    this.lastDiagramSampleSec = -Infinity;
    this.timelineSamples = [];
    this.causalEvents = [];
    this.lastTimelineSampleSec = -Infinity;
    this.causalEventSeq = 1;
    this.lastKeyDispatchCausalSecByType.clear();
    this.prevActiveIncidentsById.clear();
    this.logSeq = 1;
    this.extraSeq = 1;
    this.turnbackSeq = 1;
    this.speechSeq = 1;
    this.popupSeq = 1;
  }

  private getSettlementCtx() {
    return {
      stationPassCounts: this.stationPassCounts,
      stationExtraArrivalCounts: this.stationExtraArrivalCounts,
      safetyViolations: this.safetyViolations,
    };
  }

  private recordCausalEvent(
    kind: ShiftCausalEventKind,
    tone: ShiftCausalEvent['tone'],
    title: string,
    detail: string,
    opts?: { lineId?: LineId | null; stationId?: string | null; impactTag?: string },
  ): void {
    const id = `cev-${this.causalEventSeq}`;
    this.causalEventSeq += 1;
    this.causalEvents.push({
      id,
      simTimeSec: this.simTimeSec,
      timestampStr: formatClockHHMMSS(this.simTimeSec),
      kind,
      tone,
      title,
      detail,
      lineId: opts?.lineId ?? null,
      stationId: opts?.stationId ?? null,
      impactTag: opts?.impactTag,
    });
    if (this.causalEvents.length > 80) {
      this.causalEvents.splice(0, this.causalEvents.length - 80);
    }
  }

  private sampleDiagramHistory(force = false): void {
    if (!force && this.simTimeSec - this.lastDiagramSampleSec < 10) return;
    this.lastDiagramSampleSec = this.simTimeSec;
    const cutoff = this.simTimeSec - 1500;
    const activeIds = new Set<string>();
    for (const tr of this.trainsListCache) {
      activeIds.add(tr.id);
      const posIdx = computeTrainLinePosIdx(tr, tr.lineId, this.network.blocks);
      if (posIdx === null) continue;
      let hist = this.trainHistory.get(tr.id);
      if (!hist) {
        hist = [];
        this.trainHistory.set(tr.id, hist);
      }
      hist.push({
        simTimeSec: this.simTimeSec,
        posIdx,
        held: tr.state === 'HELD' || tr.heldByDispatcher || tr.state === 'FAULTED',
        delayed: tr.delaySec >= 180,
      });
      while (hist.length > 0 && hist[0].simTimeSec < cutoff) {
        hist.shift();
      }
    }
    for (const tid of this.trainHistory.keys()) {
      if (!activeIds.has(tid)) {
        const hist = this.trainHistory.get(tid);
        if (!hist || hist.length === 0 || hist[hist.length - 1].simTimeSec < cutoff) {
          this.trainHistory.delete(tid);
        }
      }
    }
  }

  private sampleTimeline(force = false): void {
    if (!force && this.simTimeSec - this.lastTimelineSampleSec < 30) return;
    this.lastTimelineSampleSec = this.simTimeSec;
    const kpi = this.computeKpi();
    let peakActiveCrowdPct = 0;
    for (const cs of Object.values(this.crowdManager.getStates())) {
      if (cs.crowdPct > peakActiveCrowdPct) peakActiveCrowdPct = cs.crowdPct;
    }
    this.timelineSamples.push({
      simTimeSec: this.simTimeSec,
      timestampStr: formatClockHHMMSS(this.simTimeSec),
      onTimeRatePct: kpi.onTimeRatePct,
      avgDelayMin: kpi.avgDelayMin,
      trustScore: kpi.trustScore,
      peakActiveCrowdPct: Math.round(peakActiveCrowdPct),
      activeIncidentCount: kpi.activeIncidents,
      scorePoints: kpi.scorePoints,
    });
    if (this.timelineSamples.length > 160) {
      this.timelineSamples.splice(0, this.timelineSamples.length - 160);
    }
  }

  // --------------------------------------------------------------------------
  // Scenario & Free Mode Loaders
  // --------------------------------------------------------------------------

  private loadScenarioDef(sc: ScenarioDef, kind: 'SCENARIO' | 'DAILY'): void {
    this.mode = 'SCENARIO';
    this.shiftKind = kind;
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
      this.scopedStationHolds,
    );
    this.sampleDiagramHistory(true);
    this.sampleTimeline(true);

    this.addLog(
      'ATOS',
      sc.focusLineIds[0] ?? null,
      sc.focusStationId,
      null,
      kind === 'DAILY'
        ? `【デイリー開始】${sc.code} ${sc.title}（${sc.subtitle}）を開始しました。現在 ${this.trainsListCache.length} 編成が管内で稼働中です。`
        : `【業務開始】${sc.title} を開始しました。現在 ${this.trainsListCache.length} 編成が管内で稼働中です。`,
    );
  }

  loadScenario(scenarioId: string): void {
    const sc = getScenarioById(scenarioId) ?? SCENARIOS[0];
    if (!sc) return;
    this.loadScenarioDef(sc, 'SCENARIO');
  }

  loadDailyShift(dateKey?: string): ScenarioDef {
    const sc = buildDailyScenario(dateKey);
    this.loadScenarioDef(sc, 'DAILY');
    return sc;
  }

  loadEndlessMode(config: EndlessConfig): void {
    const startSec = PERIOD_START_SEC[config.period] ?? 28800;
    this.mode = 'ENDLESS';
    this.shiftKind = 'ENDLESS';
    this.scenario = null;
    this.resetCommonState(startSec, config.period, true);
    this.speedMultiplier = 1;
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
      this.scopedStationHolds,
    );

    const effRandom: RandomIncidentConfig =
      config.randomIncidents.frequency === 'OFF'
        ? { ...config.randomIncidents, frequency: 'MEDIUM' }
        : config.randomIncidents;
    this.setRandomIncidentConfig(effRandom);
    if (this.nextRandomIncidentAtSec !== null) {
      // エンドレス開始直後の手応えとして最初の1件を45〜75秒後に設定
      this.nextRandomIncidentAtSec = this.simTimeSec + Math.round(45 + this.randomRng() * 30);
    }

    this.sampleDiagramHistory(true);
    this.sampleTimeline(true);

    this.addLog(
      'ATOS',
      null,
      'tokyo',
      null,
      `【エンドレス勤務開始】全11路線 ${this.trainsListCache.length} 編成・ランダム障害（${RANDOM_FREQUENCY_META[effRandom.frequency].shortLabel} / 影響:${effRandom.impact}）で耐久運行管理を開始しました。`,
    );
  }

  finishEndlessShift(): ScenarioResult | null {
    if (this.scenarioCompleted || this.gameOver) return this.scenarioResult;
    if (this.mode !== 'ENDLESS' && this.mode !== 'FREE') return null;
    this.scenarioCompleted = true;
    const result = this.buildScenarioResult(false);
    this.scenarioResult = result;
    this.addLog(
      'ATOS',
      null,
      'tokyo',
      null,
      `【勤務交代・業務終了】評価 ${result.grade}（生存 ${Math.floor((result.elapsedSec ?? 0) / 60)}分 / 負荷Lv.${result.endlessThreatLevel ?? 1} / 解消障害 ${result.incidentsResolved}件）`,
    );
    this.emitAudio('ATOS_CHIME');
    return result;
  }

  loadFreeMode(config: FreeModeConfig): void {
    const startSec = PERIOD_START_SEC[config.period] ?? 28800;
    this.mode = 'FREE';
    this.shiftKind = 'FREE';
    this.scenario = null;
    this.resetCommonState(startSec, config.period, false);
    this.speedMultiplier = 1;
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

    if (config.randomIncidents) {
      this.setRandomIncidentConfig(config.randomIncidents);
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
      this.scopedStationHolds,
    );
    this.sampleDiagramHistory(true);
    this.sampleTimeline(true);

    this.addLog(
      'ATOS',
      null,
      'tokyo',
      null,
      `【フリーモード起動】全11路線 ${this.trainsListCache.length} 編成で運行管理を開始しました。`,
    );
  }

  setRandomIncidentConfig(config: RandomIncidentConfig): void {
    this.randomIncidentConfig = {
      frequency: config.frequency,
      impact: config.impact,
      lineScope: config.lineScope,
      ...(config.seed !== undefined ? { seed: config.seed } : {}),
    };
    if (config.seed !== undefined) {
      this.randomRng = createSeededRng(config.seed);
    }
    if (config.frequency === 'OFF') {
      this.nextRandomIncidentAtSec = null;
      return;
    }
    const interval = sampleNextRandomIntervalSec(
      config.frequency,
      this.randomRng,
      this.mode === 'ENDLESS' ? this.endlessThreatLevel : 1,
    );
    this.nextRandomIncidentAtSec = interval !== null ? this.simTimeSec + interval : null;
  }

  triggerRandomIncidentNow(): DispatchResult {
    const spec = generateRandomIncidentInput({
      config: this.randomIncidentConfig,
      activeIncidents: this.incidentManager.getActiveIncidents(),
      rng: this.randomRng,
      threatLevel: this.mode === 'ENDLESS' ? this.endlessThreatLevel : 1,
    });
    const res = this.triggerManualIncident(spec);
    this.randomIncidentsTriggered += 1;
    this.lastRandomIncidentTitle = spec.titleOverride ?? res.message;
    this.recordCausalEvent(
      'INCIDENT_START',
      spec.severityOverride === 'CRITICAL' || spec.severityOverride === 'HIGH' ? 'BAD' : 'WARN',
      `ランダム障害: ${this.lastRandomIncidentTitle}`,
      spec.descriptionOverride ?? '手動実行によりランダム障害を投入しました。',
      { lineId: spec.lineId, stationId: spec.stationId, impactTag: spec.severityOverride ?? 'MEDIUM' },
    );
    if (this.randomIncidentConfig.frequency !== 'OFF') {
      const interval = sampleNextRandomIntervalSec(
        this.randomIncidentConfig.frequency,
        this.randomRng,
        this.mode === 'ENDLESS' ? this.endlessThreatLevel : 1,
      );
      this.nextRandomIncidentAtSec = interval !== null ? this.simTimeSec + interval : null;
    }
    return res;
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
      this.scopedStationHolds,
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
      this.scopedStationHolds,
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

  private getSafetyContext(): SafetyEvalContext {
    return {
      network: this.network,
      trainsById: this.trainsById,
      incidents: this.incidentManager.getActiveIncidents(),
      weather: this.incidentManager.getWeather(),
    };
  }

  private dispatchInternal(cmd: DispatchCommand): DispatchResult {
    const result = executeDispatchCommand(cmd, {
      network: this.network,
      trainsById: this.trainsById,
      stationHeld: this.stationHeld,
      scopedStationHolds: this.scopedStationHolds,
      throughServices: this.throughServices,
      simTimeSec: this.simTimeSec,
      period: this.period,
      activeIncidents: this.incidentManager.getActiveIncidents(),
      addLog: this.addLog,
      emitAudio: this.emitAudio,
      spawnExtraTrain: (depotId, lineId, direction, trainType) =>
        this.spawnExtraTrain(depotId, lineId, direction, trainType),
      executeTurnbackNow: (train) => this.executeTurnback(train),
      resolveSectionIncidents: (lineId, fromStationId, toStationId, direction) => {
        this.incidentManager.resolveSectionIncidents(
          lineId,
          fromStationId,
          toStationId,
          this.network,
          this.trainsById,
          { addLog: this.addLog, emitAudio: this.emitAudio },
          direction,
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
      this.scopedStationHolds,
    );
    return result;
  }

  private checkFatalSafetyViolation(cmd: DispatchCommand): FatalSafetyViolation | null {
    return evaluateFatalSafetyViolation(cmd, this.getSafetyContext());
  }

  dispatch(cmd: DispatchCommand): DispatchResult {
    if (this.gameOver || this.scenarioCompleted) {
      return {
        ok: false,
        code: 'SIMULATION_ENDED',
        message: '業務は既に終了しています。リスタートまたは別シナリオを選択してください。',
        soundCue: 'BLOCK_REJECT',
      };
    }

    const violation = this.checkFatalSafetyViolation(cmd);
    if (violation) {
      this.fatalViolation = violation;
      this.gameOver = true;
      this.scenarioCompleted = true;
      this.safetyViolations += 1;
      this.trustScore = 0;
      this.recordCausalEvent(
        'FATAL_VIOLATION',
        'BAD',
        `重大保安事故: ${violation.title}`,
        violation.detail,
        { lineId: violation.lineId ?? null, stationId: violation.stationId ?? null, impactTag: '即業務停止' },
      );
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

    if (cmd.type === 'CANCEL_TRAIN') {
      const tr = this.trainsById[cmd.trainId];
      if (tr) this.scheduleSpareReturn(tr);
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
    } else if (cmd.type === 'RESUME_STATION') {
      const st = STATIONS[cmd.stationId];
      if (st) {
        this.pushRecoveryWave(st.x, st.y, '#10B981', '抑止解除');
        this.emitAudio('RECOVERY_CHIME');
      }
    } else if (cmd.type === 'RESUME_SECTION') {
      const a = STATIONS[cmd.fromStationId];
      const b = STATIONS[cmd.toStationId];
      if (a && b) {
        this.pushRecoveryWave((a.x + b.x) / 2, (a.y + b.y) / 2, '#10B981', '区間再開');
        this.emitAudio('RECOVERY_CHIME');
      }
    } else if (cmd.type === 'RESUME_TRAIN') {
      const tr = this.trainsById[cmd.trainId];
      if (tr) {
        this.pushRecoveryWave(tr.mapX, tr.mapY, '#34D399', '運転再開', 1.4);
        this.emitAudio('RECOVERY_CHIME');
      }
    }

    const keyDispatchTypes = new Set<DispatchCommand['type']>([
      'SHORT_TURN',
      'DISPATCH_EXTRA',
      'SET_THROUGH_SERVICE',
      'SUSPEND_SECTION',
      'RESUME_SECTION',
      'SET_TSR',
      'SET_JUNCTION_PRIORITY',
    ]);
    if (keyDispatchTypes.has(cmd.type)) {
      const keyThrottle = `${cmd.type}:${'stationId' in cmd ? cmd.stationId ?? '' : 'lineId' in cmd ? cmd.lineId ?? '' : ''}`;
      const lastSec = this.lastKeyDispatchCausalSecByType.get(keyThrottle) ?? -Infinity;
      if (this.simTimeSec - lastSec >= 15) {
        this.lastKeyDispatchCausalSecByType.set(keyThrottle, this.simTimeSec);
        const labelMap: Partial<Record<DispatchCommand['type'], string>> = {
          SHORT_TURN: '途中打切り折返し手配',
          DISPATCH_EXTRA: '臨時特発出区',
          SET_THROUGH_SERVICE: '直通運転・系統切替',
          SUSPEND_SECTION: '区間運転見合わせ',
          RESUME_SECTION: '区間運転再開',
          SET_TSR: cmd.type === 'SET_TSR' && cmd.speedKmh === null ? '徐行規制(TSR)解除' : '徐行規制(TSR)設定',
          SET_JUNCTION_PRIORITY: '平面交差優先切替',
        };
        this.recordCausalEvent(
          'DISPATCH_KEY',
          'INFO',
          labelMap[cmd.type] ?? '重要指令実行',
          result.message,
          {
            lineId: 'lineId' in cmd ? (cmd.lineId ?? null) : null,
            stationId:
              'stationId' in cmd
                ? (cmd.stationId ?? null)
                : 'turnStationId' in cmd
                  ? cmd.turnStationId
                  : 'fromStationId' in cmd
                    ? cmd.fromStationId
                    : null,
          },
        );
      }
    }

    const mRes = this.missionManager.onManualDispatch(
      cmd,
      result,
      this.simTimeSec,
      this.combo,
      this.trainsById,
      this.crowdManager,
      this.getSettlementCtx(),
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
      this.recordCausalEvent(
        'MISSION_RESOLVED',
        'GOOD',
        '手動指令で要請解決',
        mRes.message,
        { lineId, stationId, impactTag: `+${mRes.scoreDelta}pt` },
      );
      return {
        ok: true,
        code: mRes.code,
        message: `${result.message} / ${mRes.message}`,
        soundCue: mRes.audioCue,
      };
    }

    // Phase 1: ミッション外での先回り運転整理・混雑緩和操作にリアルタイム加点
    this.awardProactiveDispatchBonus(cmd);

    return result;
  }

  private awardProactiveDispatchBonus(cmd: DispatchCommand): void {
    const canAward = (key: string, cooldownSec: number): boolean => {
      const last = this.lastProactiveBonusByKey.get(key) ?? -Infinity;
      if (this.simTimeSec - last < cooldownSec) return false;
      this.lastProactiveBonusByKey.set(key, this.simTimeSec);
      return true;
    };

    if (cmd.type === 'SHORT_TURN') {
      const tr = this.trainsById[cmd.trainId];
      if (!tr) return;
      const hasLineSuspension = Object.values(this.network.blocks).some(
        (b) => b.suspended && b.lineIds.includes(tr.lineId),
      );
      if (hasLineSuspension && canAward(`shortTurn:${cmd.trainId}`, 120)) {
        const st = STATIONS[cmd.turnStationId];
        this.scorePoints += 80;
        this.pushPopup({
          x: st?.x ?? tr.mapX,
          y: (st?.y ?? tr.mapY) - 24,
          text: '+80 先回り折返',
          tone: 'GOOD',
          durationRealSec: 2.6,
        });
        if (st) this.pushRecoveryWave(st.x, st.y, '#38BDF8', '先回り折返', 1.6);
      }
      return;
    }

    if (cmd.type === 'CHANGE_PLATFORM' || cmd.type === 'SET_OVERTAKE') {
      const tr = this.trainsById[cmd.trainId];
      if (!tr) return;
      const stId = cmd.type === 'CHANGE_PLATFORM' ? cmd.stationId : tr.currentStationId ?? tr.nextStationId;
      const stCrowd = stId ? this.crowdManager.getState(stId)?.crowdPct ?? 0 : 0;
      if ((tr.delaySec >= 60 || stCrowd >= 55) && canAward(`proactive:${cmd.type}:${cmd.trainId}`, 120)) {
        const st = stId ? STATIONS[stId] : undefined;
        const label = cmd.type === 'CHANGE_PLATFORM' ? '番線整理' : '優等待避';
        this.scorePoints += 60;
        this.pushPopup({
          x: st?.x ?? tr.mapX,
          y: (st?.y ?? tr.mapY) - 24,
          text: `+60 ${label}`,
          tone: 'GOOD',
          durationRealSec: 2.4,
        });
      }
      return;
    }

    if (cmd.type === 'DISPATCH_EXTRA') {
      const lineStations = LINES[cmd.lineId]?.stations ?? [];
      const hasBusyStation = lineStations.some(
        (sid) => (this.crowdManager.getState(sid)?.crowdPct ?? 0) >= 55,
      );
      if (hasBusyStation && canAward(`extra:${cmd.lineId}`, 90)) {
        const depot = this.network.depots[cmd.depotId];
        const st = depot ? STATIONS[depot.def.stationId] : undefined;
        this.scorePoints += 70;
        if (st) {
          this.pushPopup({
            x: st.x,
            y: st.y - 24,
            text: '+70 先行増発',
            tone: 'GOOD',
            durationRealSec: 2.5,
          });
          this.pushRecoveryWave(st.x, st.y, '#10B981', '先行増発', 1.6);
        }
      }
    }
  }

  resolveMissionChoice(missionId: string, choiceId: string): DispatchResult {
    if (this.gameOver || this.scenarioCompleted) {
      return {
        ok: false,
        code: 'SIMULATION_ENDED',
        message: '業務は既に終了しています。リスタートまたは別シナリオを選択してください。',
        soundCue: 'BLOCK_REJECT',
      };
    }

    const mission = this.missionManager.getMissions().find((m) => m.id === missionId);
    const mRes = this.missionManager.resolveChoice(
      missionId,
      choiceId,
      this.simTimeSec,
      this.combo,
      (cmd) => this.dispatchInternal(cmd),
      this.network,
      this.crowdManager,
      this.getSettlementCtx(),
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

    // 無料案「係員増員・整理誘導」の実コスト：対象駅に停車中列車の停車時間 +8秒
    if (choiceId === 'crowd-guidance' && mission?.stationId) {
      for (const tr of this.trainsListCache) {
        if (tr.state === 'STOPPED_STATION' && tr.currentStationId === mission.stationId) {
          tr.dwellRemainingSec += 8;
        }
      }
    }

    if (mission?.stationId) {
      const st = STATIONS[mission.stationId];
      if (st) {
        this.pushRecoveryWave(st.x, st.y, '#10B981', '指令解決', 1.8);
      }
    }

    this.applyMissionOutcome(mRes, mission?.lineId ?? null, mission?.stationId ?? null);
    this.recordCausalEvent(
      'MISSION_RESOLVED',
      mRes.trustDelta < 0 ? 'WARN' : 'GOOD',
      `要請対応: ${mission?.title ?? '指令要請'}`,
      mRes.message,
      {
        lineId: mission?.lineId ?? null,
        stationId: mission?.stationId ?? null,
        impactTag: `+${mRes.scoreDelta}pt / 信頼${mRes.trustDelta >= 0 ? '+' : ''}${mRes.trustDelta}`,
      },
    );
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

    // 御茶ノ水緊急渡り線運用時（JC支障区間手前の列車を御茶ノ水打切り）
    if (this.throughServices.OCHANOMIZU_CROSSOVER && sched.lineId === 'JC') {
      const startIdx = sched.startStationIndex ?? 0;
      const ocIdx = sched.routeStations.indexOf('ochanomizu', startIdx);
      if (ocIdx > startIdx) {
        const westBlocked = getSegmentBlocks(this.network, 'JC', 'ochanomizu', 'yotsuya', 'DOWN').some(
          (b) => b.suspended,
        );
        const eastBlocked = getSegmentBlocks(this.network, 'JC', 'kanda', 'ochanomizu', 'UP').some(
          (b) => b.suspended,
        );
        if ((westBlocked && sched.direction === 'DOWN') || (eastBlocked && sched.direction === 'UP')) {
          shortTurnStationId = 'ochanomizu';
          destinationName = '御茶ノ水（緊急振替）';
        }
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

    const rawType: TrainType = trainType ?? (lineId === 'JC' || lineId === 'JO' || lineId === 'JJ' ? 'RAPID' : 'LOCAL');
    const chosenType: TrainType =
      this.throughServices.KEIHIN_RAPID_SUSPEND && lineId === 'JK' && rawType === 'RAPID'
        ? 'LOCAL'
        : rawType;
    const stockId =
      chosenType === 'LIMITED_EXPRESS' && line.expressRollingStockId
        ? line.expressRollingStockId
        : line.defaultRollingStockId;
    const stock = ROLLING_STOCK[stockId];
    const seq = this.extraSeq;
    const suffix = TRAIN_NUMBER_SUFFIX[lineId]?.[direction] ?? 'A';
    const trainNumber = `90${String(seq % 100).padStart(2, '0')}${suffix}`;
    const trainId = `extra-${depotId}-${lineId}-${seq}`;

    const baseStops = buildSimpleStops(lineId, routeStations, chosenType, stockId, this.period);
    const policy = this.applyThroughServicePolicyToScheduled({
      id: trainId,
      trainNumber,
      lineId,
      direction,
      trainType: chosenType,
      rollingStockId: stockId,
      originName: STATIONS[stationId]?.nameJa ?? stationId,
      destinationName: resolveDefaultDestination(lineId, direction, chosenType, stockId),
      departureTimeSec: Math.round(this.simTimeSec + 12),
      routeStations,
      stops: baseStops,
      isExtra: true,
    });
    const maxSpeedKmh = Math.min(stock?.maxSpeedKmh ?? 100, line.maxSpeedKmh);

    const train: TrainState = {
      id: trainId,
      trainNumber,
      lineId,
      direction,
      trainType: policy.trainType,
      rollingStockId: stockId,
      carCount: stock?.carCount ?? 10,
      lengthM: stock?.lengthM ?? 200,
      originName: STATIONS[stationId]?.nameJa ?? stationId,
      destinationName: policy.destinationName,
      routeStations,
      routeStationIndex: 0,
      stops: policy.stops,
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
      shortTurnStationId: policy.shortTurnStationId,
      autoTurnback: policy.shortTurnStationId !== null,
      yieldForOvertake: false,
      isExtra: true,
      sourceDepotId: depotId,
      cautionMode25: false,
      faultRemainingSec: 0,
      turnbackPending: false,
      mapX: STATIONS[stationId]?.x ?? depot.def.x,
      mapY: STATIONS[stationId]?.y ?? depot.def.y,
      headingRad: 0,
      distanceTraveledM: 0,
      betweenStationStoppedSec: 0,
    };

    // 専用電留連絡線（isDepotLink）で出発方向適合の空き番線を最優先選定し、次いで折返し対応番線
    const layout = this.network.stationLayouts[stationId];
    const isFreeForSpawn = (p: (typeof layout)['platforms'][number]): boolean =>
      !p.faulted &&
      !p.held &&
      p.occupiedByTrainId === null &&
      platformSupportsLineDir(p, lineId, direction, 'EXIT') &&
      (!this.network.blocks[p.blockId] || canEnterBlock(this.network.blocks[p.blockId], trainId, false));

    const preferredDepotPlat =
      layout?.platforms.find((p) => p.isDepotLink && isFreeForSpawn(p)) ??
      layout?.platforms.find((p) => p.isTurnback && isFreeForSpawn(p)) ??
      layout?.platforms.find((p) => isFreeForSpawn(p));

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
      this.scheduleSpareReturn(train);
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

    // 帰庫・再整備完了した予備編成の循環復帰
    if (this.pendingSpareReturns.length > 0) {
      const stillPending: Array<{ depotId: DepotId; readyAtSec: number }> = [];
      for (const item of this.pendingSpareReturns) {
        if (this.simTimeSec >= item.readyAtSec) {
          const depot = this.network.depots[item.depotId];
          if (depot) {
            depot.spareCount = Math.min(depot.def.initialSpareCount, depot.spareCount + 1);
            const st = STATIONS[depot.def.stationId];
            if (st) {
              this.pushPopup({
                x: st.x,
                y: st.y - 26,
                text: '予備編成復帰 +1',
                tone: 'GOOD',
                durationRealSec: 2.5,
              });
              this.pushRecoveryWave(st.x, st.y, '#10B981', '予備復帰', 1.6);
            }
            this.appendLog(
              'ATOS',
              depot.def.supportedLines[0] ?? null,
              depot.def.stationId,
              null,
              `【予備編成復帰】${depot.def.nameJa} に臨時運用を終えた予備編成が帰庫・再整備完了（残 ${depot.spareCount} 編成）。`,
              false,
              'POSITIVE',
            );
          }
        } else {
          stillPending.push(item);
        }
      }
      this.pendingSpareReturns = stillPending;
    }

    // フリー・エンドレスモードでダイヤ末尾に近づいたら自動補充
    if ((this.mode === 'FREE' || this.mode === 'ENDLESS') && this.simTimeSec + 1800 >= this.freeModeEndSec) {
      const extra = generateTimetable(this.period, this.freeModeEndSec, FREE_MODE_HORIZON_SEC);
      const freshOnly = extra.filter((st) => st.startStationIndex === undefined);
      this.scheduledQueue.push(...freshOnly);
      this.scheduledQueue.sort((a, b) => a.departureTimeSec - b.departureTimeSec);
      this.freeModeEndSec += FREE_MODE_HORIZON_SEC;
    }

    // エンドレスモード負荷レベル上昇（7分ごとに Lv.1 → Lv.5）
    if (this.mode === 'ENDLESS' && !this.gameOver && !this.scenarioCompleted) {
      const nextThreat = Math.min(5, 1 + Math.floor((this.simTimeSec - this.shiftStartSimSec) / 420));
      if (nextThreat > this.endlessThreatLevel) {
        this.endlessThreatLevel = nextThreat;
        this.appendLog(
          'ATOS',
          null,
          'tokyo',
          null,
          `【負荷レベル上昇】エンドレス負荷が Lv.${nextThreat} に移行しました。突発障害の頻度・重度が増加します。`,
          false,
          'CRITICAL',
        );
        this.emitAudio('ALARM_WIND');
      }
    }

    this.drainDueSpawns();
    this.incidentManager.step(dt, this.simTimeSec, this.network, this.trainsById, callbacks);

    // Phase 3: 設定された頻度・影響度合いに基づくランダム障害の自動発生
    if (
      this.randomIncidentConfig.frequency !== 'OFF' &&
      !this.gameOver &&
      !this.scenarioCompleted &&
      this.nextRandomIncidentAtSec !== null &&
      this.simTimeSec >= this.nextRandomIncidentAtSec
    ) {
      const activeNow = this.incidentManager.getActiveIncidents();
      const baseCap = RANDOM_FREQUENCY_META[this.randomIncidentConfig.frequency].maxConcurrent;
      const maxConcurrent = Math.min(
        4,
        this.mode === 'ENDLESS' && this.endlessThreatLevel >= 4 ? baseCap + 1 : baseCap,
      );
      if (activeNow.length < maxConcurrent) {
        const spec = generateRandomIncidentInput({
          config: this.randomIncidentConfig,
          activeIncidents: activeNow,
          rng: this.randomRng,
          threatLevel: this.mode === 'ENDLESS' ? this.endlessThreatLevel : 1,
        });
        this.incidentManager.triggerManualIncident(
          spec,
          this.network,
          this.trainsById,
          this.simTimeSec,
          callbacks,
        );
        this.randomIncidentsTriggered += 1;
        this.lastRandomIncidentTitle = spec.titleOverride ?? spec.type;
        const interval = sampleNextRandomIntervalSec(
          this.randomIncidentConfig.frequency,
          this.randomRng,
          this.mode === 'ENDLESS' ? this.endlessThreatLevel : 1,
        );
        this.nextRandomIncidentAtSec = interval !== null ? this.simTimeSec + interval : null;
      } else {
        this.nextRandomIncidentAtSec = this.simTimeSec + 45;
      }
    }

    const activeIncidents = this.incidentManager.getActiveIncidents();
    if (this.prevActiveIncidentCount > 0 && activeIncidents.length === 0) {
      this.emitAudio('ALL_CLEAR_JINGLE');
      const focusSt = this.scenario ? STATIONS[this.scenario.focusStationId] : STATIONS['tokyo'];
      if (focusSt) {
        this.pushRecoveryWave(focusSt.x, focusSt.y, '#10B981', '平常運転復帰', 2.4);
      }
      this.appendLog(
        'ATOS',
        this.scenario?.focusLineIds[0] ?? null,
        this.scenario?.focusStationId ?? 'tokyo',
        null,
        '【平常運転復帰】管内のすべての輸送障害が解消されました。現場各員より感謝申し上げます！',
        false,
        'POSITIVE',
      );
      this.pushSpeech({
        category: 'ATOS',
        priority: 'HIGH',
        speakerRole: 'ATOS',
        text: '管内のすべての輸送障害が解消し、平常運転へ復帰しました。現場各員より感謝申し上げます。',
      });
    }
    this.prevActiveIncidentCount = activeIncidents.length;

    const currentActiveIds = new Set<string>();
    for (const inc of activeIncidents) {
      currentActiveIds.add(inc.id);
      if (!this.prevActiveIncidentIds.has(inc.id)) {
        this.recordCausalEvent(
          'INCIDENT_START',
          inc.severity === 'CRITICAL' || inc.severity === 'HIGH' ? 'BAD' : 'WARN',
          `障害発生: ${inc.title}`,
          inc.protectionRadioActive ? '防護無線発報中・安全確認完了まで進行厳禁' : '現場対応および抑止・折返し判断が必要',
          { lineId: inc.lineId, stationId: inc.stationId, impactTag: inc.severity },
        );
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
    for (const [prevId, prevInc] of this.prevActiveIncidentsById.entries()) {
      if (!currentActiveIds.has(prevId)) {
        this.recordCausalEvent(
          'INCIDENT_CLEAR',
          'GOOD',
          `障害解消: ${prevInc.title}`,
          '現場の安全確認が完了し、運転再開可能になりました。',
          { lineId: prevInc.lineId, stationId: prevInc.stationId, impactTag: '復旧' },
        );
      }
    }
    this.prevActiveIncidentsById.clear();
    for (const inc of activeIncidents) {
      this.prevActiveIncidentsById.set(inc.id, inc);
    }
    this.prevActiveIncidentIds = currentActiveIds;

    evaluateAllBlockSignals(
      this.network,
      this.trainsById,
      this.stationHeld,
      activeIncidents,
      this.scopedStationHolds,
    );

    let listDirty = false;
    const pendingTurnbacks: TrainState[] = [];

    const onPhysicsEvent = (evt: PhysicsEvent): void => {
      if (evt.type === 'ARRIVED_STATION') {
        const train = this.trainsById[evt.trainId];
        if (train) {
          if (train.trainType === 'OUT_OF_SERVICE') {
            return;
          }
          this.stationPassCounts.set(
            evt.stationId,
            (this.stationPassCounts.get(evt.stationId) ?? 0) + 1,
          );
          if (train.isExtra) {
            this.stationExtraArrivalCounts.set(
              evt.stationId,
              (this.stationExtraArrivalCounts.get(evt.stationId) ?? 0) + 1,
            );
          }
          const isFinalTerminus = train.routeStationIndex >= train.routeStations.length - 1;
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
            !isFinalTerminus &&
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
        const finishedTrain = this.trainsById[evt.trainId];
        if (finishedTrain) this.scheduleSpareReturn(finishedTrain);
        listDirty = true;
      } else if (evt.type === 'TURNBACK_TRIGGERED') {
        const t = this.trainsById[evt.trainId];
        if (t && t.autoTurnback) {
          pendingTurnbacks.push(t);
        }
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
        this.scopedStationHolds,
      );
    }

    for (const t of pendingTurnbacks) {
      this.executeTurnback(t);
    }

    if (listDirty) {
      this.rebuildTrainsCache();
    }

    // 車掌ドラマ：駅間缶詰（3分超停車）警告
    // ※安全確認未完了・見合わせ・防護無線により停止待機中の場合はペナルティ0・再開要求なしの安心報告
    const safetyCtx = this.getSafetyContext();
    for (const t of this.trainsListCache) {
      if (t.state === 'FINISHED' || t.state === 'CANCELLED' || t.state === 'FAULTED') continue;
      if (
        (t.betweenStationStoppedSec ?? 0) >= 180 &&
        this.simTimeSec - (this.lastStrandedAlertByTrain.get(t.id) ?? -9999) >= 180
      ) {
        this.lastStrandedAlertByTrain.set(t.id, this.simTimeSec);
        const safetyStop = isTrainStoppedBySafetyIncident(t, safetyCtx);
        if (safetyStop.blocked) {
          this.addLog(
            'CONDUCTOR',
            t.lineId,
            t.nextStationId,
            t.trainNumber,
            `${t.trainNumber}車掌より指令、${safetyStop.reason ?? '現場の安全確認中'}のため駅間で停止待機を継続しています（安全確認完了まで進行不可）。`,
          );
          this.pushPopup({
            x: t.mapX,
            y: t.mapY - 18,
            text: '安全確認待機中',
            tone: 'WARN',
            durationRealSec: 3.0,
          });
          continue;
        }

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
      for (const sid of crowdRes.newlyRestrictedStationIds) {
        const sName = STATIONS[sid]?.nameJa ?? sid;
        this.recordCausalEvent(
          'ENTRY_RESTRICTION',
          'BAD',
          `入場規制発動: ${sName}駅`,
          'ホーム混雑上限に達し改札で入場規制を実施しました。',
          { stationId: sid, impactTag: '信頼度低下' },
        );
      }
      const reason = `入場規制発生：${stName}駅`;
      if (!skipStopReason) skipStopReason = reason;
      if (!autoSlowdownReason) autoSlowdownReason = reason;
    }
    if (crowdRes.trustDrainDelta > 0) {
      this.trustScore = Math.max(0, this.trustScore - crowdRes.trustDrainDelta);
    }

    for (const sid of crowdRes.newlyClearedRestrictionStationIds) {
      const st = STATIONS[sid];
      const stName = st ? `${st.nameJa}駅` : sid;
      this.scorePoints += 30;
      this.emitAudio('RECOVERY_CHIME');
      this.recordCausalEvent(
        'RESTRICTION_CLEAR',
        'GOOD',
        `入場規制解除: ${stName}`,
        'ホーム滞留が緩和され入場規制を解除しました。',
        { stationId: sid, impactTag: '+30pt' },
      );
      this.appendLog(
        'STATION',
        null,
        sid,
        null,
        `${stName}駅長より報告：入場規制を解除しました！ホームの流れが回復しています。`,
        false,
        'POSITIVE',
      );
      this.pushSpeech({
        category: 'STATION',
        priority: 'NORMAL',
        speakerRole: 'STATION',
        text: `${stName}駅長より報告。入場規制を解除しました。ご対応ありがとうございます。`,
      });
      if (st) {
        this.pushRecoveryWave(st.x, st.y, '#10B981', '規制解除', 2.0);
        this.pushPopup({
          x: st.x,
          y: st.y - 26,
          text: '+30 規制解除',
          tone: 'GOOD',
          durationRealSec: 2.8,
        });
      }
    }

    for (const sid of crowdRes.newlyRelievedCriticalStationIds) {
      const st = STATIONS[sid];
      const stName = st ? `${st.nameJa}駅` : sid;
      if (st) {
        this.pushRecoveryWave(st.x, st.y, '#38BDF8', '混雑緩和', 1.5);
      }
      this.appendLog(
        'STATION',
        null,
        sid,
        null,
        `${stName}駅より報告：ホーム混雑が緩和し、危険水準を抜けました。`,
        false,
        'POSITIVE',
      );
    }

    // 60シム秒ごとの健全定時運行ボーナス（+25pt）
    if (this.simTimeSec - this.lastSmoothOpsAwardSec >= 60) {
      const smoothKpi = this.computeKpi();
      this.lastSmoothOpsAwardSec = this.simTimeSec;
      if (smoothKpi.onTimeRatePct >= 90 && smoothKpi.entryRestrictedStations === 0 && !this.gameOver) {
        this.scorePoints += 25;
        if (activeIncidents.length === 0) {
          const focusSt = this.scenario ? STATIONS[this.scenario.focusStationId] : STATIONS['tokyo'];
          if (focusSt) {
            this.pushPopup({
              x: focusSt.x,
              y: focusSt.y - 24,
              text: '+25 定時維持',
              tone: 'GOOD',
              durationRealSec: 1.8,
            });
          }
        }
      }
    }

    // 指令要請ミッション進行・期限判定・第2段階効果検証
    const missionRes = this.missionManager.step(
      dt,
      this.simTimeSec,
      this.crowdManager,
      this.trainsById,
      activeIncidents,
      this.network,
      this.getSettlementCtx(),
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
      this.appendLog(lg.category, lg.lineId, lg.stationId, null, lg.text, false, lg.tone);
    }
    for (const sm of missionRes.achievedSettlements) {
      const st = STATIONS[sm.stationId];
      if (st) {
        this.pushRecoveryWave(st.x, st.y, '#10B981', '現場効果達成', 2.2);
      }
      this.recordCausalEvent(
        'SETTLEMENT_ACHIEVED',
        'GOOD',
        `現場効果達成: ${sm.title}`,
        sm.settlement?.resultSummary ?? '検証目標を達成しました。',
        {
          lineId: sm.lineId,
          stationId: sm.stationId,
          impactTag: `+${sm.settlement?.bonusScore ?? 0}pt / 信頼+${sm.settlement?.bonusTrust ?? 0}`,
        },
      );
    }
    if (missionRes.newMissions.length > 0) {
      const reason = `新規指令要請：${missionRes.newMissions[0].title}`;
      if (!skipStopReason) skipStopReason = reason;
      if (!autoSlowdownReason) autoSlowdownReason = reason;
    }
    if (missionRes.expiredMissions.length > 0) {
      this.combo = 0;
      for (const em of missionRes.expiredMissions) {
        this.recordCausalEvent(
          'MISSION_EXPIRED',
          'BAD',
          `要請期限超過: ${em.title}`,
          '期限切れにより信頼度低下とホーム混雑悪化が発生しました。',
          { lineId: em.lineId, stationId: em.stationId, impactTag: 'コンボ断絶' },
        );
      }
    }
    if (missionRes.trustDelta !== 0) {
      this.trustScore = Math.max(0, Math.min(100, this.trustScore + missionRes.trustDelta));
    }
    if (missionRes.scoreDelta !== 0) {
      this.scorePoints += missionRes.scoreDelta;
    }

    // ミニダイヤ履歴・因果レポート時系列サンプル
    this.sampleDiagramHistory();
    this.sampleTimeline();

    // 健全運行時の緩やかな信頼度回復（失効後に放置したままの自然回復は抑止）
    if (
      crowdRes.crowdedCount === 0 &&
      crowdRes.restrictedCount === 0 &&
      activeIncidents.length === 0 &&
      this.missionManager.getActiveMissions().length === 0 &&
      (this.combo > 0 || this.missionManager.getStats().expired === 0)
    ) {
      this.trustScore = Math.min(100, this.trustScore + 0.02 * dt);
    }

    // ゲームオーバー判定（シナリオ / エンドレスモードで信頼度 0% 到達）
    if ((this.mode === 'SCENARIO' || this.mode === 'ENDLESS') && this.trustScore <= 0) {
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

    // 回復ウェーブも実時間で減衰・除去させる
    if (this.recoveryWaves.length > 0) {
      const aliveWaves: RecoveryWaveEvent[] = [];
      for (const wave of this.recoveryWaves) {
        const nextRem = (this.waveRemainingRealSec.get(wave.id) ?? 0) - clampedReal;
        if (nextRem > 0) {
          this.waveRemainingRealSec.set(wave.id, nextRem);
          aliveWaves.push(wave);
        } else {
          this.waveRemainingRealSec.delete(wave.id);
        }
      }
      this.recoveryWaves = aliveWaves;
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
    const baseAudioLen = this.audioQueue.length;
    const baseSpeechLen = this.speechQueue.length;
    let jumpedSec = 0;

    while (jumpedSec < safeMax && !this.scenarioCompleted && !this.gameOver) {
      const stepAudioStart = this.audioQueue.length;
      const stepSpeechStart = this.speechQueue.length;
      const dt = Math.min(FIXED_SUBSTEP_SEC, safeMax - jumpedSec);
      if (dt <= 0) break;
      const ev = this.stepSubstep(dt);
      jumpedSec += dt;

      if (this.scenarioCompleted || this.gameOver) {
        const stopAudio = this.audioQueue.slice(stepAudioStart);
        const stopSpeech = this.speechQueue.slice(stepSpeechStart);
        this.audioQueue = [...this.audioQueue.slice(0, baseAudioLen), ...stopAudio].slice(-MAX_AUDIO_QUEUE);
        this.speechQueue = [...this.speechQueue.slice(0, baseSpeechLen), ...stopSpeech].slice(-MAX_SPEECH_QUEUE);
        this.speedMultiplier = 1;
        return {
          jumpedSec: Math.round(jumpedSec),
          reason: this.gameOver ? '業務中断（信頼度0%）' : 'シナリオ完了',
        };
      }
      if (ev.skipStopReason) {
        const stopAudio = this.audioQueue.slice(stepAudioStart);
        const stopSpeech = this.speechQueue.slice(stepSpeechStart);
        this.audioQueue = [...this.audioQueue.slice(0, baseAudioLen), ...stopAudio].slice(-MAX_AUDIO_QUEUE);
        this.speechQueue = [...this.speechQueue.slice(0, baseSpeechLen), ...stopSpeech].slice(-MAX_SPEECH_QUEUE);
        this.speedMultiplier = 1;
        return {
          jumpedSec: Math.round(jumpedSec),
          reason: ev.skipStopReason,
        };
      }
    }

    this.audioQueue = this.audioQueue.slice(0, baseAudioLen);
    this.speechQueue = this.speechQueue.slice(0, baseSpeechLen);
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
    const settlementStats = this.missionManager.getSettlementStats();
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
      Math.min(8, missionStats.resolved * 2) +
      Math.min(5, Math.floor(this.scorePoints / 350)) +
      Math.min(3, Math.floor(this.maxCombo / 2));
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
      settlementsAchieved: settlementStats.achieved,
      settlementsTotal: settlementStats.total,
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

  private buildShiftCausalReport(failed: boolean): ShiftCausalReport {
    const kpi = this.computeKpi();
    const settlementStats = this.missionManager.getSettlementStats();
    const entryRestrictionCount = this.crowdManager.getEntryRestrictionCount();
    const peakCrowdPct = this.crowdManager.getPeakCrowdPct();

    const samples = this.timelineSamples.map((s) => ({ ...s }));
    if (
      samples.length === 0 ||
      this.simTimeSec - samples[samples.length - 1].simTimeSec >= 5
    ) {
      let peakActiveCrowdPct = 0;
      for (const cs of Object.values(this.crowdManager.getStates())) {
        if (cs.crowdPct > peakActiveCrowdPct) peakActiveCrowdPct = cs.crowdPct;
      }
      samples.push({
        simTimeSec: this.simTimeSec,
        timestampStr: formatClockHHMMSS(this.simTimeSec),
        onTimeRatePct: kpi.onTimeRatePct,
        avgDelayMin: kpi.avgDelayMin,
        trustScore: kpi.trustScore,
        peakActiveCrowdPct: Math.round(peakActiveCrowdPct),
        activeIncidentCount: kpi.activeIncidents,
        scorePoints: kpi.scorePoints,
      });
    }

    const turningPoints: string[] = [];
    if (this.fatalViolation) {
      turningPoints.push(`重大保安事故（${this.fatalViolation.title}）により即時業務停止となりました。`);
    }
    const worstCrowdEvent = this.causalEvents.find((e) => e.kind === 'ENTRY_RESTRICTION');
    if (worstCrowdEvent) {
      turningPoints.push(`${worstCrowdEvent.timestampStr} に${worstCrowdEvent.title}が発生し、信頼度と停車時間に波及しました。`);
    }
    const firstExpired = this.causalEvents.find((e) => e.kind === 'MISSION_EXPIRED');
    if (firstExpired && turningPoints.length < 2) {
      turningPoints.push(`${firstExpired.timestampStr} の「${firstExpired.title}」でコンボが途切れ信頼度が低下しました。`);
    }
    const firstAchieved = this.causalEvents.find((e) => e.kind === 'SETTLEMENT_ACHIEVED');
    if (firstAchieved && turningPoints.length < 2) {
      turningPoints.push(`${firstAchieved.timestampStr} に${firstAchieved.title}を達成し、現場の回復が軌道に乗りました。`);
    }
    if (turningPoints.length === 0) {
      turningPoints.push(
        failed
          ? '障害や混雑への対応遅延が重なり信頼度が低下しました。'
          : `定時率 ${kpi.onTimeRatePct.toFixed(1)}%・最大混雑 ${Math.round(peakCrowdPct)}% で安定した運行を維持しました。`,
      );
    }

    const nextRunTips: string[] = [];
    if (this.fatalViolation) {
      nextRunTips.push('安全確認未完了の間は上部ガードを「見習い」または「標準」に保ち、現場報告（安全確認完了）を待ってから再開しましょう。');
    }
    if (entryRestrictionCount > 0 || peakCrowdPct >= 78) {
      nextRunTips.push('主要駅の混雑が70%付近に達したら「ミニダイヤ」で列車の間隔乱れを確認し、臨時特発や先回り折返しを早めに手配しましょう。');
    }
    if (kpi.missionsExpired > 0 && nextRunTips.length < 2) {
      nextRunTips.push('倍速運用時は「自動減速」をONにし、要請発生と同時に「次事象」から余裕を持って1次対応を行いましょう。');
    }
    if (
      settlementStats.total > 0 &&
      settlementStats.achieved < settlementStats.total &&
      nextRunTips.length < 2
    ) {
      nextRunTips.push('要請の1次解決後も右上ドックの「現場効果 検証中」ゲージを確認し、追加の混雑緩和や列車通過をフォローするとボーナスを回収できます。');
    }
    if (kpi.avgDelayMin >= 2.0 && nextRunTips.length < 2) {
      nextRunTips.push('徐行規制（TSR）の解除忘れや団子運転が遅延を押し上げます。「ミニダイヤ」の赤帯・団子予測を確認して整理しましょう。');
    }
    if (nextRunTips.length === 0) {
      nextRunTips.push('非常に高い安定度です！次は「標準」ガードやより難度の高いシナリオ（SC-04/SC-05）で S+ 評価に挑戦しましょう。');
    }

    return {
      samples,
      events: this.causalEvents.map((e) => ({ ...e })),
      turningPoints: turningPoints.slice(0, 2),
      nextRunTips: nextRunTips.slice(0, 2),
      settlementsAchieved: settlementStats.achieved,
      settlementsTotal: settlementStats.total,
    };
  }

  getLiveShiftReport(): ShiftCausalReport {
    return this.buildShiftCausalReport(this.gameOver);
  }

  getLineDiagramData(
    lineId: LineId,
    horizonPastSec = 600,
    horizonFutureSec = 1500,
  ): LineDiagramSnapshot {
    return buildLineDiagramSnapshot({
      lineId,
      simTimeSec: this.simTimeSec,
      horizonPastSec,
      horizonFutureSec,
      network: this.network,
      trains: this.trainsListCache,
      incidents: this.incidentManager.getActiveIncidents(),
      stationCrowds: this.crowdManager.getStates(),
      stationHeld: this.stationHeld,
      trainHistory: this.trainHistory,
    });
  }

  private buildScenarioResult(failed: boolean): ScenarioResult {
    const kpi = this.computeKpi();
    const incidentsResolved = this.incidentManager.getResolvedCount();
    const missionStats = this.missionManager.getStats();
    const entryRestrictionCount = this.crowdManager.getEntryRestrictionCount();
    const peakCrowdPct = this.crowdManager.getPeakCrowdPct();

    const elapsedSec = Math.max(0, Math.round(this.simTimeSec - this.shiftStartSimSec));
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
    } else if (!failed && !this.scenario) {
      // エンドレス / フリーモード勤務交代評価
      const mins = elapsedSec / 60;
      if (
        mins >= 25 &&
        kpi.onTimeRatePct >= 88 &&
        kpi.safetyViolations === 0 &&
        entryRestrictionCount === 0 &&
        incidentsResolved >= 4
      ) {
        grade = 'S+';
      } else if (mins >= 15 && kpi.onTimeRatePct >= 82 && kpi.safetyViolations === 0) {
        grade = 'S';
      } else if (mins >= 8 && kpi.onTimeRatePct >= 75) {
        grade = 'A';
      } else if (mins >= 3 && kpi.onTimeRatePct >= 65) {
        grade = 'B';
      } else if (kpi.onTimeRatePct >= 50) {
        grade = 'C';
      } else {
        grade = 'D';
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

    const scenarioId =
      this.scenario?.id ??
      (this.mode === 'ENDLESS' ? 'endless-shift' : 'free-mode');

    return {
      scenarioId,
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
        : this.mode === 'ENDLESS'
          ? `エンドレス勤務交代（${Math.floor(elapsedSec / 60)}分${String(elapsedSec % 60).padStart(2, '0')}秒・最大負荷Lv.${this.endlessThreatLevel}）。${gradeComment[grade]}`
          : gradeComment[grade],
      failed,
      scorePoints: this.scorePoints,
      maxCombo: this.maxCombo,
      missionsResolved: missionStats.resolved,
      missionsTotal: missionStats.totalTriggered,
      entryRestrictionCount,
      peakCrowdPct,
      fatalViolation: this.fatalViolation,
      causalReport: this.buildShiftCausalReport(failed),
      shiftKind: this.shiftKind,
      elapsedSec,
      ...(this.mode === 'ENDLESS' ? { endlessThreatLevel: this.endlessThreatLevel } : {}),
      ...(this.scenario?.dailyDateKey ? { dailyDateKey: this.scenario.dailyDateKey } : {}),
      randomFrequencyUsed: this.randomIncidentConfig.frequency,
      randomIncidentsTriggered: this.randomIncidentsTriggered,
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
      recoveryWaves: this.recoveryWaves,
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

    const depots: DepotSnapshotEntry[] = Object.values(this.network.depots).map((d) => {
      const returning = this.pendingSpareReturns.filter((r) => r.depotId === d.def.id);
      const nextSpareReturnSec =
        returning.length > 0
          ? Math.max(1, Math.min(...returning.map((r) => Math.ceil(r.readyAtSec - this.simTimeSec))))
          : null;
      return {
        id: d.def.id,
        nameJa: d.def.nameJa,
        stationId: d.def.stationId,
        supportedLines: [...d.def.supportedLines],
        spareCount: d.spareCount,
        dispatchedCount: d.dispatchedCount,
        cooldownRemainingSec: Math.ceil(d.cooldownRemainingSec),
        returningCount: returning.length,
        nextSpareReturnSec,
      };
    });

    const guidanceBudget = this.missionManager.getCrowdGuidanceBudget(this.simTimeSec);

    return {
      mode: this.mode,
      shiftKind: this.shiftKind,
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
      trains: [...this.trainsListCache],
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
      recoveryWaves: this.recoveryWaves.map((w) => ({ ...w })),
      crowdGuidanceRemaining: guidanceBudget.remaining,
      crowdGuidanceCooldownSec: guidanceBudget.cooldownSec,
      assistantAdvice: this.missionManager.computeAssistantAdvice(
        this.crowdManager,
        activeIncidents,
        kpi,
      ),
      gameOver: this.gameOver,
      fatalViolation: this.fatalViolation,
      randomIncidents: {
        config: { ...this.randomIncidentConfig },
        nextInSec:
          this.nextRandomIncidentAtSec !== null
            ? Math.max(0, Math.ceil(this.nextRandomIncidentAtSec - this.simTimeSec))
            : null,
        triggeredCount: this.randomIncidentsTriggered,
        lastTriggeredTitle: this.lastRandomIncidentTitle,
      },
      endless:
        this.mode === 'ENDLESS'
          ? {
              active: !this.scenarioCompleted && !this.gameOver,
              elapsedSec: Math.max(0, Math.round(this.simTimeSec - this.shiftStartSimSec)),
              threatLevel: this.endlessThreatLevel,
              incidentsResolved: this.incidentManager.getResolvedCount(),
            }
          : null,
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
