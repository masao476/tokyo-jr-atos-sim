/**
 * TOKYO ATOS LITE — Accessible ATC-Style Game Controller
 * (src/lite/liteController.ts)
 *
 * Pure TypeScript (zero DOM / React imports):
 * Wraps AtosSimulationEngine without duplicating railway physics to provide:
 * - Two-gate clearance loop (Approach clearance & Departure clearance)
 * - Selectable control scope: HYBRID (recommended focus lines) / FULL_MANUAL (all lines at station)
 * - Passenger stress gauges (paused when blocked by a safety incident)
 * - Context-sensitive 1-click action buttons per train strip
 * - Authentic 2-way Japanese radio Call & Response dialogue scripts
 * - Zero unfair instant fatal Game Over (safety-locked actions politely explain why)
 */

import { DEPOT_LIST, STATIONS } from '../sim/data/stations';
import { LINES } from '../sim/data/lines';
import { getValidDirectionsForDepot } from '../sim/dispatch';
import { AtosSimulationEngine, formatClockHHMMSS } from '../sim/engine';
import { platformSupportsLineDir } from '../sim/interlocking';
import { isTrainStoppedBySafetyIncident } from '../sim/safety';
import type {
  AudioEvent,
  DirectionId,
  JunctionPriorityMode,
  LineId,
  SpeechQueueItem,
  TrainState,
  TrainType,
} from '../sim/types';
import type { LiteControlScope, LiteStageDef } from './liteStages';

export type LiteTrainPhase =
  | 'INBOUND'
  | 'WAIT_APPROACH'
  | 'BOARDING'
  | 'WAIT_DEPART'
  | 'SAFETY_WAIT'
  | 'DEPARTED';

export type LiteActionKind =
  | 'CLEAR_APPROACH'
  | 'CHANGE_PLATFORM_AND_APPROACH'
  | 'PRECLEAR_DEPART'
  | 'CLEAR_DEPART'
  | 'EXTEND_HOLD'
  | 'YIELD_OVERTAKE'
  | 'SHORT_TURN'
  | 'WAIT_SAFETY'
  | 'DISPATCH_EXTRA_LITE'
  | 'SET_JUNCTION_PRIORITY';

export interface LiteStripAction {
  id: string;
  kind: LiteActionKind;
  trainId?: string;
  platformId?: string;
  platformLabel?: string;
  turnStationId?: string;
  junctionMode?: JunctionPriorityMode;
  label: string;
  subLabel?: string;
  tone: 'emerald' | 'sky' | 'amber' | 'slate' | 'locked';
  disabled?: boolean;
}

export interface LiteTrainStrip {
  trainId: string;
  trainNumber: string;
  lineId: LineId;
  lineShortName: string;
  lineColor: string;
  trainType: TrainType;
  trainTypeJa: string;
  direction: DirectionId;
  directionLabel: string;
  destinationName: string;
  assignedPlatformId: string | null;
  assignedPlatformLabel: string;
  phase: LiteTrainPhase;
  phaseLabel: string;
  stressPct: number;
  delayMin: number;
  dwellRemainingSec: number;
  safetyReason: string | null;
  safetyRemainingSec: number | null;
  progressRatio: number; // 0 = far inbound, 0.5 = at platform, 1 = departed
  isSelectedHint?: boolean;
  actions: LiteStripAction[];
}

export interface LiteRadioMessage {
  id: string;
  timestampStr: string;
  speakerRole: SpeechQueueItem['speakerRole'];
  speakerLabel: string;
  callsign: string | null;
  text: string;
  tone: 'NORMAL' | 'POSITIVE' | 'WARN' | 'CRITICAL';
}

export interface LiteRadioDialogueTurn {
  speakerRole: SpeechQueueItem['speakerRole'];
  speakerLabel: string;
  callsign: string | null;
  text: string;
  priority: SpeechQueueItem['priority'];
  pauseAfterMs?: number;
  tone: 'NORMAL' | 'POSITIVE' | 'WARN' | 'CRITICAL';
  audioBefore?: AudioEvent;
  audioAfter?: AudioEvent;
}

export interface LiteStageResult {
  stageId: string;
  cleared: boolean;
  stars: 0 | 1 | 2 | 3;
  grade: 'S' | 'A' | 'B' | 'C' | 'D';
  dispatchedCount: number;
  targetDispatches: number;
  onTimeDispatches: number;
  safetyMeter: number;
  score: number;
  elapsedSec: number;
  summaryComment: string;
}

export interface LiteSnapshot {
  stage: LiteStageDef;
  controlScope: LiteControlScope;
  status: 'RUNNING' | 'CLEARED' | 'FAILED';
  simTimeSec: number;
  timestampStr: string;
  elapsedSec: number;
  remainingSec: number;
  paused: boolean;
  speedMultiplier: number;
  safetyMeter: number;
  score: number;
  streak: number;
  dispatchedCount: number;
  targetDispatches: number;
  onTimeDispatches: number;
  focusStationName: string;
  focusStationCrowdPct: number;
  focusStationRestricted: boolean;
  weatherPhase: 'DAWN' | 'DAY' | 'DUSK' | 'NIGHT';
  weatherCondition: string;
  windSpeedMs: number;
  activeIncidentTitle: string | null;
  activeIncidentSafetyLocked: boolean;
  activeIncidentRemainingSec: number | null;
  junctionPriorityMode: JunctionPriorityMode;
  extraTrainAvailable: boolean;
  extraTrainLabel: string | null;
  strips: LiteTrainStrip[];
  radioFeed: LiteRadioMessage[];
  result: LiteStageResult | null;
}

const TRAIN_TYPE_JA: Record<TrainType, string> = {
  LOCAL: '各駅停車',
  RAPID: '快速',
  SPECIAL_RAPID: '特快',
  COMMUTER_RAPID: '通快',
  LIMITED_EXPRESS: '特急',
  OUT_OF_SERVICE: '回送',
};

const ROLE_LABEL: Record<SpeechQueueItem['speakerRole'], string> = {
  DISPATCH: '指令',
  DRIVER: '運転士',
  CONDUCTOR: '車掌',
  STATION: '駅長',
  ATOS: 'ATOS',
  EMERGENCY: '緊急',
};

const MAX_RADIO_FEED = 30;
const APPROACH_HOLD_PROGRESS_RATIO = 0.42;

export class LiteController {
  readonly engine: AtosSimulationEngine;
  private stage: LiteStageDef;
  private controlScope: LiteControlScope;

  private status: 'RUNNING' | 'CLEARED' | 'FAILED' = 'RUNNING';
  private startSimSec = 0;
  private elapsedSec = 0;
  private safetyMeter = 100;
  private score = 0;
  private streak = 0;
  private dispatchedCount = 0;
  private onTimeDispatches = 0;

  private clearedApproachIds = new Set<string>();
  private clearedDepartIds = new Set<string>();
  private approachHeldByLite = new Set<string>();
  private departHeldByLite = new Set<string>();
  private countedDepartIds = new Set<string>();
  private stressByTrainId = new Map<string, number>();
  private lastStressPenaltyAtByTrain = new Map<string, number>();
  private firedEventIndices = new Set<number>();
  private prevActiveIncidentIds = new Set<string>();

  private radioFeed: LiteRadioMessage[] = [];
  private pendingDialogues: LiteRadioDialogueTurn[][] = [];
  private pendingAudioCues: AudioEvent[] = [];
  private msgSeq = 1;
  private result: LiteStageResult | null = null;

  constructor(stage: LiteStageDef, controlScope: LiteControlScope = 'HYBRID') {
    this.engine = new AtosSimulationEngine();
    this.stage = stage;
    this.controlScope = controlScope;
    this.loadStage(stage, controlScope);
  }

  loadStage(stage: LiteStageDef, controlScope: LiteControlScope = this.controlScope): void {
    this.stage = stage;
    this.controlScope = controlScope;
    this.status = 'RUNNING';
    this.elapsedSec = 0;
    this.safetyMeter = 100;
    this.score = 0;
    this.streak = 0;
    this.dispatchedCount = 0;
    this.onTimeDispatches = 0;
    this.clearedApproachIds.clear();
    this.clearedDepartIds.clear();
    this.approachHeldByLite.clear();
    this.departHeldByLite.clear();
    this.countedDepartIds.clear();
    this.stressByTrainId.clear();
    this.lastStressPenaltyAtByTrain.clear();
    this.firedEventIndices.clear();
    this.prevActiveIncidentIds.clear();
    this.radioFeed = [];
    this.pendingDialogues = [];
    this.pendingAudioCues = [];
    this.result = null;

    this.engine.loadFreeMode({
      period: stage.period,
      weather: stage.weather,
      windSpeedMs: stage.windSpeedMs,
      lightingOverride: stage.lightingOverride,
      ...(stage.randomIncidents ? { randomIncidents: stage.randomIncidents } : {}),
    });
    this.engine.setAutoSlowdownEnabled(false);
    this.engine.setSpeedMultiplier(1);
    const snap = this.engine.getSnapshot();
    this.startSimSec = snap.simTimeSec;

    // Seed initial opening call from station master
    const stName = STATIONS[stage.focusStationId]?.nameJa ?? stage.focusStationId;
    this.queueDialogue([
      {
        speakerRole: 'ATOS',
        speakerLabel: ROLE_LABEL.ATOS,
        callsign: null,
        text: `${stName}駅の運行管理を開始します。目標発車本数は${stage.targetDispatches}本です。`,
        priority: 'HIGH',
        tone: 'POSITIVE',
        audioBefore: 'ATOS_CHIME',
      },
    ]);
  }

  setControlScope(scope: LiteControlScope): void {
    if (this.controlScope === scope) return;
    this.controlScope = scope;
    // Release any Lite holds on trains that are no longer managed
    const managedIds = new Set(this.selectManagedTrains().map((t) => t.id));
    for (const id of [...this.approachHeldByLite]) {
      if (!managedIds.has(id)) {
        this.engine.dispatch({ type: 'RESUME_TRAIN', trainId: id });
        this.approachHeldByLite.delete(id);
      }
    }
    for (const id of [...this.departHeldByLite]) {
      if (!managedIds.has(id)) {
        this.engine.dispatch({ type: 'RESUME_TRAIN', trainId: id });
        this.departHeldByLite.delete(id);
      }
    }
  }

  setPaused(paused: boolean): void {
    this.engine.setPaused(paused);
  }

  setSpeedMultiplier(mult: number): void {
    this.engine.setSpeedMultiplier(Math.max(0.5, Math.min(8, mult)));
  }

  private pushFeed(msg: Omit<LiteRadioMessage, 'id' | 'timestampStr'>): void {
    const entry: LiteRadioMessage = {
      id: `lite-msg-${this.msgSeq}`,
      timestampStr: formatClockHHMMSS(this.engine.getSnapshot().simTimeSec),
      ...msg,
    };
    this.msgSeq += 1;
    this.radioFeed = [entry, ...this.radioFeed].slice(0, MAX_RADIO_FEED);
  }

  private queueDialogue(turns: LiteRadioDialogueTurn[]): void {
    if (turns.length === 0) return;
    this.pendingDialogues.push(turns);
    // Add lead turn immediately to visible subtitle feed; subsequent turns also appear in feed
    for (const t of turns) {
      this.pushFeed({
        speakerRole: t.speakerRole,
        speakerLabel: t.speakerLabel,
        callsign: t.callsign,
        text: t.text,
        tone: t.tone,
      });
    }
  }

  drainDialogues(): LiteRadioDialogueTurn[][] {
    if (this.pendingDialogues.length === 0) return [];
    const out = this.pendingDialogues;
    this.pendingDialogues = [];
    return out;
  }

  drainAudioCues(): AudioEvent[] {
    const engineCues = this.engine.drainAudioEvents();
    const out = [...engineCues, ...this.pendingAudioCues];
    this.pendingAudioCues = [];
    return out;
  }

  private getLineProximity(train: TrainState, focusStationId: string): number {
    if (train.currentStationId === focusStationId) return 0;
    if (train.nextStationId === focusStationId) return 1;
    const futureIdx = train.routeStations.indexOf(focusStationId, Math.max(0, train.routeStationIndex));
    if (futureIdx === -1) return 999;
    return futureIdx - Math.max(0, train.routeStationIndex);
  }

  private selectManagedTrains(): TrainState[] {
    const snap = this.engine.getSnapshot();
    const focusSt = this.stage.focusStationId;
    const maxCount = this.controlScope === 'FULL_MANUAL' ? 12 : 8;
    const lineSet = new Set<LineId>(this.stage.focusLineIds);

    const candidates: Array<{ train: TrainState; dist: number }> = [];
    for (const train of snap.trains) {
      if (train.state === 'FINISHED' || train.state === 'CANCELLED') continue;
      if (train.trainType === 'OUT_OF_SERVICE') continue;
      if (this.controlScope === 'HYBRID' && !lineSet.has(train.lineId)) continue;
      const dist = this.getLineProximity(train, focusSt);
      const maxDist = this.controlScope === 'FULL_MANUAL' ? 2 : 2;
      if (dist <= maxDist) {
        candidates.push({ train, dist });
      }
    }

    // Prioritize trains already at/approaching focus station, then higher stress
    candidates.sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      const sa = this.stressByTrainId.get(a.train.id) ?? 0;
      const sb = this.stressByTrainId.get(b.train.id) ?? 0;
      return sb - sa;
    });

    return candidates.slice(0, maxCount).map((c) => c.train);
  }

  private getSafetyBlocker(train: TrainState): { blocked: boolean; reason: string | null; remainingSec: number | null } {
    const network = this.engine.getNetwork();
    const snap = this.engine.getSnapshot();
    const activeIncidents = snap.incidents.filter((i) => i.active && !i.resolved);
    const trainsById: Record<string, TrainState> = {};
    for (const t of snap.trains) trainsById[t.id] = t;

    const safety = isTrainStoppedBySafetyIncident(train, {
      network,
      trainsById,
      incidents: activeIncidents,
      weather: snap.weather,
    });
    if (!safety.blocked) {
      return { blocked: false, reason: null, remainingSec: null };
    }
    const locking = activeIncidents.find(
      (i) =>
        (i.requiresSafetyClearance && !i.safetyCleared) ||
        i.protectionRadioActive ||
        i.suspendsTrack,
    );
    return {
      blocked: true,
      reason: safety.reason ?? locking?.title ?? '安全確認中',
      remainingSec: locking ? Math.ceil(locking.remainingSec) : null,
    };
  }

  private getAlternatePlatform(
    train: TrainState,
    excludePlatformId?: string | null,
  ): { id: string; label: string } | null {
    const network = this.engine.getNetwork();
    const layout = network.stationLayouts[this.stage.focusStationId];
    if (!layout) return null;
    const exclude = excludePlatformId ?? train.assignedPlatformId;
    const alt = layout.platforms.find(
      (p) =>
        p.id !== exclude &&
        !p.faulted &&
        !p.held &&
        p.occupiedByTrainId === null &&
        platformSupportsLineDir(p, train.lineId, train.direction, 'ENTRY'),
    );
    return alt ? { id: alt.id, label: alt.label } : null;
  }

  private getShortTurnTarget(train: TrainState): string | null {
    const curIdx = Math.max(0, train.routeStationIndex);
    for (let i = curIdx + 1; i < Math.min(train.routeStations.length - 1, curIdx + 4); i += 1) {
      const sid = train.routeStations[i];
      if (STATIONS[sid]?.canTurnbackLines.includes(train.lineId)) {
        return sid;
      }
    }
    return null;
  }

  private findReadyDepotForStage(): { depotId: string; lineId: LineId; direction: DirectionId; label: string } | null {
    const snap = this.engine.getSnapshot();
    const lineSet = new Set<LineId>(this.stage.focusLineIds);
    for (const d of DEPOT_LIST) {
      const runtime = snap.depots.find((x) => x.id === d.id);
      if (!runtime || runtime.spareCount <= 0 || runtime.cooldownRemainingSec > 0) continue;
      const lineId = d.supportedLines.find((lid) => lineSet.has(lid));
      if (!lineId) continue;
      const dirs = getValidDirectionsForDepot(d.id, d.stationId, lineId);
      if (dirs.length === 0) continue;
      return {
        depotId: d.id,
        lineId,
        direction: dirs[0],
        label: `${d.nameJa}（${LINES[lineId].shortName}）`,
      };
    }
    return null;
  }

  private resolveFocusPlatform(
    train: TrainState,
    overridePlatformId?: string | null,
  ): { id: string | null; label: string } {
    const layout = this.engine.getNetwork().stationLayouts[this.stage.focusStationId];
    const candidateId = overridePlatformId ?? train.assignedPlatformId;
    if (candidateId && layout) {
      const found = layout.platforms.find((p) => p.id === candidateId);
      if (found) return { id: found.id, label: found.label };
    }
    if (layout) {
      const freeCompat = layout.platforms.find(
        (p) =>
          !p.faulted &&
          !p.held &&
          p.occupiedByTrainId === null &&
          platformSupportsLineDir(p, train.lineId, train.direction, 'ENTRY'),
      );
      if (freeCompat) return { id: freeCompat.id, label: freeCompat.label };

      const anyCompat = layout.platforms.find((p) =>
        platformSupportsLineDir(p, train.lineId, train.direction, 'ENTRY'),
      );
      if (anyCompat) return { id: anyCompat.id, label: anyCompat.label };
    }
    return { id: null, label: `${LINES[train.lineId].shortName}ホーム` };
  }

  private shortPlatformName(label: string): string {
    return label.replace(/\s*[（(].*$/, '').trim() || label;
  }

  tick(realDeltaSec: number): void {
    if (this.status !== 'RUNNING') return;
    const beforeSim = this.engine.getSnapshot().simTimeSec;
    this.engine.tick(realDeltaSec);
    const afterSnap = this.engine.getSnapshot();
    const simDt = Math.max(0, afterSnap.simTimeSec - beforeSim);
    if (simDt <= 0) return;

    this.elapsedSec = Math.max(0, afterSnap.simTimeSec - this.startSimSec);

    // Fire stage's gentle scripted events
    for (let i = 0; i < this.stage.scriptedEvents.length; i += 1) {
      if (this.firedEventIndices.has(i)) continue;
      const ev = this.stage.scriptedEvents[i];
      if (this.elapsedSec >= ev.triggerOffsetSec) {
        this.firedEventIndices.add(i);
        this.engine.triggerManualIncident({
          type: ev.type,
          lineId: ev.lineId,
          stationId: ev.stationId,
          ...(ev.toStationId ? { toStationId: ev.toStationId } : {}),
          durationSec: ev.durationSec,
          tsrSpeedKmh: ev.tsrSpeedKmh ?? null,
          suspendsTrackOverride: ev.suspendsTrack ?? false,
          activatesProtectionRadioOverride: ev.type === 'TRESPASS',
          titleOverride: ev.title,
        });
        this.queueDialogue([
          {
            speakerRole: ev.type === 'TRESPASS' ? 'EMERGENCY' : 'STATION',
            speakerLabel: ev.type === 'TRESPASS' ? ROLE_LABEL.EMERGENCY : ROLE_LABEL.STATION,
            callsign: null,
            text: ev.announceText,
            priority: 'EMERGENCY',
            tone: ev.type === 'TRESPASS' ? 'CRITICAL' : 'WARN',
            audioBefore: ev.type === 'TRESPASS' ? 'PROTECTION_RADIO' : 'CROWD_WARNING',
          },
        ]);
      }
    }

    // Announce newly cleared incidents warmly
    const activeIds = new Set(
      afterSnap.incidents.filter((i) => i.active && !i.resolved).map((i) => i.id),
    );
    for (const prevId of this.prevActiveIncidentIds) {
      if (!activeIds.has(prevId)) {
        this.pendingAudioCues.push('RECOVERY_CHIME');
        this.queueDialogue([
          {
            speakerRole: 'ATOS',
            speakerLabel: ROLE_LABEL.ATOS,
            callsign: null,
            text: '現場の安全確認が完了しました。発車待ちの列車に発車許可を出せます。',
            priority: 'HIGH',
            tone: 'POSITIVE',
            audioBefore: 'RECOVERY_CHIME',
          },
        ]);
      }
    }
    this.prevActiveIncidentIds = activeIds;

    // Two-gate ATC clearance enforcement & stress ramp
    const managed = this.selectManagedTrains();
    const network = this.engine.getNetwork();
    const focusSt = this.stage.focusStationId;

    for (const train of managed) {
      const safety = this.getSafetyBlocker(train);

      // Gate 1: Approach Hold
      if (
        train.nextStationId === focusSt &&
        train.currentStationId !== focusSt &&
        !this.clearedApproachIds.has(train.id)
      ) {
        const blk = network.blocks[train.currentBlockId];
        const ratio = blk && blk.lengthM > 0 ? train.blockProgressM / blk.lengthM : 0;
        if (ratio >= APPROACH_HOLD_PROGRESS_RATIO && !this.approachHeldByLite.has(train.id)) {
          this.engine.dispatch({ type: 'HOLD_TRAIN', trainId: train.id });
          this.approachHeldByLite.add(train.id);
          const stName = STATIONS[focusSt]?.nameJa ?? focusSt;
          this.queueDialogue([
            {
              speakerRole: 'DRIVER',
              speakerLabel: ROLE_LABEL.DRIVER,
              callsign: train.trainNumber,
              text: `${train.trainNumber}より指令、${stName}手前です。進入よろしいでしょうか？`,
              priority: 'NORMAL',
              tone: 'NORMAL',
              audioBefore: 'RADIO_SQUELCH_IN',
              audioAfter: 'RADIO_ROGER_BEEP',
            },
          ]);
        }
        if (this.approachHeldByLite.has(train.id) && !safety.blocked) {
          this.rampTrainStress(train, simDt * 1.9, afterSnap.simTimeSec);
        }
      }

      // Gate 2: Departure Hold once boarding completes
      if (train.currentStationId === focusSt) {
        if (this.approachHeldByLite.has(train.id)) {
          this.approachHeldByLite.delete(train.id);
        }
        if (!this.clearedDepartIds.has(train.id)) {
          if (train.dwellRemainingSec <= 4 && !this.departHeldByLite.has(train.id)) {
            this.engine.dispatch({ type: 'HOLD_TRAIN', trainId: train.id });
            this.departHeldByLite.add(train.id);
          }
          if (this.departHeldByLite.has(train.id) && !safety.blocked) {
            this.rampTrainStress(train, simDt * 1.8, afterSnap.simTimeSec);
          }
        }
      }
    }

    for (const train of afterSnap.trains) {
      if (
        this.clearedDepartIds.has(train.id) &&
        !this.countedDepartIds.has(train.id) &&
        train.currentStationId !== focusSt
      ) {
        this.countedDepartIds.add(train.id);
        this.dispatchedCount += 1;
        const isOnTime = train.delaySec < 180;
        if (isOnTime) this.onTimeDispatches += 1;
        this.streak += 1;
        this.score += (isOnTime ? 80 : 40) + Math.min(60, this.streak * 10);
        this.safetyMeter = Math.min(100, this.safetyMeter + 2);
        this.pendingAudioCues.push('DEPARTURE_MELODY', 'DOOR_CLOSE');
      }
    }

    // Check stage completion or failure
    if (this.safetyMeter <= 0) {
      this.safetyMeter = 0;
      this.finishStage(false);
    } else if (this.dispatchedCount >= this.stage.targetDispatches || this.elapsedSec >= this.stage.durationSec) {
      this.finishStage(this.dispatchedCount >= Math.max(1, Math.floor(this.stage.targetDispatches * 0.5)));
    }
  }

  private rampTrainStress(train: TrainState, delta: number, simTimeSec: number): void {
    const next = Math.min(100, (this.stressByTrainId.get(train.id) ?? 0) + delta);
    this.stressByTrainId.set(train.id, next);
    const lastPenalty = this.lastStressPenaltyAtByTrain.get(train.id) ?? -9999;
    if (next >= 100 && simTimeSec - lastPenalty >= 30) {
      this.lastStressPenaltyAtByTrain.set(train.id, simTimeSec);
      this.stressByTrainId.set(train.id, 62);
      this.streak = 0;
      this.safetyMeter = Math.max(0, this.safetyMeter - 12);
      this.pendingAudioCues.push('CROWD_WARNING');
      this.queueDialogue([
        {
          speakerRole: 'CONDUCTOR',
          speakerLabel: ROLE_LABEL.CONDUCTOR,
          callsign: train.trainNumber,
          text: `${train.trainNumber}車掌より指令、お客様をお待たせしております。早めの許可をお願いします！`,
          priority: 'HIGH',
          tone: 'WARN',
          audioBefore: 'RADIO_SQUELCH_IN',
        },
      ]);
    }
  }

  private finishStage(cleared: boolean): void {
    if (this.status !== 'RUNNING') return;
    this.status = cleared ? 'CLEARED' : 'FAILED';
    this.engine.setPaused(true);

    let stars: 0 | 1 | 2 | 3 = 0;
    let grade: LiteStageResult['grade'] = 'D';
    if (cleared) {
      if (this.safetyMeter >= 85 && this.dispatchedCount >= this.stage.targetDispatches) {
        stars = 3;
        grade = this.onTimeDispatches >= Math.floor(this.targetOrMin() * 0.7) ? 'S' : 'A';
      } else if (this.safetyMeter >= 55 && this.dispatchedCount >= Math.floor(this.stage.targetDispatches * 0.8)) {
        stars = 2;
        grade = 'B';
      } else {
        stars = 1;
        grade = 'C';
      }
    }

    const summaryComment = !cleared
      ? '安全度メーターが尽きました。ストレスの高い列車や安全確認待ちに気をつけて再挑戦してみましょう！'
      : stars === 3
        ? 'お見事！正確な無線許可とスムーズなさばきで定刻運行を達成しました！'
        : stars === 2
          ? 'ナイス運行管理！次は待機ストレスを抑えて★3（S評価）を目指しましょう。'
          : 'まずはクリア達成！事前発車予約や待避を使うとぐっと楽になります。';

    this.result = {
      stageId: this.stage.id,
      cleared,
      stars,
      grade,
      dispatchedCount: this.dispatchedCount,
      targetDispatches: this.stage.targetDispatches,
      onTimeDispatches: this.onTimeDispatches,
      safetyMeter: Math.round(this.safetyMeter),
      score: this.score,
      elapsedSec: Math.round(this.elapsedSec),
      summaryComment,
    };

    this.pendingAudioCues.push(cleared ? 'ALL_CLEAR_JINGLE' : 'MISSION_FAIL');
    this.queueDialogue([
      {
        speakerRole: 'ATOS',
        speakerLabel: ROLE_LABEL.ATOS,
        callsign: null,
        text: cleared
          ? `本日の勤務お疲れさまでした。目標${this.dispatchedCount}本の発車指示を完遂しました。`
          : '勤務を終了します。もう一度チャレンジしましょう。',
        priority: 'HIGH',
        tone: cleared ? 'POSITIVE' : 'WARN',
      },
    ]);
  }

  private targetOrMin(): number {
    return Math.max(1, this.stage.targetDispatches);
  }

  executeAction(action: LiteStripAction): { ok: boolean; message: string } {
    const snap = this.engine.getSnapshot();
    const stName = STATIONS[this.stage.focusStationId]?.nameJa ?? this.stage.focusStationId;

    if (action.kind === 'SET_JUNCTION_PRIORITY' && action.junctionMode) {
      const res = this.engine.dispatch({
        type: 'SET_JUNCTION_PRIORITY',
        stationId: 'hebikubo-jn',
        mode: action.junctionMode,
      });
      if (res.ok) {
        const modeLabel =
          action.junctionMode === 'JO_PRIORITY'
            ? '横須賀線優先'
            : action.junctionMode === 'JS_PRIORITY'
              ? '湘南新宿ライン優先'
              : '先着順';
        this.score += 40;
        this.queueDialogue([
          {
            speakerRole: 'DISPATCH',
            speakerLabel: ROLE_LABEL.DISPATCH,
            callsign: null,
            text: `蛇窪信号場、合流順序を${modeLabel}へ切り替えます。`,
            priority: 'HIGH',
            tone: 'NORMAL',
            audioBefore: 'RADIO_SQUELCH_IN',
            audioAfter: 'RADIO_ROGER_BEEP',
          },
          {
            speakerRole: 'ATOS',
            speakerLabel: ROLE_LABEL.ATOS,
            callsign: null,
            text: `了解、蛇窪信号場を${modeLabel}で設定しました。`,
            priority: 'HIGH',
            tone: 'POSITIVE',
            audioAfter: 'RADIO_SQUELCH_OUT',
          },
        ]);
      }
      return { ok: res.ok, message: res.message };
    }

    if (action.kind === 'DISPATCH_EXTRA_LITE') {
      const ready = this.findReadyDepotForStage();
      if (!ready) {
        return { ok: false, message: '現在出区可能な予備編成がありません。' };
      }
      const res = this.engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: ready.depotId as never,
        lineId: ready.lineId,
        direction: ready.direction,
      });
      if (res.ok) {
        this.score += 120;
        this.queueDialogue([
          {
            speakerRole: 'DISPATCH',
            speakerLabel: ROLE_LABEL.DISPATCH,
            callsign: null,
            text: `${ready.label}、混雑緩和のため臨時列車を出区してください。`,
            priority: 'HIGH',
            tone: 'NORMAL',
            audioBefore: 'RADIO_SQUELCH_IN',
            audioAfter: 'RADIO_ROGER_BEEP',
          },
          {
            speakerRole: 'STATION',
            speakerLabel: ROLE_LABEL.STATION,
            callsign: null,
            text: '了解しました。ただちに臨時列車を本線へ送り出します！',
            priority: 'HIGH',
            tone: 'POSITIVE',
            audioAfter: 'RECOVERY_CHIME',
          },
        ]);
      }
      return { ok: res.ok, message: res.message };
    }

    if (!action.trainId) {
      return { ok: false, message: '対象列車が指定されていません。' };
    }
    const train = snap.trains.find((t) => t.id === action.trainId);
    if (!train) {
      return { ok: false, message: '対象列車はすでに通過・終了しています。' };
    }

    const safety = this.getSafetyBlocker(train);
    const platLabel = this.resolveFocusPlatform(train, action.platformId).label;
    const shortPlat = this.shortPlatformName(platLabel);

    if (action.kind === 'WAIT_SAFETY') {
      const msg = `${train.trainNumber}、ただいま${safety.reason ?? '現場安全確認中'}のため発車を保留しています。あと約${safety.remainingSec ?? 30}秒お待ちください。`;
      this.queueDialogue([
        {
          speakerRole: 'STATION',
          speakerLabel: ROLE_LABEL.STATION,
          callsign: train.trainNumber,
          text: msg,
          priority: 'HIGH',
          tone: 'WARN',
          audioBefore: 'RADIO_BEEP',
        },
      ]);
      return { ok: false, message: msg };
    }

    if (action.kind === 'CLEAR_APPROACH' || action.kind === 'CHANGE_PLATFORM_AND_APPROACH') {
      if (action.kind === 'CHANGE_PLATFORM_AND_APPROACH' && action.platformId) {
        this.engine.dispatch({
          type: 'CHANGE_PLATFORM',
          trainId: train.id,
          stationId: this.stage.focusStationId,
          platformId: action.platformId,
        });
      }
      this.clearedApproachIds.add(train.id);
      this.approachHeldByLite.delete(train.id);
      this.stressByTrainId.set(train.id, Math.max(0, (this.stressByTrainId.get(train.id) ?? 0) - 35));
      if (!safety.blocked) {
        this.engine.dispatch({ type: 'RESUME_TRAIN', trainId: train.id });
      }
      this.streak += 1;
      this.score += 80 + Math.min(60, this.streak * 10);
      this.pendingAudioCues.push('CLICK_OK');
      this.queueDialogue([
        {
          speakerRole: 'DISPATCH',
          speakerLabel: ROLE_LABEL.DISPATCH,
          callsign: train.trainNumber,
          text:
            action.kind === 'CHANGE_PLATFORM_AND_APPROACH'
              ? `${train.trainNumber}、${stName}${shortPlat}へ変更して進入よろしいです。`
              : `${train.trainNumber}、${stName}${shortPlat}、場内進行。進入よろしいです。`,
          priority: 'HIGH',
          pauseAfterMs: 280,
          tone: 'NORMAL',
          audioBefore: 'RADIO_SQUELCH_IN',
          audioAfter: 'RADIO_ROGER_BEEP',
        },
        {
          speakerRole: 'DRIVER',
          speakerLabel: ROLE_LABEL.DRIVER,
          callsign: train.trainNumber,
          text: `${train.trainNumber}了解、${stName}${shortPlat}へ進入します。`,
          priority: 'HIGH',
          tone: 'POSITIVE',
          audioBefore: 'RADIO_SQUELCH_IN',
          audioAfter: 'RADIO_SQUELCH_OUT',
        },
      ]);
      return { ok: true, message: `${train.trainNumber} に ${platLabel} 進入許可を出しました。` };
    }

    if (action.kind === 'PRECLEAR_DEPART') {
      this.clearedDepartIds.add(train.id);
      this.departHeldByLite.delete(train.id);
      this.stressByTrainId.set(train.id, 0);
      this.score += 90;
      this.pendingAudioCues.push('ROUTE_LOCK');
      this.queueDialogue([
        {
          speakerRole: 'DISPATCH',
          speakerLabel: ROLE_LABEL.DISPATCH,
          callsign: train.trainNumber,
          text: `${train.trainNumber}、乗降が完了しだい、${stName}${shortPlat}から発車よろしいです。`,
          priority: 'HIGH',
          pauseAfterMs: 260,
          tone: 'NORMAL',
          audioBefore: 'RADIO_SQUELCH_IN',
          audioAfter: 'RADIO_ROGER_BEEP',
        },
        {
          speakerRole: 'CONDUCTOR',
          speakerLabel: ROLE_LABEL.CONDUCTOR,
          callsign: train.trainNumber,
          text: `${train.trainNumber}車掌了解、乗降終了しだい出発します。`,
          priority: 'HIGH',
          tone: 'POSITIVE',
          audioAfter: 'RADIO_SQUELCH_OUT',
        },
      ]);
      return { ok: true, message: `${train.trainNumber} の発車予約をセットしました。` };
    }

    if (action.kind === 'CLEAR_DEPART') {
      // Safe protection: politely refuse instead of triggering instant fatal Game Over!
      if (safety.blocked) {
        const msg = `${train.trainNumber}、${safety.reason ?? '現場の安全確認中'}のため発車できません。あと約${safety.remainingSec ?? 30}秒お待ちください。`;
        this.pendingAudioCues.push('BLOCK_REJECT');
        this.queueDialogue([
          {
            speakerRole: 'EMERGENCY',
            speakerLabel: ROLE_LABEL.EMERGENCY,
            callsign: train.trainNumber,
            text: `安全ブロック：${msg}`,
            priority: 'EMERGENCY',
            tone: 'CRITICAL',
          },
        ]);
        return { ok: false, message: msg };
      }

      const res = this.engine.dispatch({ type: 'RESUME_TRAIN', trainId: train.id });
      this.clearedDepartIds.add(train.id);
      this.countedDepartIds.add(train.id);
      this.departHeldByLite.delete(train.id);
      this.stressByTrainId.set(train.id, 0);
      this.dispatchedCount += 1;
      const isOnTime = train.delaySec < 180;
      if (isOnTime) this.onTimeDispatches += 1;
      this.streak += 1;
      this.score += (isOnTime ? 150 : 100) + Math.min(100, this.streak * 15);
      this.safetyMeter = Math.min(100, this.safetyMeter + 2);
      this.queueDialogue([
        {
          speakerRole: 'DISPATCH',
          speakerLabel: ROLE_LABEL.DISPATCH,
          callsign: train.trainNumber,
          text: `${train.trainNumber}、${stName}${shortPlat}、発車よろしいです。`,
          priority: 'HIGH',
          pauseAfterMs: 320,
          tone: 'NORMAL',
          audioBefore: 'RADIO_SQUELCH_IN',
          audioAfter: 'RADIO_ROGER_BEEP',
        },
        {
          speakerRole: 'DRIVER',
          speakerLabel: ROLE_LABEL.DRIVER,
          callsign: train.trainNumber,
          text: `${train.trainNumber}了解、出発進行。ドアを閉めます。`,
          priority: 'HIGH',
          tone: 'POSITIVE',
          audioBefore: 'DEPARTURE_MELODY',
          audioAfter: 'DOOR_CLOSE',
        },
      ]);
      if (this.dispatchedCount >= this.stage.targetDispatches) {
        this.finishStage(true);
      }
      return { ok: res.ok || true, message: `${train.trainNumber} に発車許可を出しました！（${this.dispatchedCount}/${this.stage.targetDispatches}本）` };
    }

    if (action.kind === 'EXTEND_HOLD') {
      this.stressByTrainId.set(train.id, Math.max(0, (this.stressByTrainId.get(train.id) ?? 0) - 20));
      this.engine.dispatch({ type: 'HOLD_TRAIN', trainId: train.id });
      this.departHeldByLite.add(train.id);
      this.queueDialogue([
        {
          speakerRole: 'DISPATCH',
          speakerLabel: ROLE_LABEL.DISPATCH,
          callsign: train.trainNumber,
          text: `${train.trainNumber}、間隔調整のため${stName}${shortPlat}で少々待機してください。`,
          priority: 'NORMAL',
          pauseAfterMs: 260,
          tone: 'NORMAL',
          audioBefore: 'RADIO_SQUELCH_IN',
        },
        {
          speakerRole: 'DRIVER',
          speakerLabel: ROLE_LABEL.DRIVER,
          callsign: train.trainNumber,
          text: `${train.trainNumber}了解、${stName}で待機します。`,
          priority: 'NORMAL',
          tone: 'NORMAL',
          audioAfter: 'RADIO_SQUELCH_OUT',
        },
      ]);
      return { ok: true, message: `${train.trainNumber} を一時待機させました。` };
    }

    if (action.kind === 'YIELD_OVERTAKE') {
      this.engine.dispatch({ type: 'SET_OVERTAKE', trainId: train.id, enabled: true });
      this.score += 110;
      this.queueDialogue([
        {
          speakerRole: 'DISPATCH',
          speakerLabel: ROLE_LABEL.DISPATCH,
          callsign: train.trainNumber,
          text: `${train.trainNumber}、後続の快速を先行させます。待避してください。`,
          priority: 'HIGH',
          pauseAfterMs: 280,
          tone: 'NORMAL',
          audioBefore: 'RADIO_SQUELCH_IN',
          audioAfter: 'RADIO_ROGER_BEEP',
        },
        {
          speakerRole: 'CONDUCTOR',
          speakerLabel: ROLE_LABEL.CONDUCTOR,
          callsign: train.trainNumber,
          text: `${train.trainNumber}車掌了解。通過待ちのご案内放送を入れます。`,
          priority: 'HIGH',
          tone: 'POSITIVE',
          audioAfter: 'RADIO_SQUELCH_OUT',
        },
      ]);
      return { ok: true, message: `${train.trainNumber} に待避（快速先行）を指示しました。` };
    }

    if (action.kind === 'SHORT_TURN' && action.turnStationId) {
      const turnName = STATIONS[action.turnStationId]?.nameJa ?? action.turnStationId;
      const res = this.engine.dispatch({
        type: 'SHORT_TURN',
        trainId: train.id,
        turnStationId: action.turnStationId,
        autoTurnback: true,
      });
      if (res.ok) {
        this.score += 120;
        this.queueDialogue([
          {
            speakerRole: 'DISPATCH',
            speakerLabel: ROLE_LABEL.DISPATCH,
            callsign: train.trainNumber,
            text: `${train.trainNumber}、遅延回復のため${turnName}駅で途中折返しを実施します。`,
            priority: 'HIGH',
            pauseAfterMs: 280,
            tone: 'NORMAL',
            audioBefore: 'RADIO_SQUELCH_IN',
            audioAfter: 'RADIO_ROGER_BEEP',
          },
          {
            speakerRole: 'CONDUCTOR',
            speakerLabel: ROLE_LABEL.CONDUCTOR,
            callsign: train.trainNumber,
            text: `${train.trainNumber}了解、${turnName}行き変更の案内を放送します。`,
            priority: 'HIGH',
            tone: 'POSITIVE',
            audioAfter: 'RADIO_SQUELCH_OUT',
          },
        ]);
      }
      return { ok: res.ok, message: res.message };
    }

    return { ok: false, message: '実行できない操作です。' };
  }

  getSnapshot(): LiteSnapshot {
    const snap = this.engine.getSnapshot();
    const network = this.engine.getNetwork();
    const focusSt = this.stage.focusStationId;
    const focusCrowd = snap.stationCrowds[focusSt];
    const activeIncidents = snap.incidents.filter((i) => i.active && !i.resolved);
    const topInc = activeIncidents[0] ?? null;
    const managed = this.selectManagedTrains();

    const strips: LiteTrainStrip[] = managed.map((train) => {
      const lineDef = LINES[train.lineId];
      const safety = this.getSafetyBlocker(train);
      const focusPlat = this.resolveFocusPlatform(train);
      const platLabel = focusPlat.label;
      const isAtFocus = train.currentStationId === focusSt;
      const isApproaching = !isAtFocus && train.nextStationId === focusSt;
      const blk = network.blocks[train.currentBlockId];
      const blkRatio = blk && blk.lengthM > 0 ? Math.max(0, Math.min(1, train.blockProgressM / blk.lengthM)) : 0;

      let phase: LiteTrainPhase = 'INBOUND';
      let phaseLabel = '接近中';
      let progressRatio = 0.12;
      const actions: LiteStripAction[] = [];

      if (isAtFocus) {
        progressRatio = 0.5;
        if (this.clearedDepartIds.has(train.id)) {
          phase = 'DEPARTED';
          phaseLabel = '発車準備/出発済';
        } else if (safety.blocked) {
          phase = 'SAFETY_WAIT';
          phaseLabel = '安全確認中';
          actions.push({
            id: `${train.id}-wait-safety`,
            kind: 'WAIT_SAFETY',
            trainId: train.id,
            label: `🔒 安全確認中（残約${safety.remainingSec ?? 30}秒）`,
            subLabel: safety.reason ?? undefined,
            tone: 'locked',
          });
        } else if (train.dwellRemainingSec > 4 && !this.departHeldByLite.has(train.id)) {
          phase = 'BOARDING';
          phaseLabel = `乗降中 (${Math.ceil(train.dwellRemainingSec)}s)`;
          actions.push({
            id: `${train.id}-preclear`,
            kind: 'PRECLEAR_DEPART',
            trainId: train.id,
            label: '先に発車予約',
            subLabel: '乗降完了しだい自動発車',
            tone: 'sky',
          });
        } else {
          phase = 'WAIT_DEPART';
          phaseLabel = '発車許可待ち！';
          actions.push({
            id: `${train.id}-depart`,
            kind: 'CLEAR_DEPART',
            trainId: train.id,
            label: '発車許可',
            subLabel: `${platLabel} 出発進行`,
            tone: 'emerald',
          });
          actions.push({
            id: `${train.id}-hold`,
            kind: 'EXTEND_HOLD',
            trainId: train.id,
            label: '少し待機',
            tone: 'slate',
          });
          if (
            train.trainType === 'LOCAL' &&
            train.lineId !== 'JY' &&
            STATIONS[focusSt]?.hasOvertake &&
            !train.yieldForOvertake
          ) {
            actions.push({
              id: `${train.id}-overtake`,
              kind: 'YIELD_OVERTAKE',
              trainId: train.id,
              label: '快速を先行',
              tone: 'amber',
            });
          }
          if (train.delaySec >= 180) {
            const turnId = this.getShortTurnTarget(train);
            if (turnId) {
              actions.push({
                id: `${train.id}-turn`,
                kind: 'SHORT_TURN',
                trainId: train.id,
                turnStationId: turnId,
                label: `${STATIONS[turnId]?.nameJa ?? turnId}で折返し`,
                tone: 'amber',
              });
            }
          }
        }
      } else if (isApproaching) {
        progressRatio = 0.2 + blkRatio * 0.25;
        if (this.clearedApproachIds.has(train.id)) {
          phase = 'INBOUND';
          phaseLabel = `${platLabel} 進入許可済`;
        } else if (this.approachHeldByLite.has(train.id) || blkRatio >= APPROACH_HOLD_PROGRESS_RATIO * 0.7) {
          phase = 'WAIT_APPROACH';
          phaseLabel = '進入許可待ち！';
          actions.push({
            id: `${train.id}-approach`,
            kind: 'CLEAR_APPROACH',
            trainId: train.id,
            platformId: focusPlat.id ?? undefined,
            platformLabel: platLabel,
            label: `${platLabel}へ進入許可`,
            tone: 'sky',
          });
          const alt = this.getAlternatePlatform(train, focusPlat.id);
          if (alt) {
            actions.push({
              id: `${train.id}-alt`,
              kind: 'CHANGE_PLATFORM_AND_APPROACH',
              trainId: train.id,
              platformId: alt.id,
              platformLabel: alt.label,
              label: `${alt.label}へ変更進入`,
              tone: 'amber',
            });
          }
        } else {
          phase = 'INBOUND';
          phaseLabel = 'まもなく進入';
          actions.push({
            id: `${train.id}-approach-early`,
            kind: 'CLEAR_APPROACH',
            trainId: train.id,
            platformId: focusPlat.id ?? undefined,
            platformLabel: platLabel,
            label: `${platLabel}へ進入予約`,
            tone: 'sky',
          });
        }
      } else {
        phase = 'INBOUND';
        phaseLabel = '2駅手前 接近中';
        progressRatio = 0.06;
      }

      return {
        trainId: train.id,
        trainNumber: train.trainNumber,
        lineId: train.lineId,
        lineShortName: lineDef.shortName,
        lineColor: lineDef.color,
        trainType: train.trainType,
        trainTypeJa: TRAIN_TYPE_JA[train.trainType] ?? train.trainType,
        direction: train.direction,
        directionLabel: lineDef.directionLabels[train.direction] ?? train.direction,
        destinationName: train.destinationName,
        assignedPlatformId: train.assignedPlatformId,
        assignedPlatformLabel: platLabel,
        phase,
        phaseLabel,
        stressPct: Math.round(this.stressByTrainId.get(train.id) ?? 0),
        delayMin: Math.floor(train.delaySec / 60),
        dwellRemainingSec: Math.ceil(train.dwellRemainingSec),
        safetyReason: safety.reason,
        safetyRemainingSec: safety.remainingSec,
        progressRatio,
        actions,
      };
    });

    // Sort strips by action urgency for effortless player scanning
    const phaseOrder: Record<LiteTrainPhase, number> = {
      WAIT_DEPART: 0,
      WAIT_APPROACH: 1,
      SAFETY_WAIT: 2,
      BOARDING: 3,
      INBOUND: 4,
      DEPARTED: 5,
    };
    strips.sort((a, b) => {
      if (phaseOrder[a.phase] !== phaseOrder[b.phase]) {
        return phaseOrder[a.phase] - phaseOrder[b.phase];
      }
      return b.stressPct - a.stressPct;
    });

    const readyDepot = this.findReadyDepotForStage();

    return {
      stage: this.stage,
      controlScope: this.controlScope,
      status: this.status,
      simTimeSec: snap.simTimeSec,
      timestampStr: snap.timestampStr,
      elapsedSec: Math.round(this.elapsedSec),
      remainingSec: Math.max(0, Math.round(this.stage.durationSec - this.elapsedSec)),
      paused: snap.paused,
      speedMultiplier: snap.speedMultiplier,
      safetyMeter: Math.round(this.safetyMeter),
      score: this.score,
      streak: this.streak,
      dispatchedCount: this.dispatchedCount,
      targetDispatches: this.stage.targetDispatches,
      onTimeDispatches: this.onTimeDispatches,
      focusStationName: STATIONS[focusSt]?.nameJa ?? focusSt,
      focusStationCrowdPct: Math.round(focusCrowd?.crowdPct ?? 35),
      focusStationRestricted: Boolean(focusCrowd?.entryRestricted),
      weatherPhase: snap.weather.timeOfDayPhase,
      weatherCondition: snap.weather.condition,
      windSpeedMs: Math.round(snap.weather.windSpeedMs),
      activeIncidentTitle: topInc?.title ?? null,
      activeIncidentSafetyLocked: Boolean(topInc && topInc.requiresSafetyClearance && !topInc.safetyCleared),
      activeIncidentRemainingSec: topInc ? Math.ceil(topInc.remainingSec) : null,
      junctionPriorityMode: snap.junctionPriority['hebikubo-jn'] ?? 'FIFO',
      extraTrainAvailable: Boolean(readyDepot && (focusCrowd?.crowdPct ?? 0) >= 60),
      extraTrainLabel: readyDepot?.label ?? null,
      strips,
      radioFeed: this.radioFeed,
      result: this.result,
    };
  }
}
