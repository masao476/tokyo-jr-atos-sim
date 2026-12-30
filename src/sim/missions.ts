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
  MissionUrgency,
  RadioCategory,
  ScenarioDef,
  ScorePopupEvent,
  ScriptedMissionDef,
  SpeechQueueItem,
  ThroughServiceKey,
  TrackNetwork,
  TrainState,
} from './types';
import type { CrowdManager } from './crowding';
import { LINES } from './data/lines';
import { DEPOT_LIST, PASSENGER_STATION_IDS, STATIONS } from './data/stations';

// ============================================================================
// 1. Exported Result Types & Tuning Constants
// ============================================================================

export interface MissionStepResult {
  newMissions: DispatchMission[];
  expiredMissions: DispatchMission[];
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
export const EXPIRED_TRUST_DELTA = -14;
export const EXPIRED_CROWD_SPIKE_PCT = 14;

/** 動的混雑緊急要請の選択肢パラメータ */
export const DYNAMIC_CROWD_MISSION_REWARDS = {
  EXTRA_DISPATCH_SCORE: 210,
  EXTRA_DISPATCH_TRUST: 5,
  EXTRA_DISPATCH_RELIEF_PCT: 24,
  GUIDE_SCORE: 180,
  GUIDE_TRUST: 7,
  GUIDE_RELIEF_PCT: 14,
  MANUAL_SCORE: 300,
  MANUAL_TRUST: 9,
} as const;

const POPUP_DURATION_REAL_SEC = 3.2;

const DYNAMIC_CROWD_MANUAL_COMMANDS: Array<DispatchCommand['type']> = [
  'DISPATCH_EXTRA',
  'RESUME_STATION',
  'SHORT_TURN',
  'CHANGE_PLATFORM',
  'SET_THROUGH_SERVICE',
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

  // 2) network未指定または全基地出区不可時でも対象路線の最寄り基地を紐付ける（サイレント無料化を防止）
  for (const depot of sortedDepots) {
    const lineId = depot.supportedLines.find((id) => lineSet.has(id));
    if (lineId) {
      return { depot, lineId };
    }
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

  if (step.targetStationId) {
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
    const trainLineMatch = train !== undefined && train.lineId === targetLine;
    const throughServiceLineMatch =
      cmd.type === 'SET_THROUGH_SERVICE' && THROUGH_SERVICE_LINES[cmd.key].includes(targetLine);
    if (!directLineMatch && !trainLineMatch && !throughServiceLineMatch) {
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

function getMissionPrimaryDirection(lineId: LineId): DirectionId {
  return LINES[lineId].directions[0];
}

// ============================================================================
// 3. MissionManager
// ============================================================================

export class MissionManager {
  private missions: DispatchMission[] = [];
  private scriptedQueue: ScriptedMissionDef[] = [];
  private firedScriptedIndices = new Set<number>();
  private lastCrowdMissionByStation = new Map<string, number>();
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
    this.startTimeSec = startTimeSec;
    this.seqCounter = 1;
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

  /** 1ステップ分のスクリプト要請発火・期限減算・失効・動的混雑要請生成を行う */
  step(
    dtSec: number,
    simTimeSec: number,
    crowdManager: CrowdManager,
    trainsById: Record<string, TrainState>,
    activeIncidents: IncidentState[],
    network?: TrackNetwork
  ): MissionStepResult {
    const newMissions: DispatchMission[] = [];
    const expiredMissions: DispatchMission[] = [];
    const audioEvents: AudioEvent[] = [];
    const speechItems: SpeechQueueItem[] = [];
    const popups: ScorePopupEvent[] = [];
    const logs: MissionStepResult['logs'] = [];

    let trustDelta = 0;
    const scoreDelta = 0;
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
        });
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

    // 3) 全旅客駅（信号場除く）で混雑率 >= 80% の動的「混雑緊急要請」生成（入場規制駅を最優先・駅別クールダウン240秒）
    if (activeCount < MAX_CONCURRENT_ACTIVE_MISSIONS) {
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
            m.kind === 'CROWD_RELIEF' &&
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
    const depotRuntime = depotMatch && network ? network.depots[depotMatch.depot.id] : undefined;
    const depotReady = depotMatch
      ? network
        ? Boolean(depotRuntime && depotRuntime.spareCount > 0 && depotRuntime.cooldownRemainingSec <= 0)
        : true
      : false;

    const relatedIncident = activeIncidents.find(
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

    const extraCommands: DispatchCommand[] = depotMatch
      ? [
          {
            type: 'DISPATCH_EXTRA',
            depotId: depotMatch.depot.id,
            lineId: depotMatch.lineId,
            direction: getMissionPrimaryDirection(depotMatch.lineId),
            trainType: 'LOCAL',
          },
        ]
      : [];

    const extraDescription = depotMatch
      ? depotReady
        ? `${depotMatch.depot.nameJa}から${LINES[depotMatch.lineId].shortName}線の臨時列車を1本出区し、予備編成を消費して混雑率を大幅に緩和します。`
        : `${depotMatch.depot.nameJa}は現在予備編成不足または出区準備中です。出区可能になるまで待機するか、駅係員増員・整理誘導または手動対応を選択してください。`
      : '対象路線に対応する車両基地がありません。駅係員増員・整理誘導または手動対応を選択してください。';

    const choices: MissionChoice[] = [
      {
        id: 'extra-dispatch',
        label: '臨時特発を緊急出区',
        tag: '予備-1 / 混雑大幅減',
        description: extraDescription,
        commands: extraCommands,
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_TRUST,
        crowdReliefPct: DYNAMIC_CROWD_MISSION_REWARDS.EXTRA_DISPATCH_RELIEF_PCT,
      },
      {
        id: 'crowd-guidance',
        label: '駅係員増員・整理誘導',
        tag: '予備温存 / 信頼重視',
        description:
          '車両基地の予備編成を温存し、ホーム係員増員と乗車整理で信頼を維持しつつ混雑を緩和します（緩和幅は臨時特発より控えめ）。',
        commands: [],
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_TRUST,
        crowdReliefPct: DYNAMIC_CROWD_MISSION_REWARDS.GUIDE_RELIEF_PCT,
      },
      {
        id: 'manual-mode',
        label: '手動で対応する',
        tag: '手動ボーナス',
        description:
          '制限時間を30秒延長し、自ら臨時出区・抑止解除・番線変更等の指令を出して解決すると高報酬を得られます。',
        isManualMode: true,
        commands: [],
        rewardScore: DYNAMIC_CROWD_MISSION_REWARDS.MANUAL_SCORE,
        trustDelta: DYNAMIC_CROWD_MISSION_REWARDS.MANUAL_TRUST,
      },
    ];

    return {
      id: this.nextId('mission-crowd'),
      kind: 'CROWD_RELIEF',
      urgency,
      title: `混雑緊急要請：${stationLabel}（${roundedPct}%）`,
      requester: `${stationLabel} 駅長`,
      situationSummary: `${stationLabel}ホームの混雑率が${roundedPct}%に達しています${contextNote}。入場規制や大幅遅延を防ぐため、至急輸送力増強または誘導手配をお願いします。`,
      speechText: `${stationLabel}駅長より総合指令。ホーム混雑率が${roundedPct}パーセントに上昇しています。臨時列車の出区または入場誘導の指示をお願いします。`,
      assistantHint: `${stationLabel}が混雑しています。最寄り基地から臨時特発を出すか、手動で臨時出区・抑止解除を実行してください。`,
      lineId: depotMatch?.lineId ?? primaryLine,
      stationId,
      createdAtSec: simTimeSec,
      timeLimitSec: DYNAMIC_CROWD_TIME_LIMIT_SEC,
      remainingSec: DYNAMIC_CROWD_TIME_LIMIT_SEC,
      status: 'ACTIVE',
      selectedChoiceId: null,
      choices,
      manualMatchCommands: [...DYNAMIC_CROWD_MANUAL_COMMANDS],
      manualSteps: [
        {
          id: 'crowd-relief-step-1',
          label: `${stationLabel}付近で臨時出区または抑止解除・番線変更を行う`,
          commandTypes: ['DISPATCH_EXTRA', 'RESUME_STATION', 'CHANGE_PLATFORM', 'SHORT_TURN'],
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
    network: TrackNetwork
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

    // 手動対応モード移行
    if (choice.isManualMode) {
      mission.status = 'MANUAL_TRACKING';
      mission.selectedChoiceId = choice.id;
      mission.remainingSec += MANUAL_MODE_EXTRA_TIME_SEC;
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

    // DISPATCH_EXTRA を含む選択肢は、他コマンドを実行する前に全基地の予備・クールダウンを検証
    for (const cmd of choice.commands) {
      if (cmd.type === 'DISPATCH_EXTRA') {
        const depotRuntime = network.depots[cmd.depotId];
        if (!depotRuntime || depotRuntime.spareCount <= 0 || depotRuntime.cooldownRemainingSec > 0) {
          return depotUnavailableResult;
        }
      }
    }

    const notes: string[] = [];
    const crowdReliefs: Array<{ stationId: string; pct: number }> = [];

    for (const cmd of choice.commands) {
      if (cmd.type === 'DISPATCH_EXTRA') {
        const res = dispatchFn(cmd);
        if (!res.ok) {
          return depotUnavailableResult;
        }
        notes.push(res.message);
        continue;
      }

      const res = dispatchFn(cmd);
      if (res.ok) {
        notes.push(res.message);
      } else {
        notes.push(`補足: ${res.message}`);
      }
    }

    if (choice.crowdReliefPct && choice.crowdReliefPct > 0) {
      crowdReliefs.push({ stationId: mission.stationId, pct: choice.crowdReliefPct });
    }

    mission.status = 'RESOLVED';
    mission.selectedChoiceId = choice.id;

    const scoreDelta = Math.round(choice.rewardScore * (1 + comboBefore * COMBO_SCORE_STEP));
    const trustDelta = choice.trustDelta;
    const comboAfter = comboBefore + 1;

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

    const speechItem: SpeechQueueItem = {
      id: this.nextId('speech'),
      category: 'MISSION',
      priority: 'NORMAL',
      speakerRole: 'DISPATCH',
      text: `指令了解。${stationLabel}の対応を完了しました。`,
      simTimeSec,
    };

    return {
      ok: true,
      code: 'MISSION_RESOLVED',
      message,
      scoreDelta,
      trustDelta,
      comboAfter,
      audioCue: 'MISSION_CLEAR',
      popups,
      speechItem,
      crowdReliefs,
    };
  }

  private finalizeManualResolution(
    matched: DispatchMission,
    simTimeSec: number,
    comboBefore: number,
    fromManualSteps: boolean
  ): MissionResolveResult {
    const manualChoice = matched.choices.find((c) => c.isManualMode);
    const baseReward = manualChoice ? manualChoice.rewardScore : 200;
    const trustDelta = manualChoice ? manualChoice.trustDelta : 8;
    const scoreDelta =
      Math.round(baseReward * (1 + comboBefore * COMBO_SCORE_STEP)) + MANUAL_RESOLUTION_BONUS_SCORE;
    const comboAfter = comboBefore + 1;

    matched.status = 'RESOLVED';
    matched.outcomeText = fromManualSteps ? '手動全手順達成！' : '手動指令成功！';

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

    const speechItem: SpeechQueueItem = {
      id: this.nextId('speech'),
      category: 'MISSION',
      priority: 'HIGH',
      speakerRole: 'DISPATCH',
      text: fromManualSteps
        ? `手動全手順達成。${stationLabel}の要請を解決しました。`
        : `手動指令成功。${stationLabel}の要請を解決しました。`,
      simTimeSec,
    };

    return {
      ok: true,
      code: 'MANUAL_MISSION_RESOLVED',
      message: `${popupLabel}${stationLabel}の要請（${matched.title}）を解決しました。`,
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
    trainsById?: Record<string, TrainState>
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
        const matchingSteps = mission.manualSteps.filter(
          (step) => !step.completed && doesCommandMatchManualStep(cmd, step, trainsById)
        );
        if (matchingSteps.length === 0) continue;

        for (const step of matchingSteps) {
          step.completed = true;
        }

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

        return this.finalizeManualResolution(mission, simTimeSec, comboBefore, true);
      }

      if (doesCommandMatchMission(cmd, mission, trainsById)) {
        return this.finalizeManualResolution(mission, simTimeSec, comboBefore, false);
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
      return `障害対応中（${target}）：${ongoingIncident.title}。後続のダンゴ運転を防ぎつつ順次再開してください。`;
    }

    // 7) 健全運行時のメッセージ
    if (kpi.onTimeRatePct >= 85 && kpi.avgDelayMin <= 2.5 && kpi.trustScore >= 80) {
      return `運行順調です（定時率${Math.round(kpi.onTimeRatePct)}%）。主要ハブの混雑と信号現示をこのまま見守りましょう。`;
    }

    return `現在の運行は安定しています。遅延のある列車や混雑率の高い駅から順に間隔調整を行いましょう。`;
  }
}
