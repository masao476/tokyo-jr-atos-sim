/**
 * TOKYO ATOS-23 — Station Platform Crowd Simulation (src/sim/crowding.ts)
 *
 * 東京23区 JR在来線 全77旅客駅（蛇窪信号場を除く）のホーム滞留乗客数・混雑率・
 * 入場規制ヒステリシス・列車到着時の乗車緩和・混雑による停車時間延長・信頼度減少を
 * 純粋 TypeScript で計算する。
 *
 * NOTE: ZERO DOM / React / window / AudioContext imports.
 */

import type {
  CrowdLevel,
  IncidentState,
  LineId,
  StationCrowdState,
  TimePeriod,
  TrackNetwork,
} from './types';
import { LINES } from './data/lines';
import { ROLLING_STOCK } from './data/rollingStock';
import { PASSENGER_STATION_IDS } from './data/stations';

// ============================================================================
// 1. Exported Result Types & Tuning Constants
// ============================================================================

export interface CrowdStepResult {
  newlyCriticalStationIds: string[];
  newlyRestrictedStationIds: string[];
  newlyClearedRestrictionStationIds: string[];
  newlyRelievedCriticalStationIds: string[];
  trustDrainDelta: number;
  crowdedCount: number;
  restrictedCount: number;
  peakCrowdPct: number;
}

export interface TrainArrivalCrowdResult {
  extraDwellSec: number;
  boardedPassengers: number;
  relievedFromCritical: boolean;
  bonusScore: number;
  crowdPctAfter: number;
}

/** 時間帯別の流入乗客倍率 */
export const CROWD_PERIOD_MULTIPLIERS: Record<TimePeriod, number> = {
  MORNING_RUSH: 1.0,
  EVENING_RUSH: 0.95,
  DAYTIME: 0.45,
  LATE_NIGHT: 0.2,
};

/** 混雑レベルしきい値（%） */
export const CROWD_THRESHOLDS = {
  BUSY_PCT: 55,
  CRITICAL_PCT: 80,
  RESTRICTED_PCT: 100,
  /** 入場規制解除ヒステリシス（82%未満で解除しチャタリング防止） */
  RESTRICTION_CLEAR_PCT: 82,
  /** 停車時間延長が開始される混雑率 */
  EXTRA_DWELL_START_PCT: 65,
} as const;

/** 列車1両あたりの標準乗車吸収人数（通常 / 臨時特発倍率） */
export const CROWD_BOARDING_PER_CAR = 24;
export const EXTRA_TRAIN_BOARDING_MULTIPLIER = 1.45;

/** 信頼度低下レート（秒あたり） */
export const TRUST_DRAIN_PER_RESTRICTED_SEC = 0.08;
export const TRUST_DRAIN_PER_CRITICAL_SEC = 0.015;
export const TRUST_DRAIN_CRITICAL_MIN_COUNT = 3; // >2 critical stations simultaneously
export const TRUST_DRAIN_MAX_PER_SEC = 0.28;

/** 障害・抑止時の流入増加倍率 */
export const CROWD_DISRUPTION_MULTIPLIERS = {
  STATION_HELD: 1.6,
  ACTIVE_INCIDENT: 1.5,
  HELD_AND_INCIDENT: 2.05,
  ADJACENT_SUSPENDED: 1.3,
  MAX_COMBINED: 2.35,
} as const;

/** 深夜帯の滞留乗客自然減衰率（秒あたり比率） */
const LATE_NIGHT_DECAY_RATE_PER_SEC = 0.0025;

/** 健全ラッシュ時の定常ピーク混雑率ターゲット */
const STEADY_STATE_PEAK_RATIO = 0.37;

/** 供給能力に対するベース流入の上限比率（通常運行で確実にNORMAL維持） */
const HEALTHY_SUPPLY_HEADROOM_RATIO = 0.48;

// ============================================================================
// 2. Station Tier Definitions (All 77 Passenger Stations)
// ============================================================================

export type StationCrowdTier = 'MEGA' | 'MAJOR' | 'STANDARD';

export interface StationCrowdProfile {
  stationId: string;
  tier: StationCrowdTier;
  capacity: number;
  rawRushInflowPerSec: number;
  baseInflowPerSec: number;
  avgHeadwaySec: number;
  lineCount: number;
  baseBoardShare: number;
  initialRushPct: number;
  initialDayPct: number;
  initialNightPct: number;
}

/** 朝ラッシュの路線別・片方向運転間隔（秒）— timetables.ts と整合 */
const MORNING_RUSH_HEADWAYS_SEC: Record<LineId, number> = {
  JY: 180,
  JK: 210,
  JC: 210,
  JB: 210,
  JO: 360,
  JT: 360,
  JJ: 360,
  JL: 300,
  JA: 240,
  JS: 480,
  JE: 300,
};

/** メガハブ 14駅（capacity 1400–2200, raw rush inflow 5.2–7.8 pax/sec） */
const MEGA_HUB_SPECS: Record<string, { capacity: number; inflow: number }> = {
  tokyo: { capacity: 2200, inflow: 7.8 },
  shinjuku: { capacity: 2200, inflow: 7.6 },
  ikebukuro: { capacity: 1950, inflow: 6.6 },
  shibuya: { capacity: 1950, inflow: 6.5 },
  shinagawa: { capacity: 1850, inflow: 6.3 },
  ueno: { capacity: 1800, inflow: 6.1 },
  shimbashi: { capacity: 1700, inflow: 5.9 },
  akihabara: { capacity: 1700, inflow: 5.8 },
  akabane: { capacity: 1600, inflow: 5.6 },
  osaki: { capacity: 1550, inflow: 5.5 },
  'kita-senju': { capacity: 1550, inflow: 5.6 },
  kinshicho: { capacity: 1500, inflow: 5.4 },
  nakano: { capacity: 1450, inflow: 5.3 },
  kamata: { capacity: 1400, inflow: 5.2 },
};

/** 主要中間・乗換駅 19駅（capacity 850–1200） */
const MAJOR_STATION_SPECS: Record<string, { capacity: number; inflow: number }> = {
  kanda: { capacity: 1180, inflow: 3.7 },
  takadanobaba: { capacity: 1160, inflow: 3.1 },
  nippori: { capacity: 1160, inflow: 3.6 },
  ochanomizu: { capacity: 1150, inflow: 3.5 },
  hamamatsucho: { capacity: 1120, inflow: 3.3 },
  yurakucho: { capacity: 1100, inflow: 3.2 },
  yotsuya: { capacity: 1100, inflow: 3.2 },
  tamachi: { capacity: 1060, inflow: 3.0 },
  ebisu: { capacity: 1060, inflow: 3.2 },
  'nishi-nippori': { capacity: 1020, inflow: 2.9 },
  meguro: { capacity: 1000, inflow: 2.6 },
  gotanda: { capacity: 980, inflow: 2.6 },
  ogikubo: { capacity: 980, inflow: 2.9 },
  iidabashi: { capacity: 960, inflow: 2.4 },
  oimachi: { capacity: 950, inflow: 2.4 },
  omori: { capacity: 920, inflow: 2.3 },
  'shin-kiba': { capacity: 920, inflow: 2.2 },
  ryogoku: { capacity: 900, inflow: 2.2 },
  oji: { capacity: 880, inflow: 2.1 },
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function stableHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function computeSupplyStats(stationId: string): {
  lineCount: number;
  avgHeadwaySec: number;
  supplyPaxPerSec: number;
} {
  let lineCount = 0;
  let totalFreqPerSec = 0;
  let totalSupplyPaxPerSec = 0;

  for (const line of Object.values(LINES)) {
    const idx = line.stations.indexOf(stationId);
    if (idx === -1) continue;
    lineCount += 1;

    const headway = MORNING_RUSH_HEADWAYS_SEC[line.id];
    const isTerminus = !line.isLoop && (idx === 0 || idx === line.stations.length - 1);
    // 非環状線の終端・境界駅は実質片方向分の発着のみ＋折り返し・湧き待ち余力を補正
    let dirPairFreq = isTerminus ? (1 / headway) * 0.75 : 2 / headway;

    // 快速通過・特急通過・朝ラッシュ通勤快速割合を timetables.ts に準拠して補正（始発終着は常に停車）
    if (!isTerminus && line.rapidPassStations) {
      const skippedByAny = Object.values(line.rapidPassStations).some((list) =>
        list.includes(stationId)
      );
      if (skippedByAny) {
        if (line.id === 'JA') {
          dirPairFreq *= 0.5; // 朝夕ラッシュのJAは50%が通勤快速（浮間舟渡・北赤羽を通過）
        } else if (line.id === 'JE') {
          dirPairFreq *= 0.7; // JEは快速混在（越中島・潮見・葛西臨海公園を通過）
        } else if (line.id === 'JC') {
          dirPairFreq *= 0.65; // JCは特急・特快/通快混在
        } else {
          dirPairFreq *= 0.8;
        }
      }
    }

    if (!isTerminus) {
      const ltdSkipFactor: Partial<Record<LineId, { share: number; stops: string[] }>> = {
        JC: { share: 1 / 6, stops: ['tokyo', 'shinjuku', 'nishi-ogikubo'] },
        JO: { share: 1 / 5, stops: ['shin-koiwa', 'tokyo', 'shinagawa', 'nishi-oi'] },
        JT: { share: 1 / 6, stops: ['akabane', 'ueno', 'tokyo', 'shimbashi', 'shinagawa'] },
        JJ: { share: 1 / 5, stops: ['kita-senju', 'nippori', 'ueno', 'tokyo', 'shinagawa'] },
      };
      const spec = ltdSkipFactor[line.id];
      if (spec && !spec.stops.includes(stationId)) {
        dirPairFreq *= 1 - spec.share;
      }
    }

    const stock = ROLLING_STOCK[line.defaultRollingStockId];
    const carCount = stock ? stock.carCount : 10;

    totalFreqPerSec += dirPairFreq;
    totalSupplyPaxPerSec += dirPairFreq * carCount * CROWD_BOARDING_PER_CAR;
  }

  if (lineCount === 0 || totalFreqPerSec <= 0) {
    return { lineCount: 1, avgHeadwaySec: 150, supplyPaxPerSec: 1.6 };
  }

  return {
    lineCount,
    avgHeadwaySec: 1 / totalFreqPerSec,
    supplyPaxPerSec: totalSupplyPaxPerSec,
  };
}

function buildStationProfiles(): Record<string, StationCrowdProfile> {
  const profiles: Record<string, StationCrowdProfile> = {};

  for (const stationId of PASSENGER_STATION_IDS) {
    const hash = stableHash(stationId);
    const { lineCount, avgHeadwaySec, supplyPaxPerSec } = computeSupplyStats(stationId);

    let tier: StationCrowdTier;
    let capacity: number;
    let rawRushInflowPerSec: number;
    let initialRushPct: number;
    let initialDayPct: number;
    let initialNightPct: number;

    const megaSpec = MEGA_HUB_SPECS[stationId];
    const majorSpec = MAJOR_STATION_SPECS[stationId];

    if (megaSpec) {
      tier = 'MEGA';
      capacity = megaSpec.capacity;
      rawRushInflowPerSec = megaSpec.inflow;
      initialRushPct = 32 + (hash % 11); // 32–42%
      initialDayPct = 19 + (hash % 7); // 19–25%
      initialNightPct = 12 + (hash % 7); // 12–18%
    } else if (majorSpec) {
      tier = 'MAJOR';
      capacity = majorSpec.capacity;
      rawRushInflowPerSec = majorSpec.inflow;
      initialRushPct = 26 + (hash % 11); // 26–36%
      initialDayPct = 16 + (hash % 7); // 16–22%
      initialNightPct = 11 + (hash % 6); // 11–16%
    } else {
      tier = 'STANDARD';
      capacity = clamp(500 + lineCount * 65 + (hash % 120), 500, 750);
      rawRushInflowPerSec = 0.95 + lineCount * 0.25 + ((hash % 45) / 100);
      initialRushPct = 20 + (hash % 12); // 20–31%
      initialDayPct = 13 + (hash % 8); // 13–20%
      initialNightPct = 10 + (hash % 6); // 10–15%
    }

    // 実運転ダイヤの吸収能力の50%以内、かつ1運転間隔あたりの流入がホーム定員の20%以内に収めることで、
    // 健全運行時（無障害朝ラッシュ）は全77駅を非規制（NORMAL〜軽度BUSY）に安定させる。
    // 抑止・障害・区間見合わせ発生時には1.3x〜2.35xの流入ブーストで数分以内に80〜100%へ到達する。
    const maxSingleHeadwayFillPerSec = (capacity * 0.2) / avgHeadwaySec;
    const baseInflowPerSec = Math.min(
      rawRushInflowPerSec,
      supplyPaxPerSec * HEALTHY_SUPPLY_HEADROOM_RATIO,
      maxSingleHeadwayFillPerSec
    );

    const expectedArrivalPerTrain = baseInflowPerSec * avgHeadwaySec;
    const steadyPeakPax = capacity * STEADY_STATE_PEAK_RATIO;
    const baseBoardShare = clamp(expectedArrivalPerTrain / steadyPeakPax, 0.22, 0.72);

    profiles[stationId] = {
      stationId,
      tier,
      capacity,
      rawRushInflowPerSec,
      baseInflowPerSec,
      avgHeadwaySec,
      lineCount,
      baseBoardShare,
      initialRushPct,
      initialDayPct,
      initialNightPct,
    };
  }

  return profiles;
}

/** 全77旅客駅の混雑プロファイル定義 */
export const CROWD_STATION_PROFILES: Record<string, StationCrowdProfile> = buildStationProfiles();

function computeCrowdLevel(crowdPct: number, entryRestricted: boolean): CrowdLevel {
  if (entryRestricted || crowdPct >= CROWD_THRESHOLDS.RESTRICTED_PCT) {
    return 'RESTRICTED';
  }
  if (crowdPct >= CROWD_THRESHOLDS.CRITICAL_PCT) {
    return 'CRITICAL';
  }
  if (crowdPct >= CROWD_THRESHOLDS.BUSY_PCT) {
    return 'BUSY';
  }
  return 'NORMAL';
}

function roundPct(value: number): number {
  return Math.round(clamp(value, 0, 100) * 10) / 10;
}

// ============================================================================
// 3. CrowdManager
// ============================================================================

export class CrowdManager {
  private states: Record<string, StationCrowdState> = {};
  private entryRestrictionCount = 0;
  private overallPeakCrowdPct = 0;
  private pendingRestrictedStationIds: string[] = [];
  private pendingClearedRestrictionIds: string[] = [];
  private pendingRelievedCriticalIds: string[] = [];

  constructor() {
    this.init('MORNING_RUSH', 28800);
  }

  /** 全77旅客駅の混雑状態を時間帯に応じた初期値でリセットする */
  init(period: TimePeriod, startTimeSec: number): void {
    this.states = {};
    this.entryRestrictionCount = 0;
    this.overallPeakCrowdPct = 0;
    this.pendingRestrictedStationIds = [];
    this.pendingClearedRestrictionIds = [];
    this.pendingRelievedCriticalIds = [];

    for (const stationId of PASSENGER_STATION_IDS) {
      const profile = CROWD_STATION_PROFILES[stationId];
      let initialPct: number;
      if (period === 'MORNING_RUSH') {
        initialPct = profile.initialRushPct;
      } else if (period === 'EVENING_RUSH') {
        initialPct = Math.max(20, Math.round(profile.initialRushPct * 0.95));
      } else if (period === 'DAYTIME') {
        initialPct = profile.initialDayPct;
      } else {
        initialPct = profile.initialNightPct;
      }

      const waitingPassengers = Math.round((profile.capacity * initialPct) / 100);
      const crowdPct = roundPct((waitingPassengers / profile.capacity) * 100);

      this.states[stationId] = {
        stationId,
        waitingPassengers,
        capacity: profile.capacity,
        crowdPct,
        level: computeCrowdLevel(crowdPct, false),
        entryRestricted: false,
        lastServedSimTimeSec: startTimeSec,
        peakCrowdPct: crowdPct,
      };

      if (crowdPct > this.overallPeakCrowdPct) {
        this.overallPeakCrowdPct = crowdPct;
      }
    }
  }

  /** シミュレーション1ステップ分の乗客流入・レベル遷移・信頼度減少を計算する */
  step(
    dtSec: number,
    _simTimeSec: number,
    period: TimePeriod,
    network: TrackNetwork,
    stationHeld: Record<string, boolean>,
    activeIncidents: IncidentState[]
  ): CrowdStepResult {
    const newlyCriticalStationIds: string[] = [];
    const newlyRestrictedStationIds: string[] = [];
    const newlyClearedRestrictionStationIds: string[] = [];
    const newlyRelievedCriticalStationIds: string[] = [];
    if (this.pendingRestrictedStationIds.length > 0) {
      for (const stId of this.pendingRestrictedStationIds) {
        if (this.states[stId]?.entryRestricted && !newlyRestrictedStationIds.includes(stId)) {
          newlyRestrictedStationIds.push(stId);
        }
      }
      this.pendingRestrictedStationIds = [];
    }
    if (this.pendingClearedRestrictionIds.length > 0) {
      for (const stId of this.pendingClearedRestrictionIds) {
        if (!newlyClearedRestrictionStationIds.includes(stId)) {
          newlyClearedRestrictionStationIds.push(stId);
        }
      }
      this.pendingClearedRestrictionIds = [];
    }
    if (this.pendingRelievedCriticalIds.length > 0) {
      for (const stId of this.pendingRelievedCriticalIds) {
        if (!newlyRelievedCriticalStationIds.includes(stId)) {
          newlyRelievedCriticalStationIds.push(stId);
        }
      }
      this.pendingRelievedCriticalIds = [];
    }

    const validDt = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;

    const incidentLinesByStation = new Map<string, Set<LineId>>();
    const suspendedLinesByStation = new Map<string, Set<LineId>>();
    const addStationLines = (
      map: Map<string, Set<LineId>>,
      stationId: string,
      lineIds: LineId[]
    ): void => {
      let set = map.get(stationId);
      if (!set) {
        set = new Set<LineId>();
        map.set(stationId, set);
      }
      for (const lid of lineIds) {
        set.add(lid);
      }
    };
    const getAllLinesAtStation = (stationId: string): LineId[] =>
      Object.values(LINES)
        .filter((line) => line.stations.includes(stationId))
        .map((line) => line.id);

    for (const incident of activeIncidents) {
      if (!incident.active || incident.resolved) continue;
      const targets = [incident.stationId, incident.toStationId].filter(
        (id): id is string => Boolean(id)
      );
      for (const stId of targets) {
        const incLines = incident.lineId ? [incident.lineId] : getAllLinesAtStation(stId);
        addStationLines(incidentLinesByStation, stId, incLines);
        if (incident.suspendsTrack) {
          addStationLines(suspendedLinesByStation, stId, incLines);
        }
      }
    }

    for (const block of Object.values(network.blocks)) {
      if (!block.suspended) continue;
      addStationLines(suspendedLinesByStation, block.fromStationId, block.lineIds);
      addStationLines(suspendedLinesByStation, block.toStationId, block.lineIds);
    }

    const periodMult = CROWD_PERIOD_MULTIPLIERS[period] ?? 1.0;

    let crowdedCount = 0;
    let criticalCount = 0;
    let restrictedCount = 0;
    let peakCrowdPct = 0;

    for (const stationId of PASSENGER_STATION_IDS) {
      const state = this.states[stationId];
      const profile = CROWD_STATION_PROFILES[stationId];
      if (!state || !profile) continue;

      if (validDt > 0) {
        const isHeld = Boolean(stationHeld[stationId]);
        const stationLineCount = Math.max(1, profile.lineCount);
        const incFrac = Math.min(
          1,
          (incidentLinesByStation.get(stationId)?.size ?? 0) / stationLineCount
        );
        const suspFrac = Math.min(
          1,
          (suspendedLinesByStation.get(stationId)?.size ?? 0) / stationLineCount
        );
        const effIncFrac = incFrac > 0 ? Math.min(1, 0.75 + 0.25 * incFrac) : 0;
        const effSuspFrac = suspFrac > 0 ? Math.min(1, 0.65 + 0.35 * suspFrac) : 0;

        let disruptMult = 1.0;
        if (isHeld && effIncFrac > 0) {
          disruptMult =
            CROWD_DISRUPTION_MULTIPLIERS.STATION_HELD +
            (CROWD_DISRUPTION_MULTIPLIERS.HELD_AND_INCIDENT -
              CROWD_DISRUPTION_MULTIPLIERS.STATION_HELD) *
              effIncFrac;
        } else if (isHeld) {
          disruptMult = CROWD_DISRUPTION_MULTIPLIERS.STATION_HELD;
        } else if (effIncFrac > 0) {
          disruptMult = 1 + (CROWD_DISRUPTION_MULTIPLIERS.ACTIVE_INCIDENT - 1) * effIncFrac;
        }

        if (effSuspFrac > 0) {
          disruptMult = Math.min(
            CROWD_DISRUPTION_MULTIPLIERS.MAX_COMBINED,
            disruptMult * (1 + (CROWD_DISRUPTION_MULTIPLIERS.ADJACENT_SUSPENDED - 1) * effSuspFrac)
          );
        }

        let nextWaiting = state.waitingPassengers + profile.baseInflowPerSec * periodMult * disruptMult * validDt;

        // 深夜帯は指数減衰を適用し、大きなdtでも負値や跳躍なく滞留を収束させる
        if (period === 'LATE_NIGHT') {
          nextWaiting *= Math.exp(-LATE_NIGHT_DECAY_RATE_PER_SEC * validDt);
        }

        const prevLevel = state.level;
        const prevRestricted = state.entryRestricted;

        state.waitingPassengers = clamp(nextWaiting, 0, state.capacity);
        state.crowdPct = roundPct((state.waitingPassengers / state.capacity) * 100);

        if (state.crowdPct >= CROWD_THRESHOLDS.RESTRICTED_PCT) {
          state.entryRestricted = true;
        } else if (prevRestricted && state.crowdPct < CROWD_THRESHOLDS.RESTRICTION_CLEAR_PCT) {
          state.entryRestricted = false;
        }

        state.level = computeCrowdLevel(state.crowdPct, state.entryRestricted);

        if (state.crowdPct > state.peakCrowdPct) {
          state.peakCrowdPct = state.crowdPct;
        }
        if (state.crowdPct > this.overallPeakCrowdPct) {
          this.overallPeakCrowdPct = state.crowdPct;
        }

        if (!prevRestricted && state.entryRestricted) {
          newlyRestrictedStationIds.push(stationId);
          this.entryRestrictionCount += 1;
        } else if (prevRestricted && !state.entryRestricted) {
          newlyClearedRestrictionStationIds.push(stationId);
        } else if (
          prevLevel !== 'CRITICAL' &&
          prevLevel !== 'RESTRICTED' &&
          state.level === 'CRITICAL'
        ) {
          newlyCriticalStationIds.push(stationId);
        } else if (
          (prevLevel === 'CRITICAL' || prevLevel === 'RESTRICTED') &&
          (state.level === 'BUSY' || state.level === 'NORMAL')
        ) {
          newlyRelievedCriticalStationIds.push(stationId);
        }
      }

      if (state.crowdPct >= CROWD_THRESHOLDS.BUSY_PCT || state.level !== 'NORMAL') {
        crowdedCount += 1;
      }
      if (state.level === 'CRITICAL') {
        criticalCount += 1;
      }
      if (state.entryRestricted || state.level === 'RESTRICTED') {
        restrictedCount += 1;
      }
      if (state.crowdPct > peakCrowdPct) {
        peakCrowdPct = state.crowdPct;
      }
    }

    let trustDrainPerSec = restrictedCount * TRUST_DRAIN_PER_RESTRICTED_SEC;
    if (criticalCount >= TRUST_DRAIN_CRITICAL_MIN_COUNT) {
      trustDrainPerSec += criticalCount * TRUST_DRAIN_PER_CRITICAL_SEC;
    }
    const trustDrainDelta =
      validDt > 0 ? Math.min(trustDrainPerSec, TRUST_DRAIN_MAX_PER_SEC) * validDt : 0;

    return {
      newlyCriticalStationIds,
      newlyRestrictedStationIds,
      newlyClearedRestrictionStationIds,
      newlyRelievedCriticalStationIds,
      trustDrainDelta,
      crowdedCount,
      restrictedCount,
      peakCrowdPct,
    };
  }

  /** 列車到着時の乗客乗車処理・混雑による追加停車時間・緩和ボーナス計算 */
  onTrainArrive(
    stationId: string,
    carCount: number,
    isExtra: boolean,
    simTimeSec: number
  ): TrainArrivalCrowdResult {
    const state = this.states[stationId];
    const profile = CROWD_STATION_PROFILES[stationId];
    if (!state || !profile) {
      return {
        extraDwellSec: 0,
        boardedPassengers: 0,
        relievedFromCritical: false,
        bonusScore: 0,
        crowdPctAfter: 0,
      };
    }

    const crowdPctBefore = state.crowdPct;
    const prevRestricted = state.entryRestricted;
    const prevLevel = state.level;

    // 65%以上で +6..+18秒 の追加停車時間を発生させラッシュ遅延連鎖を表現
    let extraDwellSec = 0;
    if (crowdPctBefore >= CROWD_THRESHOLDS.EXTRA_DWELL_START_PCT) {
      const ratio = clamp(
        (crowdPctBefore - CROWD_THRESHOLDS.EXTRA_DWELL_START_PCT) /
          (CROWD_THRESHOLDS.RESTRICTED_PCT - CROWD_THRESHOLDS.EXTRA_DWELL_START_PCT),
        0,
        1
      );
      extraDwellSec = Math.round(6 + ratio * 12);
    }

    const safeCarCount = Math.max(1, Number.isFinite(carCount) ? carCount : 10);
    const maxBoardCapacity = Math.round(
      safeCarCount * CROWD_BOARDING_PER_CAR * (isExtra ? EXTRA_TRAIN_BOARDING_MULTIPLIER : 1.0)
    );

    // 混雑時はホーム全体から列車へ乗り込む比率を引き上げ、定時復帰・臨時特発でしっかり緩和させる
    let effectiveShare = profile.baseBoardShare;
    if (crowdPctBefore > CROWD_THRESHOLDS.BUSY_PCT) {
      effectiveShare += (crowdPctBefore - CROWD_THRESHOLDS.BUSY_PCT) * 0.008;
    }
    if (isExtra) {
      effectiveShare += 0.18;
    }
    effectiveShare = clamp(effectiveShare, 0.22, 0.85);

    const waitingRounded = Math.max(0, Math.round(state.waitingPassengers));
    const shareLimit =
      waitingRounded > 0 ? Math.max(1, Math.round(waitingRounded * effectiveShare)) : 0;
    const boardedPassengers = Math.min(waitingRounded, maxBoardCapacity, shareLimit);

    state.waitingPassengers = clamp(state.waitingPassengers - boardedPassengers, 0, state.capacity);
    state.crowdPct = roundPct((state.waitingPassengers / state.capacity) * 100);
    if (Number.isFinite(simTimeSec)) {
      state.lastServedSimTimeSec = simTimeSec;
    }

    if (state.entryRestricted && state.crowdPct < CROWD_THRESHOLDS.RESTRICTION_CLEAR_PCT) {
      state.entryRestricted = false;
    }
    state.level = computeCrowdLevel(state.crowdPct, state.entryRestricted);
    if (prevRestricted && !state.entryRestricted && !this.pendingClearedRestrictionIds.includes(stationId)) {
      this.pendingClearedRestrictionIds.push(stationId);
    } else if (
      (prevLevel === 'CRITICAL' || prevLevel === 'RESTRICTED') &&
      (state.level === 'BUSY' || state.level === 'NORMAL') &&
      !this.pendingRelievedCriticalIds.includes(stationId)
    ) {
      this.pendingRelievedCriticalIds.push(stationId);
    }

    const droppedBelowCritical =
      crowdPctBefore >= CROWD_THRESHOLDS.CRITICAL_PCT &&
      state.crowdPct < CROWD_THRESHOLDS.CRITICAL_PCT;
    const extraHelpedBusy = isExtra && crowdPctBefore >= CROWD_THRESHOLDS.BUSY_PCT;
    const relievedFromCritical = droppedBelowCritical || extraHelpedBusy;

    let bonusScore = 0;
    if (droppedBelowCritical) {
      bonusScore = isExtra ? 120 : 90;
    } else if (extraHelpedBusy) {
      bonusScore = crowdPctBefore >= CROWD_THRESHOLDS.CRITICAL_PCT ? 100 : 60;
    }

    return {
      extraDwellSec,
      boardedPassengers,
      relievedFromCritical,
      bonusScore,
      crowdPctAfter: state.crowdPct,
    };
  }

  /** 指定駅の混雑率を指定ポイントだけ緩和する（ミッション成功・誘導対応など） */
  applyCrowdRelief(stationId: string, pctDelta: number): void {
    const state = this.states[stationId];
    if (!state || !Number.isFinite(pctDelta) || pctDelta <= 0) return;

    const prevRestricted = state.entryRestricted;
    const prevLevel = state.level;
    const deltaPax = (pctDelta / 100) * state.capacity;
    state.waitingPassengers = clamp(state.waitingPassengers - deltaPax, 0, state.capacity);
    state.crowdPct = roundPct((state.waitingPassengers / state.capacity) * 100);

    if (state.entryRestricted && state.crowdPct < CROWD_THRESHOLDS.RESTRICTION_CLEAR_PCT) {
      state.entryRestricted = false;
    }
    state.level = computeCrowdLevel(state.crowdPct, state.entryRestricted);
    if (prevRestricted && !state.entryRestricted && !this.pendingClearedRestrictionIds.includes(stationId)) {
      this.pendingClearedRestrictionIds.push(stationId);
    } else if (
      (prevLevel === 'CRITICAL' || prevLevel === 'RESTRICTED') &&
      (state.level === 'BUSY' || state.level === 'NORMAL') &&
      !this.pendingRelievedCriticalIds.includes(stationId)
    ) {
      this.pendingRelievedCriticalIds.push(stationId);
    }
  }

  /** 指定駅の混雑率を指定ポイントだけ悪化させる（ミッション失効・突発集中など） */
  applyCrowdSpike(stationId: string, pctDelta: number): void {
    const state = this.states[stationId];
    if (!state || !Number.isFinite(pctDelta) || pctDelta <= 0) return;

    const prevRestricted = state.entryRestricted;
    const deltaPax = (pctDelta / 100) * state.capacity;
    state.waitingPassengers = clamp(state.waitingPassengers + deltaPax, 0, state.capacity);
    state.crowdPct = roundPct((state.waitingPassengers / state.capacity) * 100);

    if (state.crowdPct >= CROWD_THRESHOLDS.RESTRICTED_PCT) {
      state.entryRestricted = true;
      if (!prevRestricted) {
        this.entryRestrictionCount += 1;
        if (!this.pendingRestrictedStationIds.includes(stationId)) {
          this.pendingRestrictedStationIds.push(stationId);
        }
      }
    }
    state.level = computeCrowdLevel(state.crowdPct, state.entryRestricted);

    if (state.crowdPct > state.peakCrowdPct) {
      state.peakCrowdPct = state.crowdPct;
    }
    if (state.crowdPct > this.overallPeakCrowdPct) {
      this.overallPeakCrowdPct = state.crowdPct;
    }
  }

  getStates(): Record<string, StationCrowdState> {
    return this.states;
  }

  getState(stationId: string): StationCrowdState | undefined {
    return this.states[stationId];
  }

  getEntryRestrictionCount(): number {
    return this.entryRestrictionCount;
  }

  getPeakCrowdPct(): number {
    return this.overallPeakCrowdPct;
  }

  getMostCrowdedStation(): StationCrowdState | null {
    let best: StationCrowdState | null = null;
    for (const stationId of PASSENGER_STATION_IDS) {
      const state = this.states[stationId];
      if (!state) continue;
      if (!best || state.crowdPct > best.crowdPct) {
        best = state;
      }
    }
    return best;
  }
}
