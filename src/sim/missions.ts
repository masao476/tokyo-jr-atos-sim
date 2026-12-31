/**
 * TOKYO ATOS-23 — Dispatch Mission & Assistant Advice System (src/sim/missions.ts)
 *
 * シナリオ内スクリプト指令要請・主要ハブ混雑緊急要請の生成、制限時間管理、
 * 選択肢実行（車両基地ハード制約含む）、手動対応モードと manualSteps チェックリスト追跡、
 * コンボスコア計算、および初心者向け状況別アドバイス生成を純粋 TypeScript で実装する。
 *
 * NOTE: ZERO DOM / React / window / AudioContext imports.
 */

import type {
  AudioEvent,
  DepotDef,
  DirectionId,
  DispatchCommand,
  DispatchMission,
  DispatchResult,
  IncidentState,
  KpiSnapshot,
  LineId,
  ManualMissionStep,
  MissionChoice,
  MissionKind,
  MissionSettlement,
  MissionUrgency,
  RadioCategory,
  ScenarioDef,
  ScorePopupEvent,
  ScriptedMissionDef,
  SettlementGoalKind,
  SpeechQueueItem,
  ThroughServiceKey,
  TrackNetwork,
  TrainState,
} from './types';
import type { CrowdManager } from './crowding';
import { LINES } from './data/lines';
import { DEPOT_LIST, PASSENGER_STATION_IDS, STATIONS } from './data/stations';
import { getValidDirectionsForDepot, resolveDepotSpawnStationId } from './dispatch';

// ============================================================================
// 1. Exported Result Types & Tuning Constants
// ============================================================================

export interface SettlementEvalContext {
  stationPassCounts: ReadonlyMap<string, number>;
  stationExtraArrivalCounts: ReadonlyMap<string, number>;
  safetyViolations: number;
}

export interface MissionStepResult {
  newMissions: DispatchMission[];
  expiredMissions: DispatchMission[];
  achievedSettlements: DispatchMission[];
  trustDelta: number;
  scoreDelta: number;
  audioEvents: AudioEvent[];
  speechItems: SpeechQueueItem[];
  popups: ScorePopupEvent[];
  logs: Array<{
    category: RadioCategory;
    lineId: LineId | null;
    stationId: string | null;
    text: string;
    tone?: 'NORMAL' | 'POSITIVE' | 'CRITICAL';
  }>;
}

export interface MissionResolveResult {
  ok: boolean;
  code: string;
  message: string;
  scoreDelta: number;
  trustDelta: number;
  comboAfter: number;
  audioCue: AudioEvent;
  popups: ScorePopupEvent[];
  speechItem?: SpeechQueueItem;
  crowdReliefs: Array<{ stationId: string; pct: number }>;
}

/** 同時アクティブミッション上限 */
export const MAX_CONCURRENT_ACTIVE_MISSIONS = 3;

/** 動的混雑緊急要請のトリガーしきい値（%） */
export const DYNAMIC_CROWD_TRIGGER_PCT = 80;

/** 動的混雑緊急要請の駅別クールダウン（シム秒） */
export const DYNAMIC_CROWD_COOLDOWN_SEC = 240;

/** 動的混雑緊急要請の制限時間（シム秒） */
export const DYNAMIC_CROWD_TIME_LIMIT_SEC = 180;

/** 手動対応モード移行時の延長時間（シム秒） */
export const MANUAL_MODE_EXTRA_TIME_SEC = 30;

/** 手動指令マッチング成功時のプロボーナススコア */
export const MANUAL_RESOLUTION_BONUS_SCORE = 150;

/** 手動手順（manualSteps）1工程達成ごとの部分スコア */
export const MANUAL_STEP_PROGRESS_SCORE = 40;

/** コンボ1段あたりの報酬スコア加算率 */
export const COMBO_SCORE_STEP = 0.2;

/** ミッション失効時の信頼度ペナルティ・混雑悪化（%） */
export const EXPIRED_TRUST_DELTA = -22;
export const EXPIRED_CROWD_SPIKE_PCT = 14;

/** 駅係員増員・整理誘導（無料案）の1シフト上限回数および再使用クールダウン */
export const MAX_CROWD_GUIDANCE_PER_SHIFT = 3;
export const CROWD_GUIDANCE_COOLDOWN_SEC = 180;

/** 動的混雑緊急要請の選択肢パラメータ */
export const DYNAMIC_CROWD_MISSION_REWARDS = {
  EXTRA_DISPATCH_SCORE: 240,
  EXTRA_DISPATCH_TRUST: 7,
  EXTRA_DISPATCH_RELIEF_PCT: 26,
  GUIDE_SCORE: 150,
  GUIDE_TRUST: 4,
  GUIDE_RELIEF_PCT: 12,
  MANUAL_SCORE: 320,
  MANUAL_TRUST: 9,
} as const;

const POPUP_DURATION_REAL_SEC = 3.2;

const DYNAMIC_CROWD_MANUAL_COMMANDS: Array<DispatchCommand['type']> = [
  'DISPATCH_EXTRA',
  'RESUME_STATION',
  'CHANGE_PLATFORM',
  'SHORT_TURN',
];

// ============================================================================
// 2. Internal Helpers
// ============================================================================

function formatStationLabel(stationId: string): string {
  const st = STATIONS[stationId];
  if (!st) return stationId;
  return st.isJunction ? st.nameJa : `${st.nameJa}駅`;
}

function getStationCoords(stationId: string): { x: number; y: number } {
  const st = STATIONS[stationId];
  return { x: st ? st.x : 1200, y: st ? st.y : 900 };
}

function distanceSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

function getLinesServingStation(stationId: string): LineId[] {
  const st = STATIONS[stationId];
  const result: LineId[] = [];
  if (st) {
    for (const key of Object.keys(st.numbers) as LineId[]) {
      if (LINES[key]) {
        result.push(key);
      }
    }
  }
  if (result.length === 0) {
    for (const line of Object.values(LINES)) {
      if (line.stations.includes(stationId)) {
        result.push(line.id);
      }
    }
  }
  return result;
}

function isSafetyLockedIncident(inc: IncidentState): boolean {
  return (
    Boolean(inc.active && !inc.resolved) &&
    ((Boolean(inc.requiresSafetyClearance) && !inc.safetyCleared) ||
      Boolean(inc.protectionRadioActive) ||
      Boolean(inc.suspendsTrack))
  );
}

function findSafetyLockingIncidentForStation(
  stationId: string,
  activeIncidents: IncidentState[],
): IncidentState | undefined {
  return activeIncidents.find(
    (inc) =>
      isSafetyLockedIncident(inc) &&
      (inc.stationId === stationId || inc.toStationId === stationId),
  );
}

function resolveDepotDirectionTowardStation(
  depot: DepotDef,
  lineId: LineId,
  targetStationId: string,
): DirectionId {
  const validDirs = getValidDirectionsForDepot(depot.id, depot.stationId, lineId);
  const line = LINES[lineId];
  if (!line) return validDirs[0] ?? 'DOWN';
  const spawnId = resolveDepotSpawnStationId(depot.id, depot.stationId, lineId);
  const spawnIdx = spawnId ? line.stations.indexOf(spawnId) : -1;
  const targetIdx = line.stations.indexOf(targetStationId);
  if (spawnIdx === -1 || targetIdx === -1 || spawnIdx === targetIdx) {
    return validDirs[0] ?? line.directions[0];
  }
  if (line.isLoop) {
    const n = line.stations.length;
    const cwDist = (targetIdx - spawnIdx + n) % n;
    const ccwDist = (spawnIdx - targetIdx + n) % n;
    const preferred: DirectionId = cwDist <= ccwDist ? 'CW' : 'CCW';
    return validDirs.includes(preferred) ? preferred : validDirs[0] ?? 'CW';
  }
  const preferred: DirectionId = spawnIdx < targetIdx ? 'DOWN' : 'UP';
  return validDirs.includes(preferred) ? preferred : validDirs[0] ?? line.directions[0];
}

function findNearestDepotForStation(
  stationId: string,
  candidateLines: LineId[],
  network?: TrackNetwork
): { depot: DepotDef; lineId: LineId } | null {
  const coords = getStationCoords(stationId);
  const lineSet = new Set<LineId>(candidateLines);

  const sortedDepots = [...DEPOT_LIST].sort(
    (a, b) =>
      distanceSq(coords.x, coords.y, a.x, a.y) - distanceSq(coords.x, coords.y, b.x, b.y)
  );

  // 1) 予備編成あり・クールダウン完了 かつ 対象路線対応の最寄り基地
  if (network) {
    for (const depot of sortedDepots) {
      const runtime = network.depots[depot.id];
      if (!runtime || runtime.spareCount <= 0 || runtime.cooldownRemainingSec > 0) continue;
      const lineId = depot.supportedLines.find((id) => lineSet.has(id));
      if (lineId) {
        return { depot, lineId };
      }
    }
  }

  // 2) network未指定または出区不可時でも対象路線の最寄り基地を紐付ける
  for (const depot of sortedDepots) {
    const lineId = depot.supportedLines.find((id) => lineSet.has(id));
    if (lineId) {
      return { depot, lineId };
    }
  }

  // 3) 対応基地なし
  return null;
}

function findFallbackReadyDepotForLine(
  lineId: LineId,
  preferredStationId: string,
  network: TrackNetwork,
  spareAdjust: Map<string, number>,
): { depot: DepotDef; direction: DirectionId } | null {
  const coords = getStationCoords(preferredStationId);
  const sorted = [...DEPOT_LIST].sort(
    (a, b) =>
      distanceSq(coords.x, coords.y, a.x, a.y) - distanceSq(coords.x, coords.y, b.x, b.y),
  );
  for (const depot of sorted) {
    if (!depot.supportedLines.includes(lineId)) continue;
    const runtime = network.depots[depot.id];
    const remaining = (runtime?.spareCount ?? 0) - (spareAdjust.get(depot.id) ?? 0);
    if (!runtime || remaining <= 0 || runtime.cooldownRemainingSec > 0) continue;
    return {
      depot,
      direction: resolveDepotDirectionTowardStation(depot, lineId, preferredStationId),
    };
  }
  return null;
}

function cloneChoice(choice: MissionChoice): MissionChoice {
  return {
    ...choice,
    commands: choice.commands.map((cmd) => ({ ...cmd })),
  };
}

function cloneManualStep(step: ManualMissionStep): ManualMissionStep {
  return {
    ...step,
    commandTypes: [...step.commandTypes],
  };
}

function cloneMission(mission: DispatchMission): DispatchMission {
  return {
    ...mission,
    choices: mission.choices.map(cloneChoice),
    manualMatchCommands: mission.manualMatchCommands
      ? [...mission.manualMatchCommands]
      : undefined,
    manualSteps: mission.manualSteps?.map(cloneManualStep),
    settlement: mission.settlement ? { ...mission.settlement } : undefined,
  };
}

function inferSpeakerRole(
  requester: string,
  kind: MissionKind,
  urgency: MissionUrgency
): SpeechQueueItem['speakerRole'] {
  if (urgency === 'CRITICAL' || kind === 'WEATHER_SAFETY') {
    return 'EMERGENCY';
  }
  if (requester.includes('運転士')) {
    return 'DRIVER';
  }
  if (requester.includes('ATOS') || requester.includes('指令')) {
    return 'ATOS';
  }
  return 'STATION';
}

function urgencyToSpeechPriority(urgency: MissionUrgency): SpeechQueueItem['priority'] {
  if (urgency === 'CRITICAL') return 'EMERGENCY';
  if (urgency === 'HIGH') return 'HIGH';
  return 'NORMAL';
}

const THROUGH_SERVICE_LINES: Record<ThroughServiceKey, LineId[]> = {
  UENO_TOKYO: ['JT', 'JJ'],
  SOBU_YOKOSUKA: ['JO', 'JB'],
  SHONAN_SHINJUKU: ['JS', 'JA'],
  OCHANOMIZU_CROSSOVER: ['JC', 'JB'],
  KEIHIN_RAPID_SUSPEND: ['JK'],
};

const THROUGH_SERVICE_STATIONS: Record<ThroughServiceKey, string[]> = {
  UENO_TOKYO: ['akabane', 'oku', 'ueno', 'tokyo', 'shimbashi', 'shinagawa'],
  SOBU_YOKOSUKA: ['kinshicho', 'tokyo', 'shimbashi', 'shinagawa', 'hebikubo-jn'],
  SHONAN_SHINJUKU: ['akabane', 'ikebukuro', 'shinjuku', 'shibuya', 'osaki', 'hebikubo-jn'],
  OCHANOMIZU_CROSSOVER: ['nakano', 'shinjuku', 'yotsuya', 'ochanomizu', 'tokyo'],
  KEIHIN_RAPID_SUSPEND: ['akabane', 'higashi-jujo', 'ueno', 'tokyo', 'shinagawa', 'kamata'],
};

function doesTrainMatchMission(
  trainId: string,
  mission: DispatchMission,
  trainsById?: Record<string, TrainState>
): boolean {
  if (!trainsById) return false;
  const train = trainsById[trainId];
  if (!train) return false;
  if (mission.lineId !== null && train.lineId === mission.lineId) return true;
  return train.currentStationId === mission.stationId || train.nextStationId === mission.stationId;
}

function doesCommandMatchManualStep(
  cmd: DispatchCommand,
  step: ManualMissionStep,
  trainsById?: Record<string, TrainState>
): boolean {
  if (!step.commandTypes.includes(cmd.type)) {
    return false;
  }

  const trainId = 'trainId' in cmd && typeof cmd.trainId === 'string' ? cmd.trainId : undefined;
  const train = trainId ? trainsById?.[trainId] : undefined;

  const isSectionCmd =
    cmd.type === 'SET_TSR' || cmd.type === 'SUSPEND_SECTION' || cmd.type === 'RESUME_SECTION';
  if (step.targetToStationId && isSectionCmd) {
    if (step.targetStationId) {
      const matchForward =
        cmd.fromStationId === step.targetStationId && cmd.toStationId === step.targetToStationId;
      const matchReverse =
        cmd.fromStationId === step.targetToStationId && cmd.toStationId === step.targetStationId;
      if (!matchForward && !matchReverse) {
        return false;
      }
    } else if (
      cmd.fromStationId !== step.targetToStationId &&
      cmd.toStationId !== step.targetToStationId
    ) {
      return false;
    }
  } else if (step.targetStationId) {
    const target = step.targetStationId;
    const directStationMatch =
      ('stationId' in cmd && cmd.stationId === target) ||
      ('fromStationId' in cmd && cmd.fromStationId === target) ||
      ('toStationId' in cmd && cmd.toStationId === target) ||
      ('turnStationId' in cmd && cmd.turnStationId === target);
    const trainStationMatch =
      train !== undefined &&
      (train.currentStationId === target || train.nextStationId === target);
    const dispatchExtraStationMatch =
      cmd.type === 'DISPATCH_EXTRA' && LINES[cmd.lineId].stations.includes(target);
    const throughServiceStationMatch =
      cmd.type === 'SET_THROUGH_SERVICE' && THROUGH_SERVICE_STATIONS[cmd.key].includes(target);

    if (
      !directStationMatch &&
      !trainStationMatch &&
      !dispatchExtraStationMatch &&
      !throughServiceStationMatch
    ) {
      return false;
    }
  }

  if (step.targetLineId) {
    const targetLine = step.targetLineId;
    const directLineMatch = 'lineId' in cmd && cmd.lineId === targetLine;
    const unscopedStationLineMatch =
      (cmd.type === 'HOLD_STATION' || cmd.type === 'RESUME_STATION') &&
      !cmd.lineId &&
      Boolean(LINES[targetLine]?.stations.includes(cmd.stationId));
    const trainLineMatch = train !== undefined && train.lineId === targetLine;
    const throughServiceLineMatch =
      cmd.type === 'SET_THROUGH_SERVICE' && THROUGH_SERVICE_LINES[cmd.key].includes(targetLine);
    if (
      !directLineMatch &&
      !unscopedStationLineMatch &&
      !trainLineMatch &&
      !throughServiceLineMatch
    ) {
      return false;
    }
  }

  if (step.targetDirection) {
    const targetDirection = step.targetDirection;
    const directDirectionMatch = 'direction' in cmd && cmd.direction === targetDirection;
    const trainDirectionMatch = train !== undefined && train.direction === targetDirection;
    if (!directDirectionMatch && !trainDirectionMatch) {
      return false;
    }
  }

  if (step.requireCaution25) {
    const caution25 = (cmd as { caution25?: boolean }).caution25 === true;
    if (!caution25) {
      return false;
    }
  }

  if (step.tsrMode && cmd.type === 'SET_TSR') {
    if (step.tsrMode === 'SET' && (cmd.speedKmh === null || cmd.speedKmh <= 0)) {
      return false;
    }
    if (step.tsrMode === 'CLEAR' && cmd.speedKmh !== null) {
      return false;
    }
  }

  if (cmd.type === 'SET_THROUGH_SERVICE') {
    if (step.throughServiceKey && cmd.key !== step.throughServiceKey) {
      return false;
    }
    if (
      step.throughServiceActive !== undefined &&
      cmd.active !== step.throughServiceActive
    ) {
      return false;
    }
  }

  if (step.junctionPriorityModes && cmd.type === 'SET_JUNCTION_PRIORITY') {
    if (!step.junctionPriorityModes.includes(cmd.mode)) {
      return false;
    }
  }

  return true;
}

function doesCommandMatchMission(
  cmd: DispatchCommand,
  mission: DispatchMission,
  trainsById?: Record<string, TrainState>
): boolean {
  if (!mission.manualMatchCommands || !mission.manualMatchCommands.includes(cmd.type)) {
    return false;
  }

  switch (cmd.type) {
    case 'HOLD_STATION':
    case 'RESUME_STATION':
    case 'CHANGE_PLATFORM':
    case 'MANUAL_SET_ROUTE':
    case 'MANUAL_RELEASE_ROUTE':
    case 'MANUAL_TOGGLE_SIGNAL_HOLD':
    case 'SET_JUNCTION_PRIORITY':
      return cmd.stationId === mission.stationId;

    case 'SUSPEND_SECTION':
    case 'RESUME_SECTION':
    case 'SET_TSR':
      return (
        cmd.fromStationId === mission.stationId ||
        cmd.toStationId === mission.stationId ||
        (mission.lineId !== null && cmd.lineId === mission.lineId)
      );

    case 'SHORT_TURN':
      if (cmd.turnStationId === mission.stationId) return true;
      return (
        mission.lineId !== null && LINES[mission.lineId].stations.includes(cmd.turnStationId)
      );

    case 'DISPATCH_EXTRA':
      if (mission.lineId !== null && cmd.lineId === mission.lineId) return true;
      return LINES[cmd.lineId].stations.includes(mission.stationId);

    case 'SET_THROUGH_SERVICE': {
      const affectedLines = THROUGH_SERVICE_LINES[cmd.key];
      const affectedStations = THROUGH_SERVICE_STATIONS[cmd.key];
      if (mission.lineId !== null && affectedLines.includes(mission.lineId)) return true;
      return affectedStations.includes(mission.stationId);
    }

    case 'HOLD_TRAIN':
    case 'RESUME_TRAIN':
    case 'SET_OVERTAKE':
    case 'CANCEL_TRAIN':
      return doesTrainMatchMission(cmd.trainId, mission, trainsById);
  }
}

// ============================================================================
// 3. MissionManager
// ============================================================================

export class MissionManager {
  private missions: DispatchMission[] = [];
  private scriptedQueue: ScriptedMissionDef[] = [];
  private firedScriptedIndices = new Set<number>();
  private lastCrowdMissionByStation = new Map<string, number>();
  private manualExtendedMissionIds = new Set<string>();
  private crowdGuidanceUsedCount = 0;
  private lastCrowdGuidanceSec = -Infinity;
  private startTimeSec = 28800;
  private seqCounter = 1;

  private nextId(prefix: string): string {
    const id = `${prefix}-${this.seqCounter}`;
    this.seqCounter += 1;
    return id;
  }

  /** シナリオ（またはフリーモード null）でミッション管理状態を初期化する */
  init(scenario: ScenarioDef | null, startTimeSec: number): void {
    this.missions = [];
    this.scriptedQueue = scenario?.scriptedMissions ? [...scenario.scriptedMissions] : [];
    this.firedScriptedIndices.clear();
    this.lastCrowdMissionByStation.clear();
    this.manualExtendedMissionIds.clear();
    this.crowdGuidanceUsedCount = 0;
    this.lastCrowdGuidanceSec = -Infinity;
    this.startTimeSec = startTimeSec;
    this.seqCounter = 1;
  }

  getCrowdGuidanceBudget(simTimeSec: number): {
    remaining: number;
    max: number;
    cooldownSec: number;
  } {
    const remaining = Math.max(0, MAX_CROWD_GUIDANCE_PER_SHIFT - this.crowdGuidanceUsedCount);
    const elapsed = simTimeSec - this.lastCrowdGuidanceSec;
    const cooldownSec =
      Number.isFinite(elapsed) && elapsed < CROWD_GUIDANCE_COOLDOWN_SEC
        ? Math.max(0, Math.ceil(CROWD_GUIDANCE_COOLDOWN_SEC - elapsed))
        : 0;
    return {
      remaining,
      max: MAX_CROWD_GUIDANCE_PER_SHIFT,
      cooldownSec,
    };
  }

  private getActiveMissionRefs(): DispatchMission[] {
    return this.missions.filter(
      (m) => m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING'
    );
  }

  getMissions(): DispatchMission[] {
    return this.missions.map(cloneMission);
  }

  getActiveMissions(): DispatchMission[] {
    return this.getActiveMissionRefs().map(cloneMission);
  }

  getStats(): { resolved: number; expired: number; totalTriggered: number } {
    let resolved = 0;
    let expired = 0;
    for (const mission of this.missions) {
      if (mission.status === 'RESOLVED') resolved += 1;
      else if (mission.status === 'EXPIRED') expired += 1;
    }
    return {
      resolved,
      expired,
      totalTriggered: this.missions.length,
    };
  }

  getSettlementStats(): { achieved: number; total: number; verifying: number } {
    let achieved = 0;
    let total = 0;
    let verifying = 0;
    for (const mission of this.missions) {
      const s = mission.settlement;
      if (!s) continue;
      total += 1;
      if (s.status === 'ACHIEVED') achieved += 1;
      else if (s.status === 'VERIFYING') verifying += 1;
    }
    return { achieved, total, verifying };
  }

  private createSettlement(
    mission: DispatchMission,
    choice: MissionChoice | undefined,
    simTimeSec: number,
    crowdManager?: CrowdManager,
    settlementCtx?: SettlementEvalContext,
  ): MissionSettlement | undefined {
    // 消極・信頼低下の選択には第2段階ボーナス検証を付けない
    if (choice && choice.trustDelta < 0) return undefined;

    const cmdTypes = new Set<DispatchCommand['type']>();
    if (choice) {
      for (const c of choice.commands) cmdTypes.add(c.type);
    } else if (mission.manualSteps && mission.manualSteps.length > 0) {
      for (const st of mission.manualSteps) {
        for (const ct of st.commandTypes) cmdTypes.add(ct);
      }
    } else if (mission.manualMatchCommands) {
      for (const ct of mission.manualMatchCommands) cmdTypes.add(ct);
    }

    const baseCrowd = Math.round(crowdManager?.getState(mission.stationId)?.crowdPct ?? 55);
    const basePass = settlementCtx?.stationPassCounts.get(mission.stationId) ?? 0;
    const baseViolations = settlementCtx?.safetyViolations ?? 0;

    let goalKind: SettlementGoalKind = 'CONTAINMENT';
    if (cmdTypes.has('DISPATCH_EXTRA') || choice?.id === 'extra-dispatch') {
      goalKind = 'EXTRA_ARRIVAL';
    } else if (
      mission.kind === 'CROWD_RELIEF' ||
      choice?.id === 'crowd-guidance' ||
      cmdTypes.has('CHANGE_PLATFORM') ||
      cmdTypes.has('SHORT_TURN')
    ) {
      goalKind = 'CROWD_DROP';
    } else if (
      cmdTypes.has('RESUME_STATION') ||
      cmdTypes.has('RESUME_SECTION') ||
      cmdTypes.has('RESUME_TRAIN') ||
      (choice?.commands.some((c) => c.type === 'SET_TSR' && c.speedKmh === null) ?? false)
    ) {
      goalKind = 'FLOW_RECOVERY';
    }

    if (goalKind === 'EXTRA_ARRIVAL') {
      const targetCrowd = Math.min(72, Math.max(45, baseCrowd - 8));
      const baseExtra = settlementCtx?.stationExtraArrivalCounts.get(mission.stationId) ?? 0;
      return {
        goalKind,
        goalLabel: `臨時列車到着 または 混雑 ${targetCrowd}% 以下へ緩和`,
        status: 'VERIFYING',
        startedAtSec: simTimeSec,
        durationSec: 150,
        remainingSec: 150,
        progressPct: 0,
        currentValueLabel: `現在混雑 ${baseCrowd}% / 臨時着 ${0}本`,
        bonusScore: 150,
        bonusTrust: 4,
        baselineCrowdPct: baseCrowd,
        targetCrowdPct: targetCrowd,
        baselineTrainPassCount: baseExtra,
        targetTrainPassCount: baseExtra + 1,
        baselineSafetyViolations: baseViolations,
      };
    }

    if (goalKind === 'CROWD_DROP') {
      const targetCrowd = Math.min(72, Math.max(42, baseCrowd - 6));
      return {
        goalKind,
        goalLabel: baseCrowd < 60
          ? '規制なし・混雑 60% 未満を60秒維持'
          : `入場規制なし・混雑 ${targetCrowd}% 以下へ緩和`,
        status: 'VERIFYING',
        startedAtSec: simTimeSec,
        durationSec: baseCrowd < 60 ? 60 : 120,
        remainingSec: baseCrowd < 60 ? 60 : 120,
        progressPct: 0,
        currentValueLabel: `現在混雑 ${baseCrowd}%（目標 ${targetCrowd}%以下）`,
        bonusScore: 130,
        bonusTrust: 3,
        baselineCrowdPct: baseCrowd,
        targetCrowdPct: targetCrowd,
        baselineSafetyViolations: baseViolations,
      };
    }

    if (goalKind === 'FLOW_RECOVERY') {
      return {
        goalKind,
        goalLabel: '無事故で列車 2 本以上の通過・到着を確認',
        status: 'VERIFYING',
        startedAtSec: simTimeSec,
        durationSec: 120,
        remainingSec: 120,
        progressPct: 0,
        currentValueLabel: '再開後通過 0 / 2本',
        bonusScore: 140,
        bonusTrust: 4,
        baselineTrainPassCount: basePass,
        targetTrainPassCount: basePass + 2,
        baselineSafetyViolations: baseViolations,
      };
    }

    return {
      goalKind: 'CONTAINMENT',
      goalLabel: '90秒間 入場規制ゼロ・保安違反ゼロを維持',
      status: 'VERIFYING',
      startedAtSec: simTimeSec,
      durationSec: 90,
      remainingSec: 90,
      progressPct: 0,
      currentValueLabel: '安定維持 0 / 90秒',
      bonusScore: 120,
      bonusTrust: 3,
      baselineSafetyViolations: baseViolations,
    };
  }

  /** 1ステップ分のスクリプト要請発火・期限減算・失効・第2段階検証・動的混雑要請生成を行う */
  step(
    dtSec: number,
    simTimeSec: number,
    crowdManager: CrowdManager,
    trainsById: Record<string, TrainState>,
    activeIncidents: IncidentState[],
    network?: TrackNetwork,
    settlementCtx?: SettlementEvalContext,
  ): MissionStepResult {
    const newMissions: DispatchMission[] = [];
    const expiredMissions: DispatchMission[] = [];
    const achievedSettlements: DispatchMission[] = [];
    const audioEvents: AudioEvent[] = [];
    const speechItems: SpeechQueueItem[] = [];
    const popups: ScorePopupEvent[] = [];
    const logs: MissionStepResult['logs'] = [];

    let trustDelta = 0;
    let scoreDelta = 0;
    const validDt = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;

    // 1) 既存アクティブミッションの残り時間を減算し、期限超過を処理
    for (const mission of this.missions) {
      if (mission.status !== 'ACTIVE' && mission.status !== 'MANUAL_TRACKING') continue;
      if (validDt <= 0) continue;

      mission.remainingSec = Math.max(0, mission.remainingSec - validDt);
      if (mission.remainingSec <= 0) {
        mission.status = 'EXPIRED';
        mission.outcomeText = '期限超過により要請が失効しました';
        trustDelta += EXPIRED_TRUST_DELTA;
        crowdManager.applyCrowdSpike(mission.stationId, EXPIRED_CROWD_SPIKE_PCT);
        expiredMissions.push(mission);

        audioEvents.push('MISSION_FAIL');

        const stationLabel = formatStationLabel(mission.stationId);
        const coords = getStationCoords(mission.stationId);

        speechItems.push({
          id: this.nextId('speech'),
          category: 'MISSION',
          priority: 'EMERGENCY',
          speakerRole: 'EMERGENCY',
          text: `時間切れです。${stationLabel}の指令要請が失効しました。混雑が悪化しています。`,
          simTimeSec,
        });

        popups.push({
          id: this.nextId('popup'),
          x: coords.x,
          y: coords.y - 26,
          text: `期限超過 信頼度${EXPIRED_TRUST_DELTA}`,
          tone: 'BAD',
          createdAtSimSec: simTimeSec,
          durationRealSec: POPUP_DURATION_REAL_SEC,
        });

        logs.push({
          category: 'EMERGENCY',
          lineId: mission.lineId,
          stationId: mission.stationId,
          text: `【期限超過】${mission.title}（${stationLabel}）が時間切れとなり、ホーム混雑が+${EXPIRED_CROWD_SPIKE_PCT}%悪化しました。`,
          tone: 'CRITICAL',
        });
      }
    }

    // 1.5) 2段階決着ミッション（Stage 2 現場効果検証）進行評価
    if (validDt > 0) {
      for (const mission of this.missions) {
        const s = mission.settlement;
        if (mission.status !== 'RESOLVED' || !s || s.status !== 'VERIFYING') continue;

        s.remainingSec = Math.max(0, s.remainingSec - validDt);
        const elapsedSec = Math.max(0, s.durationSec - s.remainingSec);
        const crowdState = crowdManager.getState(mission.stationId);
        const curCrowd = Math.round(crowdState?.crowdPct ?? 0);
        const entryRestricted = Boolean(crowdState?.entryRestricted);
        const curViolations = settlementCtx?.safetyViolations ?? 0;
        const violatedSinceStart = curViolations > (s.baselineSafetyViolations ?? 0);

        let achieved = false;
        let failedEarly = false;

        if (s.goalKind === 'EXTRA_ARRIVAL') {
          const curExtra = settlementCtx?.stationExtraArrivalCounts.get(mission.stationId) ?? 0;
          const extraArrived = Math.max(0, curExtra - (s.baselineTrainPassCount ?? 0));
          const targetCrowd = s.targetCrowdPct ?? 70;
          const baseCrowd = s.baselineCrowdPct ?? Math.max(targetCrowd + 8, curCrowd);
          const dropDenom = Math.max(1, baseCrowd - targetCrowd);
          const dropPct = Math.max(0, Math.min(100, ((baseCrowd - curCrowd) / dropDenom) * 100));
          s.progressPct = extraArrived >= 1 || curCrowd <= targetCrowd ? 100 : Math.round(dropPct);
          s.currentValueLabel = `現在混雑 ${curCrowd}%（目標 ${targetCrowd}%以下）/ 臨時着 ${extraArrived}本`;
          achieved = s.progressPct >= 100 && !entryRestricted;
        } else if (s.goalKind === 'CROWD_DROP') {
          const baseCrowd = s.baselineCrowdPct ?? 70;
          const targetCrowd = s.targetCrowdPct ?? 60;
          if (baseCrowd < 60) {
            const pct = curCrowd < 60 && !entryRestricted
              ? Math.round((elapsedSec / Math.max(1, s.durationSec)) * 100)
              : 0;
            s.progressPct = Math.min(100, pct);
            s.currentValueLabel = `現在混雑 ${curCrowd}%（60%未満維持 ${Math.round(elapsedSec)}/${s.durationSec}秒）`;
            achieved = s.remainingSec <= 0 && curCrowd < 60 && !entryRestricted;
          } else {
            const denom = Math.max(1, baseCrowd - targetCrowd);
            const dropPct = Math.max(0, Math.min(100, ((baseCrowd - curCrowd) / denom) * 100));
            s.progressPct = Math.round(dropPct);
            s.currentValueLabel = `現在混雑 ${curCrowd}%（目標 ${targetCrowd}%以下）`;
            achieved = !entryRestricted && curCrowd <= targetCrowd;
          }
        } else if (s.goalKind === 'FLOW_RECOVERY') {
          const curPass = settlementCtx?.stationPassCounts.get(mission.stationId) ?? 0;
          const passed = Math.max(0, curPass - (s.baselineTrainPassCount ?? 0));
          const needed = Math.max(1, (s.targetTrainPassCount ?? 2) - (s.baselineTrainPassCount ?? 0));
          s.progressPct = Math.min(100, Math.round((passed / needed) * 100));
          s.currentValueLabel = `再開後通過 ${Math.min(passed, needed)} / ${needed}本`;
          if (violatedSinceStart) failedEarly = true;
          else achieved = passed >= needed;
        } else {
          // CONTAINMENT
          if (violatedSinceStart || entryRestricted) {
            failedEarly = true;
          }
          s.progressPct = Math.min(100, Math.round((elapsedSec / Math.max(1, s.durationSec)) * 100));
          s.currentValueLabel = `安定維持 ${Math.round(elapsedSec)} / ${s.durationSec}秒`;
          achieved = !failedEarly && s.remainingSec <= 0;
        }

        const stationLabel = formatStationLabel(mission.stationId);
        const coords = getStationCoords(mission.stationId);

        if (achieved) {
          s.status = 'ACHIEVED';
          s.progressPct = 100;
          s.completedAtSec = simTimeSec;
          s.resultSummary = `${stationLabel}で現場効果を確認しました（+${s.bonusScore}pt / 信頼+${s.bonusTrust}）`;
          scoreDelta += s.bonusScore;
          trustDelta += s.bonusTrust;
          achievedSettlements.push(mission);

          audioEvents.push('RECOVERY_CHIME');
          popups.push({
            id: this.nextId('popup'),
            x: coords.x,
            y: coords.y - 28,
            text: `+${s.bonusScore} 現場効果達成`,
            tone: 'GOOD',
            createdAtSimSec: simTimeSec,
            durationRealSec: POPUP_DURATION_REAL_SEC,
          });
          logs.push({
            category: 'STATION',
            lineId: mission.lineId,
            stationId: mission.stationId,
            text: `【現場効果達成】${mission.title}（${stationLabel}）の検証目標を達成！ボーナス +${s.bonusScore}pt / 信頼+${s.bonusTrust}`,
            tone: 'POSITIVE',
          });
          speechItems.push({
            id: this.nextId('speech'),
            category: 'STATION',
            priority: 'NORMAL',
            speakerRole: inferSpeakerRole(mission.requester, mission.kind, 'NORMAL'),
            text: `${stationLabel}より報告。先ほどの手配で現場の改善を確認しました。ありがとうございました。`,
            simTimeSec,
          });
        } else if (failedEarly || s.remainingSec <= 0) {
          s.status = 'PARTIAL';
          s.completedAtSec = simTimeSec;
          s.resultSummary = failedEarly
            ? '検証期間中に規制・違反が発生したため部分評価で終了しました。'
            : '検証期間内に目標値へ届かず部分評価で終了しました。';
          logs.push({
            category: 'ATOS',
            lineId: mission.lineId,
            stationId: mission.stationId,
            text: `【効果検証終了】${mission.title}（${stationLabel}）：${s.resultSummary}`,
          });
        }
      }
    }

    // 2) シナリオ内スクリプトミッションの発火（同時アクティブ上限3件まで）
    let activeCount = this.getActiveMissions().length;
    for (let i = 0; i < this.scriptedQueue.length; i++) {
      if (activeCount >= MAX_CONCURRENT_ACTIVE_MISSIONS) break;
      if (this.firedScriptedIndices.has(i)) continue;

      const def = this.scriptedQueue[i];
      if (simTimeSec < this.startTimeSec + def.triggerOffsetSec) continue;

      this.firedScriptedIndices.add(i);
      const mission: DispatchMission = {
        id: this.nextId('mission-sc'),
        kind: def.kind,
        urgency: def.urgency,
        title: def.title,
        requester: def.requester,
        situationSummary: def.situationSummary,
        speechText: def.speechText,
        assistantHint: def.assistantHint,
        lineId: def.lineId,
        stationId: def.stationId,
        createdAtSec: simTimeSec,
        timeLimitSec: def.timeLimitSec,
        remainingSec: def.timeLimitSec,
        status: 'ACTIVE',
        selectedChoiceId: null,
        choices: def.choices.map(cloneChoice),
        manualMatchCommands: def.manualMatchCommands ? [...def.manualMatchCommands] : undefined,
        manualSteps: def.manualSteps?.map((step) => ({
          ...cloneManualStep(step),
          completed: false,
        })),
      };

      this.missions.push(mission);
      newMissions.push(mission);
      activeCount += 1;
      this.emitMissionCreated(mission, simTimeSec, audioEvents, speechItems, popups, logs);
    }

    // 3) 全旅客駅（信号場除く）で混雑率 >= 80% の動的「混雑緊急要請」生成
    //    ※未発火のスクリプト要請が残っている間は1枠予約し、同駅で既存ミッションがある場合は重複させない
    const hasUnfiredScripted = this.firedScriptedIndices.size < this.scriptedQueue.length;
    const dynamicCrowdCap = hasUnfiredScripted
      ? MAX_CONCURRENT_ACTIVE_MISSIONS - 1
      : MAX_CONCURRENT_ACTIVE_MISSIONS;
    if (activeCount < dynamicCrowdCap) {
      const candidates = PASSENGER_STATION_IDS.filter((stationId) => {
        const st = STATIONS[stationId];
        if (!st || st.isJunction) return false;

        const crowd = crowdManager.getState(stationId);
        if (!crowd || crowd.crowdPct < DYNAMIC_CROWD_TRIGGER_PCT) return false;

        const lastTime = this.lastCrowdMissionByStation.get(stationId);
        if (lastTime !== undefined && simTimeSec - lastTime < DYNAMIC_CROWD_COOLDOWN_SEC) {
          return false;
        }

        const alreadyActive = this.missions.some(
          (m) =>
            (m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING') &&
            m.stationId === stationId
        );
        return !alreadyActive;
      });

      candidates.sort((a, b) => {
        const ca = crowdManager.getState(a);
        const cb = crowdManager.getState(b);
        const ra = ca?.entryRestricted ? 1 : 0;
        const rb = cb?.entryRestricted ? 1 : 0;
        if (ra !== rb) return rb - ra;

        const pctDiff = (cb?.crowdPct ?? 0) - (ca?.crowdPct ?? 0);
        if (pctDiff !== 0) return pctDiff;

        const ha = STATIONS[a]?.isMajorHub ? 1 : 0;
        const hb = STATIONS[b]?.isMajorHub ? 1 : 0;
        return hb - ha;
      });

      if (candidates.length > 0) {
        const stationId = candidates[0];
        const crowd = crowdManager.getState(stationId);
        if (crowd) {
          const mission = this.createDynamicCrowdMission(
            stationId,
            crowd.crowdPct,
            simTimeSec,
            trainsById,
            activeIncidents,
            network
          );
          this.lastCrowdMissionByStation.set(stationId, simTimeSec);
          this.missions.push(mission);
          newMissions.push(mission);
          this.emitMissionCreated(mission, simTimeSec, audioEvents, speechItems, popups, logs);
        }
      }
    }

    return {
      newMissions,
      expiredMissions,
      achievedSettlements,
      trustDelta,
      scoreDelta,
      audioEvents,
      speechItems,
      popups,
      logs,
    };
  }

  private createDynamicCrowdMission(
    stationId: string,
    crowdPct: number,
    simTimeSec: number,
    trainsById: Record<string, TrainState>,
    activeIncidents: IncidentState[],
    network?: TrackNetwork
  ): DispatchMission {
    const stationLabel = formatStationLabel(stationId);
    const stationLines = getLinesServingStation(stationId);
    const primaryLine: LineId | null = stationLines[0] ?? null;

    const depotMatch = findNearestDepotForStation(stationId, stationLines, network);
    const lineSet = new Set<LineId>(stationLines);
    const hasAnySpare = network
      ? DEPOT_LIST.some(
          (depot) =>
            depot.supportedLines.some((id) => lineSet.has(id)) &&
            (network.depots[depot.id]?.spareCount ?? 0) > 0,
        )
      : true;
    const includeExtraDispatch = Boolean(depotMatch) && hasAnySpare;
    const depotRuntime = depotMatch && network ? network.depots[depotMatch.depot.id] : undefined;
    const depotReady = depotMatch
      ? network
        ? Boolean(depotRuntime && depotRuntime.spareCount > 0 && depotRuntime.cooldownRemainingSec <= 0)
        : true
      : false;

    const safetyLockInc = findSafetyLockingIncidentForStation(stationId, activeIncidents);
    const relatedIncident =
      safetyLockInc ??
      activeIncidents.find(
        (inc) =>
          inc.active &&
          !inc.resolved &&
          (inc.stationId === stationId || inc.toStationId === stationId)
      );

    const delayedNearby = Object.values(trainsById).filter(
      (t) =>
        t.state !== 'FINISHED' &&
        t.state !== 'CANCELLED' &&
        t.delaySec >= 120 &&
        (t.currentStationId === stationId || t.nextStationId === stationId)
    ).length;

    const contextNote = relatedIncident
      ? `（${relatedIncident.title}の影響）`
      : delayedNearby > 0
        ? `（周辺で遅延列車${delayedNearby}本）`
        : '';

    const roundedPct = Math.round(crowdPct);
    const urgency: MissionUrgency =
      roundedPct >= 95 ? 'CRITICAL' : roundedPct >= 86 ? 'HIGH' : 'NORMAL';

    const choices: MissionChoice[] = [];
    if (includeExtraDispatch && depotMatch) {
      const dispatchDirection = resolveDepotDirectionTowardStation(
        depotMatch.depot,
        depotMatch.lineId,
        stationId,
      );
      const extraDescription = depotReady
        ? `${depotMatch.depot.nameJa}から${LINES[depotMatch.lineId].shortName}線の臨時列車を1本出区し、予備編成を消費して混雑率を大幅に緩和します。`
        : `${depotMatch.depot.nameJa}は現在出区準備中です。出区可能になるまで待機するか、駅係員増員・整理誘導または手動対応を選択してください。`;
      choices.push({
        id: 'extra-dispatch',
        label: '臨時特発を緊急出区',
        tag: '予備-1 / 混雑大幅減',
        description: extraDescription,
        commands: [
          {
            type: 'DISPATCH_EXTRA',
            depotId: depotMatch.depot.id,
            lineId: depotMatch.lineId,
            direction: dispatchDirection,
            trainType: 'LOCAL',
          },
        ],
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_TRUST,
        crowdReliefPct: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_RELIEF_PCT,
      });
    }

    const guidanceBudget = this.getCrowdGuidanceBudget(simTimeSec);
    const guidanceTag =
      guidanceBudget.remaining <= 0
        ? '回数上限(0/3)'
        : guidanceBudget.cooldownSec > 0
          ? `準備中 ${guidanceBudget.cooldownSec}s`
          : `残${guidanceBudget.remaining}/${guidanceBudget.max}回 · 停車+8秒`;
    const guidanceDesc =
      guidanceBudget.remaining <= 0
        ? '今シフトの係員増員・整理誘導は上限回数に達しました。臨時特発または手動対応を選択してください。'
        : guidanceBudget.cooldownSec > 0
          ? `現場係員を再配置中です（あと約${guidanceBudget.cooldownSec}秒）。臨時特発または手動対応も選択可能です。`
          : '予備編成を温存し、ホーム係員の整理誘導で混雑を緩和します（代償: 停車中列車+8秒・1シフト3回まで）。';

    choices.push(
      {
        id: 'crowd-guidance',
        label: '駅係員増員・整理誘導',
        tag: guidanceTag,
        description: guidanceDesc,
        commands: [],
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_TRUST,
        crowdReliefPct: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_RELIEF_PCT,
      },
      {
        id: 'manual-mode',
        label: '手動で対応する',
        tag: '手動ボーナス',
        description: safetyLockInc
          ? '制限時間を30秒延長します（現場安全確認中は抑止解除厳禁）。臨時出区・折返し・番線変更等で緩和すると高報酬を得られます。'
          : '制限時間を30秒延長し、自ら臨時出区・抑止解除・番線変更等の指令を出して解決すると高報酬を得られます。',
        isManualMode: true,
        commands: [],
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.MANUAL_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.MANUAL_TRUST,
      },
    );

    const allowedManualCommands = safetyLockInc
      ? DYNAMIC_CROWD_MANUAL_COMMANDS.filter((c) => c !== 'RESUME_STATION')
      : [...DYNAMIC_CROWD_MANUAL_COMMANDS];

    const manualStepLabel = safetyLockInc
      ? `${stationLabel}付近で臨時出区または折返し・番線変更を行う（安全確認中は再開厳禁）`
      : `${stationLabel}付近で臨時出区または抑止解除・番線変更を行う`;

    const assistantHint = safetyLockInc
      ? `${stationLabel}は現場安全確認中のため抑止解除は厳禁です。係員増員誘導または周辺基地からの臨時出区・折返しで混雑を緩和してください。`
      : `${stationLabel}が混雑しています。最寄り基地から臨時特発を出すか、手動で臨時出区・抑止解除を実行してください。`;

    return {
      id: this.nextId('mission-crowd'),
      kind: 'CROWD_RELIEF',
      urgency,
      title: `混雑緊急要請：${stationLabel}（${roundedPct}%）`,
      requester: `${stationLabel} 駅長`,
      situationSummary: `${stationLabel}ホームの混雑率が${roundedPct}%に達しています${contextNote}。入場規制や大幅遅延を防ぐため、至急輸送力増強または誘導手配をお願いします。`,
      speechText: `${stationLabel}駅長より総合指令。ホーム混雑率が${roundedPct}パーセントに上昇しています。臨時列車の出区または入場誘導の指示をお願いします。`,
      assistantHint,
      lineId: depotMatch?.lineId ?? primaryLine,
      stationId,
      createdAtSec: simTimeSec,
      timeLimitSec: DYNAMIC_CROWD_TIME_LIMIT_SEC,
      remainingSec: DYNAMIC_CROWD_TIME_LIMIT_SEC,
      status: 'ACTIVE',
      selectedChoiceId: null,
      choices,
      manualMatchCommands: allowedManualCommands,
      manualSteps: [
        {
          id: 'crowd-relief-step-1',
          label: manualStepLabel,
          commandTypes: [...allowedManualCommands],
          targetStationId: stationId,
          focusStationId: stationId,
          completed: false,
        },
      ],
    };
  }

  private emitMissionCreated(
    mission: DispatchMission,
    simTimeSec: number,
    audioEvents: AudioEvent[],
    speechItems: SpeechQueueItem[],
    popups: ScorePopupEvent[],
    logs: MissionStepResult['logs']
  ): void {
    const coords = getStationCoords(mission.stationId);
    audioEvents.push('MISSION_ALERT');

    speechItems.push({
      id: this.nextId('speech'),
      category: 'MISSION',
      priority: urgencyToSpeechPriority(mission.urgency),
      speakerRole: inferSpeakerRole(mission.requester, mission.kind, mission.urgency),
      text: mission.speechText,
      simTimeSec,
    });

    popups.push({
      id: this.nextId('popup'),
      x: coords.x,
      y: coords.y - 26,
      text: mission.urgency === 'CRITICAL' ? '緊急指令要請！' : '指令要請',
      tone: mission.urgency === 'CRITICAL' ? 'BAD' : 'WARN',
      createdAtSimSec: simTimeSec,
      durationRealSec: POPUP_DURATION_REAL_SEC,
    });

    logs.push({
      category: mission.urgency === 'CRITICAL' ? 'EMERGENCY' : 'STATION',
      lineId: mission.lineId,
      stationId: mission.stationId,
      text: `【指令要請】${mission.title}（要請元: ${mission.requester}）`,
    });
  }

  /** ミッションの選択肢を実行し、結果・コンボスコア・混雑緩和リストを返す */
  resolveChoice(
    missionId: string,
    choiceId: string,
    simTimeSec: number,
    comboBefore: number,
    dispatchFn: (cmd: DispatchCommand) => DispatchResult,
    network: TrackNetwork,
    crowdManager?: CrowdManager,
    settlementCtx?: SettlementEvalContext,
  ): MissionResolveResult {
    const mission = this.missions.find((m) => m.id === missionId);
    if (!mission || (mission.status !== 'ACTIVE' && mission.status !== 'MANUAL_TRACKING')) {
      return {
        ok: false,
        code: 'MISSION_NOT_ACTIVE',
        message: '対象の指令要請はすでに終了しています。',
        scoreDelta: 0,
        trustDelta: 0,
        comboAfter: comboBefore,
        audioCue: 'BLOCK_REJECT',
        popups: [],
        crowdReliefs: [],
      };
    }

    const choice = mission.choices.find((c) => c.id === choiceId);
    if (!choice) {
      return {
        ok: false,
        code: 'CHOICE_NOT_FOUND',
        message: '指定された対応案が見つかりません。',
        scoreDelta: 0,
        trustDelta: 0,
        comboAfter: comboBefore,
        audioCue: 'BLOCK_REJECT',
        popups: [],
        crowdReliefs: [],
      };
    }

    // 手動対応モード移行（+30秒延長は同一ミッションにつき1回のみ）
    if (choice.isManualMode) {
      if (mission.status === 'MANUAL_TRACKING') {
        return {
          ok: true,
          code: 'MANUAL_MODE_ALREADY_ACTIVE',
          message: 'すでに手動対応モードで進行中です。対象駅・列車へ直接指令を出してください。',
          scoreDelta: 0,
          trustDelta: 0,
          comboAfter: comboBefore,
          audioCue: 'CLICK_OK',
          popups: [],
          crowdReliefs: [],
        };
      }
      mission.status = 'MANUAL_TRACKING';
      mission.selectedChoiceId = choice.id;
      if (!this.manualExtendedMissionIds.has(mission.id)) {
        mission.remainingSec += MANUAL_MODE_EXTRA_TIME_SEC;
        this.manualExtendedMissionIds.add(mission.id);
      }
      return {
        ok: true,
        code: 'MANUAL_MODE_STARTED',
        message: '手動対応モードに移行しました。対象駅・列車へ直接指令を出してください。',
        scoreDelta: 0,
        trustDelta: 0,
        comboAfter: comboBefore,
        audioCue: 'CLICK_OK',
        popups: [],
        crowdReliefs: [],
      };
    }

    const depotUnavailableResult: MissionResolveResult = {
      ok: false,
      code: 'DEPOT_UNAVAILABLE',
      message:
        '指定基地に待機可能な予備編成がないか出区準備中です。別の選択肢か待機後に実行してください。',
      scoreDelta: 0,
      trustDelta: 0,
      comboAfter: comboBefore,
      audioCue: 'BLOCK_REJECT',
      popups: [],
      crowdReliefs: [],
    };

    // 動的混雑要請の臨時特発で対応基地自体が存在しない場合もサイレント完了させない
    if (
      mission.kind === 'CROWD_RELIEF' &&
      choice.id === 'extra-dispatch' &&
      !choice.commands.some((c) => c.type === 'DISPATCH_EXTRA')
    ) {
      return depotUnavailableResult;
    }

    // 無料「係員増員・整理誘導」の1シフト上限およびクールダウン検証
    if (choice.id === 'crowd-guidance') {
      const budget = this.getCrowdGuidanceBudget(simTimeSec);
      if (budget.remaining <= 0) {
        return {
          ok: false,
          code: 'GUIDANCE_UNAVAILABLE',
          message: '今シフトの係員増員・整理誘導は上限回数（3回）に達しました。臨時特発または手動対応を選択してください。',
          scoreDelta: 0,
          trustDelta: 0,
          comboAfter: comboBefore,
          audioCue: 'BLOCK_REJECT',
          popups: [],
          crowdReliefs: [],
        };
      }
      if (budget.cooldownSec > 0) {
        return {
          ok: false,
          code: 'GUIDANCE_UNAVAILABLE',
          message: `係員を再配置中です（あと約${budget.cooldownSec}秒）。待機するか別の対応案を選択してください。`,
          scoreDelta: 0,
          trustDelta: 0,
          comboAfter: comboBefore,
          audioCue: 'BLOCK_REJECT',
          popups: [],
          crowdReliefs: [],
        };
      }
    }

    const isDynamicCrowd = mission.id.startsWith('mission-crowd-');
    const resolvedCommands: DispatchCommand[] = [];
    const spareAdjust = new Map<string, number>();

    // DISPATCH_EXTRA を含む選択肢は、他コマンドを実行する前に全基地の予備・クールダウンを検証
    for (const cmd of choice.commands) {
      if (cmd.type === 'DISPATCH_EXTRA') {
        const depotRuntime = network.depots[cmd.depotId];
        const remaining = (depotRuntime?.spareCount ?? 0) - (spareAdjust.get(cmd.depotId) ?? 0);
        if (depotRuntime && remaining > 0 && depotRuntime.cooldownRemainingSec <= 0) {
          spareAdjust.set(cmd.depotId, (spareAdjust.get(cmd.depotId) ?? 0) + 1);
          resolvedCommands.push(cmd);
        } else if (isDynamicCrowd) {
          const fallback = findFallbackReadyDepotForLine(
            cmd.lineId,
            mission.stationId,
            network,
            spareAdjust,
          );
          if (!fallback) {
            return depotUnavailableResult;
          }
          spareAdjust.set(fallback.depot.id, (spareAdjust.get(fallback.depot.id) ?? 0) + 1);
          resolvedCommands.push({
            ...cmd,
            depotId: fallback.depot.id,
            direction: fallback.direction,
          });
        } else {
          return depotUnavailableResult;
        }
      } else {
        resolvedCommands.push(cmd);
      }
    }

    const notes: string[] = [];
    const crowdReliefs: Array<{ stationId: string; pct: number }> = [];

    for (const cmd of resolvedCommands) {
      const res = dispatchFn(cmd);
      if (res.soundCue === 'FATAL_ACCIDENT') {
        return {
          ok: false,
          code: res.code,
          message: res.message,
          scoreDelta: 0,
          trustDelta: 0,
          comboAfter: comboBefore,
          audioCue: 'FATAL_ACCIDENT',
          popups: [],
          crowdReliefs: [],
        };
      }
      if (cmd.type === 'DISPATCH_EXTRA') {
        if (!res.ok) {
          return depotUnavailableResult;
        }
        notes.push(res.message);
        continue;
      }

      if (res.ok) {
        notes.push(res.message);
      } else {
        notes.push(`補足: ${res.message}`);
      }
    }

    if (choice.id === 'crowd-guidance') {
      this.crowdGuidanceUsedCount += 1;
      this.lastCrowdGuidanceSec = simTimeSec;
    }

    if (choice.crowdReliefPct && choice.crowdReliefPct > 0) {
      crowdReliefs.push({ stationId: mission.stationId, pct: choice.crowdReliefPct });
    }

    mission.status = 'RESOLVED';
    mission.selectedChoiceId = choice.id;
    mission.settlement = this.createSettlement(
      mission,
      choice,
      simTimeSec,
      crowdManager,
      settlementCtx,
    );

    const scoreDelta = Math.round(choice.rewardScore * (1 + comboBefore * COMBO_SCORE_STEP));
    const trustDelta = choice.trustDelta;
    const comboAfter = trustDelta < 0 ? 0 : comboBefore + 1;

    const stationLabel = formatStationLabel(mission.stationId);
    const message =
      notes.length > 0
        ? `指令成功：${notes.join(' ')}`
        : `指令成功：${stationLabel}の要請に対応しました。`;
    mission.outcomeText = message;

    const coords = getStationCoords(mission.stationId);
    const popups: ScorePopupEvent[] = [
      {
        id: this.nextId('popup'),
        x: coords.x,
        y: coords.y - 26,
        text: `+${scoreDelta}pts 指令成功`,
        tone: 'GOOD',
        createdAtSimSec: simTimeSec,
        durationRealSec: POPUP_DURATION_REAL_SEC,
      },
    ];

    const callback = this.buildResolutionCallback(mission, choice, stationLabel);
    const speechItem: SpeechQueueItem = {
      id: this.nextId('speech'),
      category: 'MISSION',
      priority: 'NORMAL',
      speakerRole: callback.speakerRole,
      text: callback.text,
      simTimeSec,
    };

    return {
      ok: true,
      code: 'MISSION_RESOLVED',
      message: `${message} — ${callback.text}`,
      scoreDelta,
      trustDelta,
      comboAfter,
      audioCue: 'MISSION_CLEAR',
      popups,
      speechItem,
      crowdReliefs,
    };
  }

  private buildResolutionCallback(
    mission: DispatchMission,
    choice: MissionChoice | undefined,
    stationLabel: string,
  ): { speakerRole: SpeechQueueItem['speakerRole']; text: string } {
    const speakerRole = inferSpeakerRole(mission.requester, mission.kind, 'NORMAL');
    const usesExtra = choice?.commands.some((c) => c.type === 'DISPATCH_EXTRA') ?? false;
    const usesCaution =
      choice?.commands.some(
        (c) =>
          (c.type === 'RESUME_STATION' || c.type === 'RESUME_SECTION' || c.type === 'RESUME_TRAIN') &&
          c.caution25 === true,
      ) ?? false;

    if (usesExtra) {
      return {
        speakerRole: speakerRole === 'EMERGENCY' ? 'STATION' : speakerRole,
        text: `${stationLabel}より感謝：臨時特発を確認しました。ホームの滞留が引き始めています！`,
      };
    }
    if (usesCaution) {
      return {
        speakerRole: 'DRIVER',
        text: `運転士了解：安全確認運転で再開します。ありがとうございます。`,
      };
    }
    if (choice?.id === 'crowd-guidance') {
      return {
        speakerRole: 'STATION',
        text: `${stationLabel}より報告：増員誘導によりお客様の整列が整いました。ご手配ありがとうございます。`,
      };
    }
    if (choice && choice.trustDelta < 0) {
      return {
        speakerRole: 'CONDUCTOR',
        text: `車掌より報告：現場では安全懸念の声もあります。以降の慎重なご判断をお願いします。`,
      };
    }
    return {
      speakerRole: speakerRole === 'EMERGENCY' ? 'STATION' : speakerRole,
      text: `${mission.requester}より感謝：${stationLabel}の現場状況が安定しました。ありがとうございました！`,
    };
  }

  private finalizeManualResolution(
    matched: DispatchMission,
    simTimeSec: number,
    comboBefore: number,
    fromManualSteps: boolean,
    crowdManager?: CrowdManager,
    settlementCtx?: SettlementEvalContext,
  ): MissionResolveResult {
    const manualChoice = matched.choices.find((c) => c.isManualMode);
    const baseReward = manualChoice ? manualChoice.rewardScore : 200;
    const trustDelta = manualChoice ? manualChoice.trustDelta : 8;
    const scoreDelta =
      Math.round(baseReward * (1 + comboBefore * COMBO_SCORE_STEP)) + MANUAL_RESOLUTION_BONUS_SCORE;
    const comboAfter = comboBefore + 1;

    matched.status = 'RESOLVED';
    matched.outcomeText = fromManualSteps ? '手動全手順達成！' : '手動指令成功！';
    matched.settlement = this.createSettlement(
      matched,
      undefined,
      simTimeSec,
      crowdManager,
      settlementCtx,
    );

    const crowdReliefs: Array<{ stationId: string; pct: number }> =
      matched.kind === 'CROWD_RELIEF'
        ? [
            {
              stationId: matched.stationId,
              pct: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_RELIEF_PCT,
            },
          ]
        : [];

    const stationLabel = formatStationLabel(matched.stationId);
    const coords = getStationCoords(matched.stationId);

    const popupLabel = fromManualSteps ? '手動全手順達成！' : '手動指令成功！';
    const popups: ScorePopupEvent[] = [
      {
        id: this.nextId('popup'),
        x: coords.x,
        y: coords.y - 26,
        text: `+${scoreDelta}pts ${popupLabel}`,
        tone: 'GOOD',
        createdAtSimSec: simTimeSec,
        durationRealSec: POPUP_DURATION_REAL_SEC,
      },
    ];

    const callback = this.buildResolutionCallback(matched, manualChoice, stationLabel);
    const speechItem: SpeechQueueItem = {
      id: this.nextId('speech'),
      category: 'MISSION',
      priority: 'HIGH',
      speakerRole: callback.speakerRole,
      text: `${popupLabel}${callback.text}`,
      simTimeSec,
    };

    return {
      ok: true,
      code: 'MANUAL_MISSION_RESOLVED',
      message: `${popupLabel}${stationLabel}の要請（${matched.title}）を解決しました。${callback.text}`,
      scoreDelta,
      trustDelta,
      comboAfter,
      audioCue: 'MISSION_CLEAR',
      popups,
      speechItem,
      crowdReliefs,
    };
  }

  /** 手動指令成功時に合致するアクティブミッションのチェックリスト進行または解決を行う */
  onManualDispatch(
    cmd: DispatchCommand,
    result: DispatchResult,
    simTimeSec: number,
    comboBefore: number,
    trainsById?: Record<string, TrainState>,
    crowdManager?: CrowdManager,
    settlementCtx?: SettlementEvalContext,
  ): MissionResolveResult | null {
    if (!result.ok) return null;

    // MANUAL_TRACKING 状態のミッションを優先的に照合
    const orderedActive = this.getActiveMissionRefs().sort((a, b) => {
      if (a.status === 'MANUAL_TRACKING' && b.status !== 'MANUAL_TRACKING') return -1;
      if (a.status !== 'MANUAL_TRACKING' && b.status === 'MANUAL_TRACKING') return 1;
      return a.remainingSec - b.remainingSec;
    });

    for (const mission of orderedActive) {
      if (mission.manualSteps && mission.manualSteps.length > 0) {
        const matchedStep = mission.manualSteps.find(
          (step) => !step.completed && doesCommandMatchManualStep(cmd, step, trainsById)
        );
        if (!matchedStep) continue;

        matchedStep.completed = true;

        const totalCount = mission.manualSteps.length;
        const remainingSteps = mission.manualSteps.filter((step) => !step.completed);
        const doneCount = totalCount - remainingSteps.length;

        if (remainingSteps.length > 0) {
          const nextStep = remainingSteps[0];
          const coords = getStationCoords(mission.stationId);
          return {
            ok: true,
            code: 'MANUAL_STEP_PROGRESS',
            message: `手動手順 ${doneCount}/${totalCount} 達成！次: ${nextStep.label}`,
            scoreDelta: MANUAL_STEP_PROGRESS_SCORE,
            trustDelta: 0,
            comboAfter: comboBefore,
            audioCue: 'CLICK_OK',
            popups: [
              {
                id: this.nextId('popup'),
                x: coords.x,
                y: coords.y - 26,
                text: `手順 ${doneCount}/${totalCount} 達成 +${MANUAL_STEP_PROGRESS_SCORE}pt`,
                tone: 'GOOD',
                createdAtSimSec: simTimeSec,
                durationRealSec: POPUP_DURATION_REAL_SEC,
              },
            ],
            crowdReliefs: [],
          };
        }

        return this.finalizeManualResolution(
          mission,
          simTimeSec,
          comboBefore,
          true,
          crowdManager,
          settlementCtx,
        );
      }

      if (doesCommandMatchMission(cmd, mission, trainsById)) {
        return this.finalizeManualResolution(
          mission,
          simTimeSec,
          comboBefore,
          false,
          crowdManager,
          settlementCtx,
        );
      }
    }

    return null;
  }

  /** 初心者向けの簡潔な次手ガイド（1行）を優先度順に生成する */
  computeAssistantAdvice(
    crowdManager: CrowdManager,
    activeIncidents: IncidentState[],
    kpi: Pick<KpiSnapshot, 'onTimeRatePct' | 'avgDelayMin' | 'trustScore'>
  ): string {
    const activeMissions = this.getActiveMissions();

    // 1) MANUAL_TRACKING ミッション（未完了の次手順を表示）
    const manualMission = activeMissions
      .filter((m) => m.status === 'MANUAL_TRACKING')
      .sort((a, b) => a.remainingSec - b.remainingSec)[0];
    if (manualMission) {
      const stationLabel = formatStationLabel(manualMission.stationId);
      const remainingSteps = (manualMission.manualSteps ?? []).filter((step) => !step.completed);
      if (remainingSteps.length > 0) {
        return `手動対応中（残${remainingSteps.length}手順・${stationLabel}）：次に「${remainingSteps[0].label}」を実行してください`;
      }
      return `手動対応中（${stationLabel}）：対象駅・列車へ直接指令を出してください`;
    }

    // 2) CRITICAL 緊急度ミッション
    const criticalMission = activeMissions
      .filter((m) => m.urgency === 'CRITICAL')
      .sort((a, b) => a.remainingSec - b.remainingSec)[0];
    if (criticalMission) {
      const remSec = Math.max(0, Math.ceil(criticalMission.remainingSec));
      return `最優先要請（残${remSec}秒）：${criticalMission.title} — 右上パネルで方針決定または手動対応`;
    }

    // 3) HIGH / NORMAL アクティブミッション（ミッション存在中に順調メッセージを出さない）
    const pendingMission = activeMissions
      .filter((m) => m.urgency === 'HIGH' || m.urgency === 'NORMAL')
      .sort((a, b) => {
        if (a.urgency !== b.urgency) {
          return a.urgency === 'HIGH' ? -1 : 1;
        }
        return a.remainingSec - b.remainingSec;
      })[0];
    if (pendingMission) {
      const remSec = Math.max(0, Math.ceil(pendingMission.remainingSec));
      return `指令要請あり（残${remSec}秒）：${pendingMission.title} — 右上パネルで方針決定または手動対応`;
    }

    // 4) 入場規制中の駅
    const crowdStates = Object.values(crowdManager.getStates());
    const restricted = crowdStates
      .filter((s) => s.entryRestricted)
      .sort((a, b) => b.crowdPct - a.crowdPct)[0];
    if (restricted) {
      const label = formatStationLabel(restricted.stationId);
      const lockedInc = findSafetyLockingIncidentForStation(restricted.stationId, activeIncidents);
      if (lockedInc) {
        return `${label}で入場規制中！安全確認中は再開厳禁のため、手前駅の折返しや他線臨時特発で滞留を緩和してください。`;
      }
      return `${label}で入場規制中！臨時特発の出区または抑止解除でホーム滞留を緩和してください。`;
    }

    // 5) 危険混雑（CRITICAL）の駅
    const criticalCrowd = crowdStates
      .filter((s) => s.level === 'CRITICAL')
      .sort((a, b) => b.crowdPct - a.crowdPct)[0];
    if (criticalCrowd) {
      const label = formatStationLabel(criticalCrowd.stationId);
      return `${label}の混雑率が${Math.round(criticalCrowd.crowdPct)}%に上昇中。遅延回復・臨時列車を検討してください。`;
    }

    // 6) 発生中の輸送障害
    const ongoingIncident = activeIncidents.find((inc) => inc.active && !inc.resolved);
    if (ongoingIncident) {
      const target = ongoingIncident.stationId
        ? formatStationLabel(ongoingIncident.stationId)
        : ongoingIncident.lineId
          ? `${LINES[ongoingIncident.lineId].shortName}線`
          : '管内';
      if (isSafetyLockedIncident(ongoingIncident)) {
        return `安全確認中（${target}）：${ongoingIncident.title}。確認完了まで発車・再開は厳禁です。手前駅での抑止・途中打切りや振替増発で対応してください。`;
      }
      return `障害対応中（${target}）：${ongoingIncident.title}。後続のダンゴ運転を防ぎつつ状況を見て運転調整してください。`;
    }

    // 7) 健全運行時のメッセージ
    if (kpi.onTimeRatePct >= 85 && kpi.avgDelayMin <= 2.5 && kpi.trustScore >= 80) {
      return `運行順調です（定時率${Math.round(kpi.onTimeRatePct)}%）。主要ハブの混雑と信号現示をこのまま見守りましょう。`;
    }

    return `現在の運行は安定しています。遅延のある列車や混雑率の高い駅から順に間隔調整を行いましょう。`;
  }
}
