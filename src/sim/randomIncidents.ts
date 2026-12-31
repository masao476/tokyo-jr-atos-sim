/**
 * TOKYO ATOS-23 — Random Incident Generator & Daily Shift Builder
 * (src/sim/randomIncidents.ts)
 *
 * Pure TypeScript (zero DOM / React imports):
 * - Deterministic PRNG helpers (FNV-1a hash + Mulberry32)
 * - Configurable Random Incident frequency & impact metadata
 * - Smart line / station / segment / bridge-wind picker
 * - Deterministic Daily Shift (DY-MMDD) scenario generator
 */

import { LINE_ORDER, LINES } from './data/lines';
import { DEPOT_LIST, STATIONS } from './data/stations';
import { getValidDirectionsForDepot } from './dispatch';
import { INCIDENT_TYPE_LABEL } from './incidents';
import type {
  DirectionId,
  IncidentSeverity,
  IncidentState,
  IncidentType,
  LineId,
  ManualIncidentInput,
  MissionChoice,
  RandomIncidentConfig,
  RandomIncidentFrequency,
  RandomIncidentImpact,
  ScenarioDef,
  ScriptedIncidentDef,
  ScriptedMissionDef,
  TimePeriod,
  WeatherCondition,
} from './types';

export interface RandomFrequencyMeta {
  id: RandomIncidentFrequency;
  label: string;
  shortLabel: string;
  minIntervalSec: number;
  maxIntervalSec: number;
  maxConcurrent: number;
  description: string;
}

export interface RandomImpactMeta {
  id: RandomIncidentImpact;
  label: string;
  shortLabel: string;
  description: string;
}

export const RANDOM_FREQUENCY_ORDER: readonly RandomIncidentFrequency[] = [
  'OFF',
  'LOW',
  'MEDIUM',
  'HIGH',
  'CHAOS',
] as const;

export const RANDOM_IMPACT_ORDER: readonly RandomImpactMeta['id'][] = [
  'MINOR',
  'MODERATE',
  'SEVERE',
  'MIXED',
] as const;

export const RANDOM_FREQUENCY_META: Record<RandomIncidentFrequency, RandomFrequencyMeta> = {
  OFF: {
    id: 'OFF',
    label: '停止',
    shortLabel: '停止',
    minIntervalSec: 0,
    maxIntervalSec: 0,
    maxConcurrent: 0,
    description: '自動ランダム障害を発生させません。手動投入のみ有効です。',
  },
  LOW: {
    id: 'LOW',
    label: '低頻度 (6〜9分)',
    shortLabel: '低頻度',
    minIntervalSec: 360,
    maxIntervalSec: 540,
    maxConcurrent: 1,
    description: '6〜9分おきに最大1件。落ち着いた通常監視向け。',
  },
  MEDIUM: {
    id: 'MEDIUM',
    label: '標準 (3〜5分)',
    shortLabel: '標準',
    minIntervalSec: 180,
    maxIntervalSec: 300,
    maxConcurrent: 2,
    description: '3〜5分おきに最大2件。実践的な指令業務バランス。',
  },
  HIGH: {
    id: 'HIGH',
    label: '高頻度 (1.5〜3分)',
    shortLabel: '高頻度',
    minIntervalSec: 90,
    maxIntervalSec: 180,
    maxConcurrent: 3,
    description: '90〜180秒おきに最大3件。連鎖遅延が発生しやすい高負荷。',
  },
  CHAOS: {
    id: 'CHAOS',
    label: '激甚 (45〜90秒)',
    shortLabel: '激甚',
    minIntervalSec: 45,
    maxIntervalSec: 90,
    maxConcurrent: 4,
    description: '45〜90秒おきに最大4件。熟練指令長向けの過酷な状況。',
  },
};

export const RANDOM_IMPACT_META: Record<RandomIncidentImpact, RandomImpactMeta> = {
  MINOR: {
    id: 'MINOR',
    label: '軽微',
    shortLabel: '軽微',
    description: '運転見合わせ・防護無線なし。短時間の救護や緩やかな徐行中心。',
  },
  MODERATE: {
    id: 'MODERATE',
    label: '標準',
    shortLabel: '標準',
    description: '信号故障・車両故障・人立ち入り等を含む標準的な障害構成。',
  },
  SEVERE: {
    id: 'SEVERE',
    label: '重大',
    shortLabel: '重大',
    description: '人身事故・架線支障・強風規制など運転見合わせを伴う重大障害中心。',
  },
  MIXED: {
    id: 'MIXED',
    label: '混在',
    shortLabel: '混在',
    description: '軽微〜重大までバランスよく混在。時間経過や負荷Lvで重度化。',
  },
};

export const DEFAULT_RANDOM_INCIDENT_CONFIG: RandomIncidentConfig = {
  frequency: 'OFF',
  impact: 'MIXED',
  lineScope: 'ALL',
};

const BRIDGE_WIND_PAIRS: ReadonlyArray<{ lineId: LineId; from: string; to: string }> = [
  { lineId: 'JE', from: 'shin-kiba', to: 'kasai-rinkai-koen' },
  { lineId: 'JB', from: 'hirai', to: 'shin-koiwa' },
  { lineId: 'JO', from: 'kinshicho', to: 'shin-koiwa' },
  { lineId: 'JJ', from: 'kita-senju', to: 'minami-senju' },
  { lineId: 'JB', from: 'asakusabashi', to: 'ryogoku' },
  { lineId: 'JK', from: 'akabane', to: 'higashi-jujo' },
  { lineId: 'JT', from: 'akabane', to: 'oku' },
  { lineId: 'JA', from: 'ukima-funado', to: 'kita-akabane' },
];

// ============================================================================
// Deterministic PRNG Helpers
// ============================================================================

/** FNV-1a 32-bit string hash */
export function hashStringToSeed(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Mulberry32 deterministic PRNG returning values in [0, 1) */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Local YYYY-MM-DD key */
export function getTodayDateKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function pickWeighted<T>(items: ReadonlyArray<{ value: T; weight: number }>, rng: () => number): T {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let r = rng() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item.value;
  }
  return items[items.length - 1].value;
}

function randRangeInt(min: number, max: number, rng: () => number): number {
  return Math.round(min + (max - min) * rng());
}

function pickItem<T>(items: readonly T[], rng: () => number): T {
  return items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
}

// ============================================================================
// Random Interval & Incident Generator
// ============================================================================

export function sampleNextRandomIntervalSec(
  frequency: RandomIncidentFrequency,
  rng: () => number,
  threatLevel = 1,
): number | null {
  if (frequency === 'OFF') return null;
  const meta = RANDOM_FREQUENCY_META[frequency];
  const base = meta.minIntervalSec + (meta.maxIntervalSec - meta.minIntervalSec) * rng();
  const clampedThreat = Math.max(1, Math.min(5, threatLevel));
  const scale = Math.max(0.68, 1 - (clampedThreat - 1) * 0.08);
  return Math.max(30, Math.round(base * scale));
}

function resolveEffectiveImpact(
  impact: RandomIncidentImpact,
  rng: () => number,
  threatLevel: number,
): 'MINOR' | 'MODERATE' | 'SEVERE' {
  if (impact !== 'MIXED') return impact;
  const severeW = Math.min(45, 16 + Math.max(0, threatLevel - 1) * 7);
  const moderateW = 44;
  const minorW = Math.max(15, 100 - severeW - moderateW);
  return pickWeighted(
    [
      { value: 'MINOR', weight: minorW },
      { value: 'MODERATE', weight: moderateW },
      { value: 'SEVERE', weight: severeW },
    ],
    rng,
  );
}

function pickTargetLine(
  lineScope: 'ALL' | LineId,
  activeIncidents: IncidentState[],
  rng: () => number,
  preferredLines?: LineId[],
): LineId {
  if (lineScope !== 'ALL') return lineScope;
  const busyLines = new Set(
    activeIncidents
      .filter((i) => i.active && !i.resolved && i.lineId !== null)
      .map((i) => i.lineId as LineId),
  );
  const pool =
    preferredLines && preferredLines.length > 0
      ? preferredLines
      : [...LINE_ORDER];
  const free = pool.filter((lid) => !busyLines.has(lid));
  return pickItem(free.length > 0 ? free : pool, rng);
}

function pickPassengerStation(lineId: LineId, rng: () => number, preferHub = true): string {
  const line = LINES[lineId];
  const passengers = line.stations.filter((sid) => !STATIONS[sid]?.isJunction);
  const hubs = passengers.filter((sid) => STATIONS[sid]?.isMajorHub);
  if (preferHub && hubs.length > 0 && rng() < 0.72) {
    return pickItem(hubs, rng);
  }
  return pickItem(passengers.length > 0 ? passengers : line.stations, rng);
}

function pickAdjacentPair(lineId: LineId, rng: () => number): { stationId: string; toStationId?: string } {
  const line = LINES[lineId];
  const pairs: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < line.stations.length - 1; i += 1) {
    const a = line.stations[i];
    const b = line.stations[i + 1];
    if (!STATIONS[a]?.isJunction && !STATIONS[b]?.isJunction) {
      pairs.push({ from: a, to: b });
    }
  }
  if (line.isLoop && line.stations.length >= 2) {
    const a = line.stations[line.stations.length - 1];
    const b = line.stations[0];
    if (!STATIONS[a]?.isJunction && !STATIONS[b]?.isJunction) {
      pairs.push({ from: a, to: b });
    }
  }
  if (pairs.length === 0) {
    return { stationId: pickPassengerStation(lineId, rng, false) };
  }
  const chosen = pickItem(pairs, rng);
  return { stationId: chosen.from, toStationId: chosen.to };
}

function pickIncidentLocation(
  type: IncidentType,
  lineScope: 'ALL' | LineId,
  activeIncidents: IncidentState[],
  rng: () => number,
): { lineId: LineId; stationId: string; toStationId?: string } {
  if (type === 'HIGH_WIND') {
    const candidates =
      lineScope === 'ALL'
        ? BRIDGE_WIND_PAIRS
        : BRIDGE_WIND_PAIRS.filter((p) => p.lineId === lineScope);
    if (candidates.length > 0) {
      const picked = pickItem(candidates, rng);
      return { lineId: picked.lineId, stationId: picked.from, toStationId: picked.to };
    }
    const lineId = pickTargetLine(lineScope, activeIncidents, rng);
    const pair = pickAdjacentPair(lineId, rng);
    return { lineId, ...pair };
  }

  const lineId = pickTargetLine(lineScope, activeIncidents, rng);
  if (type === 'MEDICAL_EMERGENCY') {
    return { lineId, stationId: pickPassengerStation(lineId, rng, true) };
  }
  const pair = pickAdjacentPair(lineId, rng);
  return { lineId, ...pair };
}

export interface GenerateRandomIncidentParams {
  config: RandomIncidentConfig;
  activeIncidents: IncidentState[];
  rng: () => number;
  threatLevel?: number;
}

export function generateRandomIncidentInput(
  params: GenerateRandomIncidentParams,
): ManualIncidentInput {
  const { config, activeIncidents, rng, threatLevel = 1 } = params;
  const tier = resolveEffectiveImpact(config.impact, rng, threatLevel);

  let type: IncidentType;
  let durationSec: number;
  let tsrSpeedKmh: number | null;
  let severityOverride: IncidentSeverity;
  let suspendsTrackOverride: boolean;
  let activatesProtectionRadioOverride: boolean;

  if (tier === 'MINOR') {
    type = pickWeighted<IncidentType>(
      [
        { value: 'MEDICAL_EMERGENCY', weight: 40 },
        { value: 'SIGNAL_FAILURE', weight: 25 },
        { value: 'HEAVY_RAIN', weight: 20 },
        { value: 'HIGH_WIND', weight: 15 },
      ],
      rng,
    );
    durationSec = randRangeInt(120, 240, rng);
    severityOverride = type === 'MEDICAL_EMERGENCY' || type === 'HEAVY_RAIN' ? 'LOW' : 'MEDIUM';
    suspendsTrackOverride = false;
    activatesProtectionRadioOverride = false;
    tsrSpeedKmh =
      type === 'SIGNAL_FAILURE'
        ? 45
        : type === 'HEAVY_RAIN'
          ? 60
          : type === 'HIGH_WIND'
            ? 45
            : null;
  } else if (tier === 'MODERATE') {
    type = pickWeighted<IncidentType>(
      [
        { value: 'MEDICAL_EMERGENCY', weight: 22 },
        { value: 'SIGNAL_FAILURE', weight: 22 },
        { value: 'VEHICLE_FAULT', weight: 18 },
        { value: 'TRESPASS', weight: 16 },
        { value: 'HIGH_WIND', weight: 12 },
        { value: 'HEAVY_RAIN', weight: 10 },
      ],
      rng,
    );
    durationSec = randRangeInt(180, 420, rng);
    severityOverride =
      type === 'VEHICLE_FAULT' || type === 'SIGNAL_FAILURE' ? 'HIGH' : 'MEDIUM';
    suspendsTrackOverride = type === 'VEHICLE_FAULT';
    activatesProtectionRadioOverride = type === 'TRESPASS' || type === 'VEHICLE_FAULT';
    tsrSpeedKmh =
      type === 'SIGNAL_FAILURE'
        ? rng() < 0.5
          ? 25
          : 35
        : type === 'HIGH_WIND'
          ? 45
          : type === 'HEAVY_RAIN'
            ? rng() < 0.5
              ? 45
              : 55
            : type === 'TRESPASS'
              ? 25
              : type === 'VEHICLE_FAULT'
                ? null
                : 25;
  } else {
    type = pickWeighted<IncidentType>(
      [
        { value: 'HUMAN_ACCIDENT', weight: 30 },
        { value: 'OVERHEAD_WIRE', weight: 22 },
        { value: 'VEHICLE_FAULT', weight: 18 },
        { value: 'SIGNAL_FAILURE', weight: 15 },
        { value: 'HIGH_WIND', weight: 15 },
      ],
      rng,
    );
    durationSec = randRangeInt(300, 600, rng);
    severityOverride = type === 'SIGNAL_FAILURE' || type === 'VEHICLE_FAULT' ? 'HIGH' : 'CRITICAL';
    suspendsTrackOverride = type !== 'SIGNAL_FAILURE';
    activatesProtectionRadioOverride =
      type === 'HUMAN_ACCIDENT' || type === 'OVERHEAD_WIRE' || type === 'VEHICLE_FAULT';
    tsrSpeedKmh = type === 'SIGNAL_FAILURE' ? 25 : null;
  }

  const loc = pickIncidentLocation(type, config.lineScope, activeIncidents, rng);
  const stName = STATIONS[loc.stationId]?.nameJa ?? loc.stationId;
  const toName = loc.toStationId ? (STATIONS[loc.toStationId]?.nameJa ?? loc.toStationId) : null;
  const secLabel = toName ? `${stName}〜${toName}` : `${stName}駅`;
  const lineName = LINES[loc.lineId]?.shortName ?? loc.lineId;
  const tierLabel = tier === 'MINOR' ? '軽微' : tier === 'MODERATE' ? '標準' : '重大';

  return {
    type,
    lineId: loc.lineId,
    stationId: loc.stationId,
    ...(loc.toStationId ? { toStationId: loc.toStationId } : {}),
    durationSec,
    tsrSpeedKmh,
    severityOverride,
    suspendsTrackOverride,
    activatesProtectionRadioOverride,
    titleOverride: `${lineName} ${secLabel} ${INCIDENT_TYPE_LABEL[type]}（ランダム・${tierLabel}）`,
    descriptionOverride: `自動発生した${tierLabel}障害です。${
      suspendsTrackOverride ? '現場確認完了まで運転見合わせを継続してください。' : '徐行・抑止・混雑緩和で波及を抑えてください。'
    }`,
  };
}

// ============================================================================
// Deterministic Daily Shift Builder (DY-MMDD)
// ============================================================================

const DAILY_PERIOD_OPTIONS: ReadonlyArray<{ period: TimePeriod; startTimeSec: number; label: string }> = [
  { period: 'MORNING_RUSH', startTimeSec: 28800, label: '朝ラッシュ' },
  { period: 'DAYTIME', startTimeSec: 46800, label: 'データイム' },
  { period: 'EVENING_RUSH', startTimeSec: 63000, label: '夕ラッシュ' },
];

const DAILY_WEATHER_OPTIONS: ReadonlyArray<{
  weather: WeatherCondition;
  windMs: number;
  precipMmH: number;
  label: string;
}> = [
  { weather: 'CLEAR', windMs: 3, precipMmH: 0, label: '快晴' },
  { weather: 'CLOUDY', windMs: 7, precipMmH: 0, label: '曇天' },
  { weather: 'RAIN', windMs: 11, precipMmH: 12, label: '降雨' },
  { weather: 'HIGH_WIND', windMs: 18, precipMmH: 0, label: '強風注意' },
];

function findSafeDepotChoice(
  lineId: LineId,
  stationId: string,
  rng: () => number,
): MissionChoice | null {
  const supporting = DEPOT_LIST.filter((d) => d.supportedLines.includes(lineId));
  if (supporting.length === 0) return null;
  const depot = pickItem(supporting, rng);
  const dirs = getValidDirectionsForDepot(depot.id, depot.stationId, lineId);
  if (dirs.length === 0) return null;
  const dir: DirectionId = dirs[0];
  const stName = STATIONS[stationId]?.nameJa ?? stationId;
  return {
    id: `daily-extra-${lineId}-${depot.id}`,
    label: `${depot.nameJa}から臨時列車を投入`,
    tag: '臨時特発',
    description: `${depot.nameJa}の予備編成を ${LINES[lineId].shortName}線へ緊急投入し、${stName}駅付近の混雑を緩和します。`,
    commands: [
      {
        type: 'DISPATCH_EXTRA',
        depotId: depot.id,
        lineId,
        direction: dir,
      },
    ],
    rewardScore: 220,
    trustDelta: 7,
    crowdReliefPct: 22,
  };
}

export function buildDailyScenario(dateKey?: string): ScenarioDef {
  const resolvedKey = dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : getTodayDateKey();
  const mmdd = resolvedKey.slice(5, 7) + resolvedKey.slice(8, 10);
  const rng = createSeededRng(hashStringToSeed(`TOKYO-ATOS-23-DAILY-${resolvedKey}`));

  const periodOpt = pickItem(DAILY_PERIOD_OPTIONS, rng);
  const weatherOpt = pickItem(DAILY_WEATHER_OPTIONS, rng);
  const mainLines = LINE_ORDER.filter((id) => LINES[id].stations.length >= 6);
  const lineA = pickItem(mainLines, rng);
  const lineB = pickItem(mainLines.filter((l) => l !== lineA), rng);
  const lineC = pickItem(mainLines.filter((l) => l !== lineA && l !== lineB), rng);

  const offsets = [30, 420, 880];
  const typesPool: IncidentType[] = ['MEDICAL_EMERGENCY', 'SIGNAL_FAILURE', 'TRESPASS', 'VEHICLE_FAULT', 'HIGH_WIND'];

  const scriptedIncidents: ScriptedIncidentDef[] = [];
  const scriptedMissions: ScriptedMissionDef[] = [];
  const chosenLines: LineId[] = [lineA, lineB, lineC];

  for (let i = 0; i < 3; i += 1) {
    const lid = chosenLines[i];
    const tType = i === 0 ? 'MEDICAL_EMERGENCY' : i === 2 && weatherOpt.weather === 'HIGH_WIND' ? 'HIGH_WIND' : pickItem(typesPool, rng);
    const loc = pickIncidentLocation(tType, lid, [], rng);
    const stName = STATIONS[loc.stationId]?.nameJa ?? loc.stationId;
    const toName = loc.toStationId ? (STATIONS[loc.toStationId]?.nameJa ?? loc.toStationId) : null;
    const secLabel = toName ? `${stName}〜${toName}` : `${stName}駅`;
    const lShort = LINES[loc.lineId].shortName;
    const suspends = tType === 'VEHICLE_FAULT' || (tType === 'HIGH_WIND' && weatherOpt.windMs >= 25);
    const severity: IncidentSeverity = suspends ? 'HIGH' : tType === 'SIGNAL_FAILURE' ? 'HIGH' : 'MEDIUM';
    const durSec = i === 0 ? 180 : i === 1 ? 240 : 210;
    const title = `${lShort} ${secLabel} ${INCIDENT_TYPE_LABEL[tType]}`;

    scriptedIncidents.push({
      triggerOffsetSec: offsets[i],
      type: tType,
      severity,
      title,
      description: `デイリー課題（${resolvedKey}）${i + 1}件目の事象：${secLabel}で${INCIDENT_TYPE_LABEL[tType]}が発生。`,
      lineId: loc.lineId,
      stationId: loc.stationId,
      ...(loc.toStationId ? { toStationId: loc.toStationId } : {}),
      durationSec: durSec,
      tsrSpeedKmh: suspends ? null : tType === 'SIGNAL_FAILURE' ? 35 : 45,
      suspendsTrack: suspends,
      radioMessages: [
        {
          delayOffsetSec: 0,
          category: suspends ? 'EMERGENCY' : 'STATION',
          text: `${stName}駅より総合指令、${title}が発生しました。後続間隔の調整をお願いします。`,
        },
        {
          delayOffsetSec: durSec,
          category: 'ATOS',
          text: `【安全確認完了】${title}の現場確認が完了しました。運転再開および徐行解除が可能です。`,
        },
      ],
    });

    const lineDir = LINES[loc.lineId].directions[0];
    const choices: MissionChoice[] = [];
    const safeExtra = findSafeDepotChoice(loc.lineId, loc.stationId, rng);
    if (safeExtra) {
      choices.push(safeExtra);
    }

    if (loc.toStationId) {
      choices.push({
        id: `daily-m${i + 1}-tsr`,
        label: `${secLabel}を徐行規制し後続間隔調整`,
        tag: '間隔調整',
        description: `${secLabel}を${suspends ? 35 : 45}km/h徐行として団子運転と混雑急上昇を抑えます。`,
        commands: suspends
          ? []
          : [
              {
                type: 'SET_TSR',
                lineId: loc.lineId,
                fromStationId: loc.stationId,
                toStationId: loc.toStationId,
                direction: lineDir,
                speedKmh: 45,
                reason: 'デイリー指令・間隔調整',
              },
            ],
        rewardScore: 190,
        trustDelta: 6,
        crowdReliefPct: 12,
      });
    } else {
      choices.push({
        id: `daily-m${i + 1}-hold`,
        label: `${stName}駅で一時抑止・整理誘導`,
        tag: '安全優先',
        description: `${stName}駅（${lShort}）の駅係員を配置してホーム混雑と後続詰まりを軽減します。`,
        commands: [],
        rewardScore: 180,
        trustDelta: 6,
        crowdReliefPct: 14,
      });
    }

    choices.push({
      id: `daily-m${i + 1}-guidance`,
      label: '駅係員増員・整理誘導（無料案）',
      tag: '整理誘導',
      description: '予備編成を使わずにホーム整理誘導を実施します（1シフト3回まで）。',
      commands: [],
      rewardScore: 150,
      trustDelta: 4,
      crowdReliefPct: 12,
    });

    scriptedMissions.push({
      triggerOffsetSec: offsets[i] + 5,
      kind: i === 0 ? 'INCIDENT_RESPONSE' : 'CROWD_RELIEF',
      urgency: i === 1 ? 'HIGH' : 'NORMAL',
      title: `デイリー要請${i + 1}: ${stName}周辺 輸送調整`,
      requester: `${stName}駅長`,
      situationSummary: `${title}に伴い、${lShort}線の遅延波及と${stName}駅ホーム混雑の抑制が求められています。`,
      speechText: `${stName}駅長より総合指令。${lShort}線で${INCIDENT_TYPE_LABEL[tType]}が発生しました。輸送調整をお願いします。`,
      assistantHint: `安全確認完了まで無理な再開は避け、右上パネルで方針を決定してください。`,
      lineId: loc.lineId,
      stationId: loc.stationId,
      timeLimitSec: 180,
      choices,
    });
  }

  return {
    id: `daily-${resolvedKey}`,
    code: `DY-${mmdd}`,
    difficulty: weatherOpt.weather === 'HIGH_WIND' ? '上級' : '中級',
    title: `日替わり指令 ${resolvedKey.slice(5).replace('-', '/')}`,
    subtitle: `${periodOpt.label}・${weatherOpt.label}（${LINES[lineA].shortName} / ${LINES[lineB].shortName} / ${LINES[lineC].shortName}）`,
    description: `毎日同じ日付シードで生成される25分間の共通チャレンジです。初回クリアでキャリア経験値 +150 XP ボーナスを獲得できます。`,
    period: periodOpt.period,
    startTimeSec: periodOpt.startTimeSec,
    durationSec: 1500,
    initialWeather: weatherOpt.weather,
    initialWindMs: weatherOpt.windMs,
    initialPrecipitationMmH: weatherOpt.precipMmH,
    scriptedIncidents,
    scriptedMissions,
    focusLineIds: chosenLines,
    focusStationId: scriptedIncidents[0].stationId ?? 'tokyo',
    objectives: [
      `${LINES[lineA].shortName}・${LINES[lineB].shortName}・${LINES[lineC].shortName}線の3件の障害に対応`,
      '重大保安事故ゼロ・入場規制ゼロで25分間完走',
      '2段階決着ボーナスを回収して高スコアを狙う',
    ],
    gradeThresholds: {
      'S+': { minScore: 90, minOnTimePct: 90, maxAvgDelayMin: 1.5, minScorePoints: 900, maxPeakCrowdPct: 80, maxExpiredMissions: 0, maxEntryRestrictions: 0 },
      S: { minScore: 84, minOnTimePct: 84, maxAvgDelayMin: 2.5, maxExpiredMissions: 0 },
      A: { minScore: 76, minOnTimePct: 76, maxAvgDelayMin: 4.0, maxExpiredMissions: 1 },
      B: { minScore: 66, minOnTimePct: 65, maxAvgDelayMin: 6.0 },
      C: { minScore: 52, minOnTimePct: 50, maxAvgDelayMin: 9.0 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    recommendedSpeed: 2,
    isDaily: true,
    dailyDateKey: resolvedKey,
    dailyModifierLabel: `${periodOpt.label} / ${weatherOpt.label}`,
    recommendedRankId: weatherOpt.weather === 'HIGH_WIND' ? 'DISPATCHER' : 'ASSISTANT',
  };
}
