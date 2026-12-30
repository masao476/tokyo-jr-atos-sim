/**
 * TOKYO ATOS-23 — Dispatch Command Executor & Safety Validator (src/sim/dispatch.ts)
 *
 * 全16種の指令コマンド（主要9種＋手動連動制御・平面交差優先制御・直通運転系統分離）を
 * 厳格な保安検証・連鎖閉塞保護・日本語応答メッセージ・AudioEvent キューとともに実装する。
 *
 * === throughServices Polarity Contract ===
 * - `UENO_TOKYO`:           `true` = 直通運転中（通常）, `false` = 上野・東京折返し（直通中止）
 * - `SOBU_YOKOSUKA`:        `true` = 直通運転中（通常）, `false` = 東京地下折返し（直通中止）
 * - `SHONAN_SHINJUKU`:      `true` = 直通運転中（通常）, `false` = 池袋/大崎打切り・蛇窪回避（直通中止）
 * - `OCHANOMIZU_CROSSOVER`: `true` = 御茶ノ水緊急緩急渡り運用 有効, `false` = 通常分離運転
 * - `KEIHIN_RAPID_SUSPEND`: `true` = 京浜東北線 快速運転中止（全列各駅停車化）, `false` = 通常ダイヤ種別
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  AudioEvent,
  BlockSection,
  DepotId,
  DirectionId,
  DispatchCommand,
  DispatchResult,
  IncidentState,
  LineId,
  PlatformTrack,
  RadioCategory,
  ThroughServiceKey,
  TimePeriod,
  TimetableStop,
  TrackNetwork,
  TrainState,
  TrainType,
} from './types';
import { LINES } from './data/lines';
import { ROLLING_STOCK } from './data/rollingStock';
import { STATIONS } from './data/stations';
import { getSegmentBlocks } from './data/tracks';
import {
  platformSupportsLineDir,
  releaseAllRoutesForTrain,
  releaseRoute,
  requestRoute,
  setJunctionPriority,
  toggleSignalHold,
} from './interlocking';

// ============================================================================
// 1. Public Dispatch Context & Default Through-Service State
// ============================================================================

/**
 * 指令実行コンテキスト。`AtosSimulationEngine` やテストハーネスから注入する。
 */
export interface DispatchContext {
  network: TrackNetwork;
  trainsById: Record<string, TrainState>;
  stationHeld: Record<string, boolean>;
  scopedStationHolds?: Record<string, boolean>;
  throughServices: Record<ThroughServiceKey, boolean>;
  simTimeSec: number;
  period?: TimePeriod;
  activeIncidents?: IncidentState[];
  addLog: (
    category: RadioCategory,
    lineId: LineId | null,
    stationId: string | null,
    trainNumber: string | null,
    text: string,
  ) => void;
  emitAudio: (cue: AudioEvent) => void;
  spawnExtraTrain: (
    depotId: DepotId,
    lineId: LineId,
    direction: DirectionId,
    trainType?: TrainType,
  ) => { ok: boolean; train?: TrainState; message: string };
  executeTurnbackNow?: (train: TrainState) => void;
  resolveSectionIncidents?: (
    lineId: LineId,
    fromStationId: string,
    toStationId: string,
    direction?: DirectionId,
  ) => void;
}

/**
 * 直通運転・特殊運行系統のデフォルト状態。
 *
 * Polarity:
 * - `UENO_TOKYO`, `SOBU_YOKOSUKA`, `SHONAN_SHINJUKU`: `true` = 通常直通運転中
 * - `OCHANOMIZU_CROSSOVER`: `true` = 御茶ノ水緊急渡り線運用 有効
 * - `KEIHIN_RAPID_SUSPEND`: `true` = 京浜東北線 快速中止（各駅停車化）
 */
export const DEFAULT_THROUGH_SERVICES: Record<ThroughServiceKey, boolean> = {
  UENO_TOKYO: true,
  SOBU_YOKOSUKA: true,
  SHONAN_SHINJUKU: true,
  OCHANOMIZU_CROSSOVER: false,
  KEIHIN_RAPID_SUSPEND: false,
};

// ============================================================================
// 2. Shared Topology & Safety Helpers
// ============================================================================

function reject(
  ctx: DispatchContext,
  code: string,
  message: string,
  soundCue: AudioEvent = 'BLOCK_REJECT',
): DispatchResult {
  ctx.emitAudio(soundCue);
  return { ok: false, code, message, soundCue };
}

function succeed(
  ctx: DispatchContext,
  code: string,
  message: string,
  soundCue: AudioEvent = 'CLICK_OK',
): DispatchResult {
  ctx.emitAudio(soundCue);
  return { ok: true, code, message, soundCue };
}

function getStationName(stationId: string): string {
  return STATIONS[stationId]?.nameJa ?? stationId;
}

function getLineShortName(lineId: LineId): string {
  return LINES[lineId]?.shortName ?? lineId;
}

function getDirectionLabel(lineId: LineId, direction: DirectionId): string {
  return LINES[lineId]?.directionLabels[direction] ?? direction;
}

function formatScopedStationLabel(
  stationId: string,
  lineId: LineId,
  direction?: DirectionId,
): string {
  const stName = getStationName(stationId);
  const lineShort = getLineShortName(lineId);
  const dirLabel = direction ? getDirectionLabel(lineId, direction) : '全方向';
  return `${stName}駅（${lineShort} ${dirLabel}）`;
}

function isActiveTrain(train: TrainState): boolean {
  return train.state !== 'FINISHED' && train.state !== 'CANCELLED';
}

function getOptionalCaution25(cmd: DispatchCommand): boolean | undefined {
  if ('caution25' in cmd) {
    const val = (cmd as { caution25?: unknown }).caution25;
    if (typeof val === 'boolean') return val;
  }
  return undefined;
}

/**
 * 路線上の2駅間（隣接・非隣接問わず）を結ぶ両方向の閉塞区間を取得する。
 * 共用区間（JA/JS, JT/JJ, JO/JS）も `getSegmentBlocks` 経由で同一の物理閉塞を返す。
 */
export function getSectionBlocksBothDirections(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
): BlockSection[] {
  const line = LINES[lineId];
  const dirs: DirectionId[] = line ? [...line.directions] : ['UP', 'DOWN'];
  const collected = new Map<string, BlockSection>();

  const collectAdjacentPair = (a: string, b: string): void => {
    for (const dir of dirs) {
      for (const blk of getSegmentBlocks(network, lineId, a, b, dir)) {
        collected.set(blk.id, blk);
      }
      for (const blk of getSegmentBlocks(network, lineId, b, a, dir)) {
        collected.set(blk.id, blk);
      }
    }
  };

  collectAdjacentPair(fromStationId, toStationId);
  if (collected.size > 0) {
    return Array.from(collected.values());
  }

  // 非隣接の2駅が渡された場合は路線配列上の最短経路を辿る
  if (line) {
    const stations = line.stations;
    const n = stations.length;
    const iA = stations.indexOf(fromStationId);
    const iB = stations.indexOf(toStationId);
    if (iA !== -1 && iB !== -1 && iA !== iB) {
      if (line.isLoop) {
        const cwSteps = (iB - iA + n) % n;
        const ccwSteps = (iA - iB + n) % n;
        if (cwSteps <= ccwSteps) {
          for (let step = 0; step < cwSteps; step += 1) {
            collectAdjacentPair(stations[(iA + step) % n], stations[(iA + step + 1) % n]);
          }
        } else {
          for (let step = 0; step < ccwSteps; step += 1) {
            collectAdjacentPair(stations[(iA - step + n) % n], stations[(iA - step - 1 + n) % n]);
          }
        }
      } else {
        const lo = Math.min(iA, iB);
        const hi = Math.max(iA, iB);
        for (let i = lo; i < hi; i += 1) {
          collectAdjacentPair(stations[i], stations[i + 1]);
        }
      }
    }
  }

  return Array.from(collected.values());
}

/**
 * 路線上の2駅間（隣接・非隣接問わず）を結ぶ閉塞区間を取得する。
 * `direction` 指定時はその進行方向の閉塞のみを返し、駅順が逆でも自動補完する。
 */
export function getSectionBlocksDirectional(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction?: DirectionId,
): BlockSection[] {
  if (!direction) {
    return getSectionBlocksBothDirections(network, lineId, fromStationId, toStationId);
  }

  const line = LINES[lineId];
  const collected = new Map<string, BlockSection>();

  const collectAdjacentPair = (a: string, b: string): void => {
    for (const blk of getSegmentBlocks(network, lineId, a, b, direction)) {
      if (blk.direction === direction) {
        collected.set(blk.id, blk);
      }
    }
    for (const blk of getSegmentBlocks(network, lineId, b, a, direction)) {
      if (blk.direction === direction) {
        collected.set(blk.id, blk);
      }
    }
  };

  collectAdjacentPair(fromStationId, toStationId);
  if (collected.size > 0) {
    return Array.from(collected.values());
  }

  // 非隣接の2駅が渡された場合は路線配列上の最短経路を辿る
  if (line) {
    const stations = line.stations;
    const n = stations.length;
    const iA = stations.indexOf(fromStationId);
    const iB = stations.indexOf(toStationId);
    if (iA !== -1 && iB !== -1 && iA !== iB) {
      if (line.isLoop) {
        const cwSteps = (iB - iA + n) % n;
        const ccwSteps = (iA - iB + n) % n;
        if (cwSteps <= ccwSteps) {
          for (let step = 0; step < cwSteps; step += 1) {
            collectAdjacentPair(stations[(iA + step) % n], stations[(iA + step + 1) % n]);
          }
        } else {
          for (let step = 0; step < ccwSteps; step += 1) {
            collectAdjacentPair(stations[(iA - step + n) % n], stations[(iA - step - 1 + n) % n]);
          }
        }
      } else {
        const lo = Math.min(iA, iB);
        const hi = Math.max(iA, iB);
        for (let i = lo; i < hi; i += 1) {
          collectAdjacentPair(stations[i], stations[i + 1]);
        }
      }
    }
  }

  return Array.from(collected.values());
}

function getStationIndexAhead(
  train: TrainState,
  stationId: string,
  allowCurrentStation: boolean = false,
): number {
  const baseIdx = Math.max(0, train.routeStationIndex);
  // 既に発車済み（currentStationId === null）の場合は routeStationIndex を決して含めない
  const start = train.currentStationId !== null && allowCurrentStation ? baseIdx : baseIdx + 1;
  for (let i = start; i < train.routeStations.length; i += 1) {
    if (train.routeStations[i] === stationId) return i;
  }
  return -1;
}

function hasActiveMedicalIncident(ctx: DispatchContext, train: TrainState): boolean {
  if (!ctx.activeIncidents) return false;
  return ctx.activeIncidents.some(
    (inc) =>
      inc.active &&
      !inc.resolved &&
      inc.type === 'MEDICAL_EMERGENCY' &&
      (inc.trainId === train.id ||
        (inc.stationId === train.currentStationId &&
          (!inc.lineId || inc.lineId === train.lineId))),
  );
}

function recomputePlatformHeld(
  stationId: string,
  network: TrackNetwork,
  stationHeld: Record<string, boolean>,
  scopedStationHolds?: Record<string, boolean>,
): void {
  const layout = network.stationLayouts[stationId];
  if (!layout) return;
  const wholeHeld = Boolean(stationHeld[stationId]);
  for (const p of layout.platforms) {
    if (wholeHeld) {
      p.held = true;
      continue;
    }
    if (!scopedStationHolds) {
      p.held = false;
      continue;
    }
    let heldByScope = false;
    for (const lid of p.lineIds) {
      for (const dir of p.directions) {
        if (scopedStationHolds[`${stationId}:${lid}:${dir}`]) {
          heldByScope = true;
          break;
        }
      }
      if (heldByScope) break;
    }
    p.held = heldByScope;
  }
}

function resolveLastSegmentBlockForDispatch(
  network: TrackNetwork,
  curBlk: BlockSection | undefined,
): BlockSection | undefined {
  if (!curBlk || curBlk.id.startsWith('PLAT:')) return curBlk;
  const segIds = network.corridorBlocks[curBlk.corridorId];
  if (segIds && segIds.length > 0) {
    return network.blocks[segIds[segIds.length - 1]] ?? curBlk;
  }
  return curBlk;
}

function canStationTurnbackLine(
  network: TrackNetwork,
  stationId: string,
  lineId: LineId,
): boolean {
  const st = STATIONS[stationId];
  if (!st || st.isJunction) return false;
  if (st.canTurnbackLines.includes(lineId)) return true;

  const layout = network.stationLayouts[stationId];
  if (!layout) return false;
  return layout.platforms.some((p) => p.isTurnback && p.lineIds.includes(lineId));
}

function pickPreferredTurnbackPlatform(
  network: TrackNetwork,
  stationId: string,
  train: TrainState,
  preferGroundTerminal: boolean = false,
): PlatformTrack | null {
  const layout = network.stationLayouts[stationId];
  if (!layout) return null;

  const candidates = layout.platforms.filter(
    (p) =>
      platformSupportsLineDir(p, train.lineId, train.direction, 'ENTRY') &&
      !p.faulted &&
      !p.held &&
      (p.occupiedByTrainId === null || p.occupiedByTrainId === train.id),
  );
  const pool =
    candidates.length > 0
      ? candidates
      : layout.platforms.filter(
          (p) =>
            p.lineIds.includes(train.lineId) &&
            p.isTurnback &&
            !p.faulted &&
            !p.held &&
            (p.occupiedByTrainId === null || p.occupiedByTrainId === train.id),
        );
  if (pool.length === 0) return null;

  pool.sort((a, b) => {
    const score = (p: PlatformTrack): number => {
      let s = 0;
      if (preferGroundTerminal && p.isGroundTerminal) s += 200;
      if (p.isTurnback) s += 100;
      if (p.lineIds[0] === train.lineId) s += 60;
      if (p.directions[0] === train.direction) s += 40;
      if (!p.isThroughTrack) s += 20;
      if (p.lockedRouteId === null) s += 15;
      return s;
    };
    return score(b) - score(a);
  });

  return pool[0] ?? null;
}

function removeTrainOccupancyEverywhere(network: TrackNetwork, train: TrainState): void {
  const blockIds = new Set<string>([...train.occupiedBlockIds, train.currentBlockId]);
  for (const bid of blockIds) {
    const blk = network.blocks[bid];
    if (!blk) continue;
    if (blk.occupiedByTrainIds.includes(train.id)) {
      blk.occupiedByTrainIds = blk.occupiedByTrainIds.filter((id) => id !== train.id);
    }
    if (bid.startsWith('PLAT:')) {
      const layout = network.stationLayouts[blk.fromStationId];
      const plat = layout?.platforms.find((p) => p.blockId === bid);
      if (plat && plat.occupiedByTrainId === train.id) {
        plat.occupiedByTrainId = null;
      }
    }
  }
  train.occupiedBlockIds = [];
  releaseAllRoutesForTrain(network, train.id);
}

function applyCaution25ToResumedSection(
  ctx: DispatchContext,
  blocks: BlockSection[],
  lineId: LineId,
  direction?: DirectionId,
): TrainState[] {
  const blockSet = new Set(blocks.map((b) => b.id));
  const fromStations = new Set<string>();
  const toStations = new Set<string>();
  const sectionLineIds = new Set<LineId>([lineId]);
  for (const b of blocks) {
    fromStations.add(b.fromStationId);
    toStations.add(b.toStationId);
    for (const lid of b.lineIds) sectionLineIds.add(lid);
  }

  const flaggedByDir = new Map<DirectionId, TrainState>();

  for (const train of Object.values(ctx.trainsById)) {
    if (!isActiveTrain(train)) continue;
    if (train.state === 'FAULTED' || train.state === 'HELD') continue;
    if (direction && train.direction !== direction) continue;

    // 既に対向・出口側ホームへ進入済みの列車は除外
    if (
      train.currentBlockId.startsWith('PLAT:') &&
      toStations.has(train.currentBlockId.split(':')[1] ?? '') &&
      !fromStations.has(train.currentBlockId.split(':')[1] ?? '')
    ) {
      continue;
    }

    const curBlk = ctx.network.blocks[train.currentBlockId];
    const sharesLine =
      sectionLineIds.has(train.lineId) ||
      Boolean(curBlk && curBlk.lineIds.some((lid) => sectionLineIds.has(lid)));
    if (!sharesLine) continue;

    const insideSection = blockSet.has(train.currentBlockId);
    const nextPairFrom = train.routeStations[train.routeStationIndex];
    const nextPairTo = train.routeStations[train.routeStationIndex + 1];
    const headingIntoSection =
      (nextPairFrom !== undefined &&
        nextPairTo !== undefined &&
        fromStations.has(nextPairFrom) &&
        toStations.has(nextPairTo)) ||
      Boolean(curBlk && curBlk.nextBlockIds.some((nid) => blockSet.has(nid)));

    if (!insideSection && !headingIntoSection) continue;

    const existing = flaggedByDir.get(train.direction);
    if (!existing) {
      flaggedByDir.set(train.direction, train);
    } else {
      const existingInside = blockSet.has(existing.currentBlockId);
      if (insideSection && !existingInside) {
        flaggedByDir.set(train.direction, train);
      } else if (
        insideSection === existingInside &&
        train.state === 'WAITING_SIGNAL' &&
        existing.state !== 'WAITING_SIGNAL'
      ) {
        flaggedByDir.set(train.direction, train);
      }
    }
  }

  const selected = Array.from(flaggedByDir.values());
  for (const train of selected) {
    train.cautionMode25 = true;
  }
  return selected;
}

function convertKeihinTrainType(train: TrainState, toLocal: boolean): void {
  if (train.lineId !== 'JK' || !isActiveTrain(train)) return;
  const rapidPassSet = new Set(LINES.JK.rapidPassStations?.['RAPID'] ?? []);
  const minDwell = ROLLING_STOCK[train.rollingStockId]?.minDwellSec ?? 18;
  const stdDwell = ROLLING_STOCK[train.rollingStockId]?.standardDwellSec ?? 26;

  if (toLocal && train.trainType === 'RAPID') {
    train.trainType = 'LOCAL';
    train.stops = train.stops.map((stop: TimetableStop, idx: number) => {
      if (idx <= train.routeStationIndex || !stop.pass) return stop;
      return {
        ...stop,
        pass: false,
        dwellSec: Math.max(minDwell, stdDwell - 4),
      };
    });
  } else if (!toLocal && train.trainType === 'LOCAL') {
    train.trainType = 'RAPID';
    train.stops = train.stops.map((stop: TimetableStop, idx: number) => {
      // 既に停車中・直近の駅は急停止や飛ばし防止のため通過変更しない
      if (idx <= train.routeStationIndex + 1) return stop;
      if (idx === train.stops.length - 1) return stop;
      if (!rapidPassSet.has(stop.stationId)) return stop;
      return {
        ...stop,
        pass: true,
        dwellSec: 0,
      };
    });
  }
}

function isSectionSuspendedBetween(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
): boolean {
  const blocks = getSectionBlocksBothDirections(network, lineId, fromStationId, toStationId);
  return blocks.some((b) => b.suspended);
}

// ============================================================================
// 3. Through-Service / Special Mode Handler
// ============================================================================

function handleSetThroughService(
  key: ThroughServiceKey,
  active: boolean,
  ctx: DispatchContext,
): DispatchResult {
  ctx.throughServices[key] = active;
  let affected = 0;

  switch (key) {
    case 'UENO_TOKYO': {
      if (!active) {
        // 直通中止: 北側発(南行)→上野地平折返し / 南側発(北行)→東京・品川折返し
        for (const train of Object.values(ctx.trainsById)) {
          if (!isActiveTrain(train)) continue;
          if (train.lineId !== 'JT' && train.lineId !== 'JJ') continue;

          if (train.direction === 'DOWN') {
            const uenoIdx = getStationIndexAhead(train, 'ueno', true);
            if (uenoIdx >= train.routeStationIndex && uenoIdx > 0) {
              train.shortTurnStationId = 'ueno';
              train.autoTurnback = true;
              if (train.currentStationId === 'ueno' && train.state === 'STOPPED_STATION') {
                train.turnbackPending = true;
              }
              train.destinationName = '上野（直通中止）';
              const gndPlat = pickPreferredTurnbackPlatform(ctx.network, 'ueno', train, true);
              if (gndPlat && uenoIdx === train.routeStationIndex + 1) {
                train.assignedPlatformId = gndPlat.id;
              }
              affected += 1;
            }
          } else if (train.direction === 'UP') {
            const tokyoIdx = getStationIndexAhead(train, 'tokyo', true);
            const shinagawaIdx = getStationIndexAhead(train, 'shinagawa', true);
            const target =
              tokyoIdx >= train.routeStationIndex && tokyoIdx > 0
                ? 'tokyo'
                : shinagawaIdx >= train.routeStationIndex && shinagawaIdx > 0
                  ? 'shinagawa'
                  : null;
            if (target) {
              train.shortTurnStationId = target;
              train.autoTurnback = true;
              if (train.currentStationId === target && train.state === 'STOPPED_STATION') {
                train.turnbackPending = true;
              }
              train.destinationName = `${getStationName(target)}（直通中止）`;
              affected += 1;
            }
          }
        }
        const msg = `上野東京ライン直通運転を中止しました（対象 ${affected} 編成を上野・東京/品川折返しへ設定）。`;
        ctx.addLog('DISPATCH', 'JT', 'ueno', null, msg);
        return succeed(ctx, 'THROUGH_SPLIT_UTL', msg, 'ATOS_CHIME');
      }

      for (const train of Object.values(ctx.trainsById)) {
        if (!isActiveTrain(train) || train.state === 'TURNBACK') continue;
        if (train.lineId !== 'JT' && train.lineId !== 'JJ') continue;
        if (
          train.shortTurnStationId === 'ueno' ||
          train.shortTurnStationId === 'tokyo' ||
          train.shortTurnStationId === 'shinagawa'
        ) {
          train.shortTurnStationId = null;
          train.autoTurnback = false;
          train.turnbackPending = false;
          if (train.trainType !== 'LIMITED_EXPRESS') {
            train.destinationName =
              train.lineId === 'JJ'
                ? train.direction === 'DOWN'
                  ? '品川'
                  : '取手'
                : train.direction === 'DOWN'
                  ? '熱海'
                  : '宇都宮';
          }
          affected += 1;
        }
      }
      const msg = `上野東京ライン直通運転を再開しました（${affected} 編成の打切り設定を解除）。`;
      ctx.addLog('ATOS', 'JT', 'tokyo', null, msg);
      return succeed(ctx, 'THROUGH_RESUME_UTL', msg, 'ATOS_CHIME');
    }

    case 'SOBU_YOKOSUKA': {
      if (!active) {
        // 東京地下ホーム折返しへ系統分離
        for (const train of Object.values(ctx.trainsById)) {
          if (!isActiveTrain(train) || train.lineId !== 'JO') continue;
          const tokyoIdx = getStationIndexAhead(train, 'tokyo', true);
          if (tokyoIdx >= train.routeStationIndex && tokyoIdx > 0) {
            train.shortTurnStationId = 'tokyo';
            train.autoTurnback = true;
            if (train.currentStationId === 'tokyo' && train.state === 'STOPPED_STATION') {
              train.turnbackPending = true;
            }
            train.destinationName = '東京地下（直通中止）';
            const plat = pickPreferredTurnbackPlatform(ctx.network, 'tokyo', train, false);
            if (plat && tokyoIdx === train.routeStationIndex + 1) {
              train.assignedPlatformId = plat.id;
            }
            affected += 1;
          }
        }
        const msg = `横須賀・総武快速線の直通運転を中止し、東京駅地下ホーム折返し（対象 ${affected} 編成）へ分離しました。`;
        ctx.addLog('DISPATCH', 'JO', 'tokyo', null, msg);
        return succeed(ctx, 'THROUGH_SPLIT_JO', msg, 'ATOS_CHIME');
      }

      for (const train of Object.values(ctx.trainsById)) {
        if (!isActiveTrain(train) || train.lineId !== 'JO' || train.state === 'TURNBACK') continue;
        if (train.shortTurnStationId === 'tokyo') {
          train.shortTurnStationId = null;
          train.autoTurnback = false;
          train.turnbackPending = false;
          if (train.trainType !== 'LIMITED_EXPRESS') {
            train.destinationName = train.direction === 'DOWN' ? '逗子' : '千葉';
          }
          affected += 1;
        }
      }
      const msg = `横須賀・総武快速線の直通運転を再開しました（${affected} 編成の東京折返しを解除）。`;
      ctx.addLog('ATOS', 'JO', 'tokyo', null, msg);
      return succeed(ctx, 'THROUGH_RESUME_JO', msg, 'ATOS_CHIME');
    }

    case 'SHONAN_SHINJUKU': {
      if (!active) {
        // 蛇窪・埼京共用区間負荷軽減のため池袋/大崎で打切り折返し
        for (const train of Object.values(ctx.trainsById)) {
          if (!isActiveTrain(train) || train.lineId !== 'JS') continue;
          const ikeIdx = getStationIndexAhead(train, 'ikebukuro', true);
          const osakiIdx = getStationIndexAhead(train, 'osaki', true);

          let turnTarget: string | null = null;
          if (train.direction === 'DOWN') {
            if (ikeIdx >= train.routeStationIndex && ikeIdx > 0) turnTarget = 'ikebukuro';
            else if (osakiIdx >= train.routeStationIndex && osakiIdx > 0) turnTarget = 'osaki';
          } else {
            if (osakiIdx >= train.routeStationIndex && osakiIdx > 0) turnTarget = 'osaki';
            else if (ikeIdx >= train.routeStationIndex && ikeIdx > 0) turnTarget = 'ikebukuro';
          }

          if (turnTarget) {
            train.shortTurnStationId = turnTarget;
            train.autoTurnback = true;
            if (train.currentStationId === turnTarget && train.state === 'STOPPED_STATION') {
              train.turnbackPending = true;
            }
            train.destinationName = `${getStationName(turnTarget)}（直通中止）`;
            affected += 1;
          }
        }
        const msg = `湘南新宿ラインの直通運転を中止しました（対象 ${affected} 編成を池袋・大崎折返しに設定し蛇窪交差負荷を軽減）。`;
        ctx.addLog('DISPATCH', 'JS', 'hebikubo-jn', null, msg);
        return succeed(ctx, 'THROUGH_SPLIT_JS', msg, 'ATOS_CHIME');
      }

      for (const train of Object.values(ctx.trainsById)) {
        if (!isActiveTrain(train) || train.lineId !== 'JS' || train.state === 'TURNBACK') continue;
        if (train.shortTurnStationId === 'ikebukuro' || train.shortTurnStationId === 'osaki') {
          train.shortTurnStationId = null;
          train.autoTurnback = false;
          train.turnbackPending = false;
          if (train.trainType !== 'LIMITED_EXPRESS') {
            train.destinationName = train.direction === 'DOWN' ? '小田原' : '宇都宮';
          }
          affected += 1;
        }
      }
      const msg = `湘南新宿ラインの直通運転を再開しました（${affected} 編成の打切り設定を解除）。`;
      ctx.addLog('ATOS', 'JS', 'hebikubo-jn', null, msg);
      return succeed(ctx, 'THROUGH_RESUME_JS', msg, 'ATOS_CHIME');
    }

    case 'OCHANOMIZU_CROSSOVER': {
      if (active) {
        const westBlocked = isSectionSuspendedBetween(ctx.network, 'JC', 'ochanomizu', 'yotsuya');
        const eastBlocked = isSectionSuspendedBetween(ctx.network, 'JC', 'kanda', 'ochanomizu');

        if (westBlocked || eastBlocked) {
          for (const train of Object.values(ctx.trainsById)) {
            if (!isActiveTrain(train) || train.lineId !== 'JC') continue;
            const ocIdx = getStationIndexAhead(train, 'ochanomizu', true);
            if (ocIdx < train.routeStationIndex || ocIdx <= 0) continue;
            if ((westBlocked && train.direction === 'DOWN') || (eastBlocked && train.direction === 'UP')) {
              train.shortTurnStationId = 'ochanomizu';
              train.autoTurnback = true;
              if (train.currentStationId === 'ochanomizu' && train.state === 'STOPPED_STATION') {
                train.turnbackPending = true;
              }
              train.destinationName = '御茶ノ水（緊急振替）';
              affected += 1;
            }
          }
        }

        const msg =
          affected > 0
            ? `御茶ノ水緊急渡り線（緩急振替モード）を有効化しました。支障区間手前の ${affected} 編成を御茶ノ水折返しへ手配します。`
            : '御茶ノ水緊急渡り線（緩急振替モード）を有効化しました。R_OC_EMERG_JC1_JB2 / JB3_JC4 進路の緊急取扱いが可能です。';
        ctx.addLog('DISPATCH', 'JC', 'ochanomizu', null, msg);
        return succeed(ctx, 'OCHANOMIZU_XOVER_ON', msg, 'ROUTE_LOCK');
      }

      for (const train of Object.values(ctx.trainsById)) {
        if (!isActiveTrain(train) || train.lineId !== 'JC' || train.state === 'TURNBACK') continue;
        if (train.shortTurnStationId === 'ochanomizu') {
          train.shortTurnStationId = null;
          train.autoTurnback = false;
          train.turnbackPending = false;
          if (train.trainType !== 'LIMITED_EXPRESS') {
            train.destinationName = train.direction === 'DOWN' ? '立川' : '東京';
          }
          affected += 1;
        }
      }
      const msg = `御茶ノ水緊急渡り線運用を解除し、中央快速・総武各駅の通常分離運転へ復帰しました。`;
      ctx.addLog('ATOS', 'JC', 'ochanomizu', null, msg);
      return succeed(ctx, 'OCHANOMIZU_XOVER_OFF', msg, 'CLICK_OK');
    }

    case 'KEIHIN_RAPID_SUSPEND': {
      // Polarity: active === true means RAPID IS SUSPENDED (convert JK RAPID -> LOCAL).
      // 朝ラッシュ・夕ラッシュ・深夜は各駅停車ダイヤのため、再開時も DAYTIME のみ RAPID 復帰を許可する
      const allowRapidRestore = !ctx.period || ctx.period === 'DAYTIME';
      for (const train of Object.values(ctx.trainsById)) {
        if (train.lineId !== 'JK' || !isActiveTrain(train)) continue;
        if (active && train.trainType === 'RAPID') {
          convertKeihinTrainType(train, true);
          affected += 1;
        } else if (!active && allowRapidRestore && train.trainType === 'LOCAL') {
          convertKeihinTrainType(train, false);
          affected += 1;
        }
      }
      const msg = active
        ? `京浜東北線の快速運転を中止しました（${affected} 編成を各駅停車へ種別変更し、6駅に臨時停車）。`
        : allowRapidRestore
          ? `京浜東北線の快速運転中止を解除しました（${affected} 編成を快速パターンへ復帰）。`
          : '京浜東北線の快速運転中止設定を解除しました（現在は各駅停車時間帯のためダイヤ種別を維持）。';
      ctx.addLog('ATOS', 'JK', 'tokyo', null, msg);
      return succeed(ctx, active ? 'JK_RAPID_SUSPENDED' : 'JK_RAPID_RESUMED', msg, 'ATOS_CHIME');
    }
  }
}

// ============================================================================
// 4. Main Dispatch Command Entry Point (All 16 Variants)
// ============================================================================

/**
 * 指令コマンドを保安検証のうえで実行し、ログ・サウンドイベント・詳細結果を返す。
 */
export function executeDispatchCommand(
  cmd: DispatchCommand,
  ctx: DispatchContext,
): DispatchResult {
  switch (cmd.type) {
    // ------------------------------------------------------------------------
    // 1. HOLD_TRAIN (列車抑止)
    // ------------------------------------------------------------------------
    case 'HOLD_TRAIN': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は運行中ではありません。`);
      }
      if (train.heldByDispatcher && train.state === 'HELD') {
        return succeed(ctx, 'ALREADY_HELD', `${train.trainNumber} は既に抑止中です。`);
      }

      train.heldByDispatcher = true;
      train.targetSpeedKmh = 0;
      if (train.state !== 'FAULTED' && train.state !== 'TURNBACK') {
        train.state = 'HELD';
      }
      const stLabel = train.currentStationId ? getStationName(train.currentStationId) : '駅間';
      const msg = `${train.trainNumber}（${getLineShortName(train.lineId)}）を ${stLabel} で抑止手配しました。`;
      ctx.addLog('DISPATCH', train.lineId, train.currentStationId, train.trainNumber, msg);
      return succeed(ctx, 'TRAIN_HELD', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 2. RESUME_TRAIN (運転再開)
    // ------------------------------------------------------------------------
    case 'RESUME_TRAIN': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は運行中ではありません。`);
      }
      if (train.state === 'FAULTED') {
        return reject(
          ctx,
          'TRAIN_FAULTED',
          `${train.trainNumber} は車両故障点検中のため運転再開できません。`,
        );
      }
      const curBlk = ctx.network.blocks[train.currentBlockId];
      if (curBlk?.suspended) {
        return reject(
          ctx,
          'BLOCK_SUSPENDED',
          `${train.trainNumber} の在線区間は運転見合わせ中です。先に区間再開を実施してください。`,
        );
      }

      const caution25 = getOptionalCaution25(cmd);
      train.heldByDispatcher = false;
      train.holdStationId = null;
      if (caution25 === true) {
        train.cautionMode25 = true;
      }

      if (train.state === 'HELD') {
        train.state =
          train.currentBlockId.startsWith('PLAT:') && train.currentStationId !== null
            ? 'STOPPED_STATION'
            : 'RUNNING';
      }

      const cautionNote = train.cautionMode25 ? '（次駅まで25km/h警戒運転）' : '';
      const msg = `${train.trainNumber}（${getLineShortName(train.lineId)}）の抑止を解除し運転再開しました${cautionNote}。`;
      ctx.addLog('DISPATCH', train.lineId, train.currentStationId, train.trainNumber, msg);
      return succeed(ctx, 'TRAIN_RESUMED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 3. HOLD_STATION (駅抑止 / 路線・方向スコープ番線抑止)
    // ------------------------------------------------------------------------
    case 'HOLD_STATION': {
      if (!STATIONS[cmd.stationId] && !ctx.network.stationLayouts[cmd.stationId]) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.stationId}) が存在しません。`);
      }
      if (cmd.lineId) {
        const line = LINES[cmd.lineId];
        if (!line) {
          return reject(ctx, 'LINE_NOT_FOUND', `指定路線 (${cmd.lineId}) が存在しません。`);
        }
        if (cmd.direction && !line.directions.includes(cmd.direction)) {
          return reject(
            ctx,
            'DIRECTION_INVALID',
            `${getLineShortName(cmd.lineId)} に進行方向 (${cmd.direction}) は存在しません。`,
          );
        }
        const layout = ctx.network.stationLayouts[cmd.stationId];
        const matchingPlatforms = layout
          ? layout.platforms.filter(
              (p) =>
                p.lineIds.includes(cmd.lineId!) &&
                (!cmd.direction || p.directions.includes(cmd.direction)),
            )
          : [];
        if (ctx.scopedStationHolds) {
          const targetDirs: DirectionId[] = cmd.direction
            ? [cmd.direction]
            : [...line.directions];
          for (const dir of targetDirs) {
            ctx.scopedStationHolds[`${cmd.stationId}:${cmd.lineId}:${dir}`] = true;
          }
          recomputePlatformHeld(cmd.stationId, ctx.network, ctx.stationHeld, ctx.scopedStationHolds);
        } else {
          for (const p of matchingPlatforms) {
            p.held = true;
          }
        }
        const stoppedCount = Object.values(ctx.trainsById).filter(
          (t) =>
            isActiveTrain(t) &&
            t.currentStationId === cmd.stationId &&
            t.lineId === cmd.lineId &&
            (!cmd.direction || t.direction === cmd.direction),
        ).length;
        const scopeLabel = formatScopedStationLabel(cmd.stationId, cmd.lineId, cmd.direction);
        const msg = `${scopeLabel}に発車抑止を設定しました（対象 ${matchingPlatforms.length} 番線・現在在線 ${stoppedCount} 編成）。`;
        ctx.addLog('DISPATCH', cmd.lineId, cmd.stationId, null, msg);
        return succeed(ctx, 'STATION_HELD', msg, 'CLICK_OK');
      }

      ctx.stationHeld[cmd.stationId] = true;
      recomputePlatformHeld(cmd.stationId, ctx.network, ctx.stationHeld, ctx.scopedStationHolds);
      const stoppedCount = Object.values(ctx.trainsById).filter(
        (t) => isActiveTrain(t) && t.currentStationId === cmd.stationId,
      ).length;
      const msg = `${getStationName(cmd.stationId)} 駅に発車抑止を設定しました（現在在線 ${stoppedCount} 編成）。`;
      ctx.addLog('DISPATCH', null, cmd.stationId, null, msg);
      return succeed(ctx, 'STATION_HELD', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 4. RESUME_STATION (駅抑止解除 / 路線・方向スコープ番線抑止解除)
    // ------------------------------------------------------------------------
    case 'RESUME_STATION': {
      if (!STATIONS[cmd.stationId] && !ctx.network.stationLayouts[cmd.stationId]) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.stationId}) が存在しません。`);
      }
      const caution25 = getOptionalCaution25(cmd) === true;

      if (cmd.lineId) {
        const line = LINES[cmd.lineId];
        if (!line) {
          return reject(ctx, 'LINE_NOT_FOUND', `指定路線 (${cmd.lineId}) が存在しません。`);
        }
        if (cmd.direction && !line.directions.includes(cmd.direction)) {
          return reject(
            ctx,
            'DIRECTION_INVALID',
            `${getLineShortName(cmd.lineId)} に進行方向 (${cmd.direction}) は存在しません。`,
          );
        }
        const layout = ctx.network.stationLayouts[cmd.stationId];

        if (ctx.scopedStationHolds) {
          // 駅全体抑止が有効だった場合、解除対象外の路線・方向を個別スコープ抑止へ展開してから全体抑止を外す
          if (ctx.stationHeld[cmd.stationId] && layout) {
            for (const p of layout.platforms) {
              for (const lid of p.lineIds) {
                for (const dir of p.directions) {
                  ctx.scopedStationHolds[`${cmd.stationId}:${lid}:${dir}`] = true;
                }
              }
            }
            ctx.stationHeld[cmd.stationId] = false;
          }

          const targetDirs: DirectionId[] = cmd.direction
            ? [cmd.direction]
            : [...line.directions];
          for (const dir of targetDirs) {
            delete ctx.scopedStationHolds[`${cmd.stationId}:${cmd.lineId}:${dir}`];
          }
          recomputePlatformHeld(cmd.stationId, ctx.network, ctx.stationHeld, ctx.scopedStationHolds);
        } else {
          const matchingPlatforms = layout
            ? layout.platforms.filter(
                (p) =>
                  p.lineIds.includes(cmd.lineId!) &&
                  (!cmd.direction || p.directions.includes(cmd.direction)),
              )
            : [];
          for (const p of matchingPlatforms) {
            p.held = false;
          }
        }

        const seenDirLine = new Set<string>();
        for (const train of Object.values(ctx.trainsById)) {
          if (!isActiveTrain(train)) continue;
          if (train.lineId !== cmd.lineId) continue;
          if (cmd.direction && train.direction !== cmd.direction) continue;
          if (train.holdStationId === cmd.stationId) {
            train.holdStationId = null;
          }
          if (
            train.currentStationId === cmd.stationId &&
            train.state !== 'FAULTED' &&
            train.state !== 'HELD'
          ) {
            const key = `${train.lineId}:${train.direction}`;
            if (caution25 && !seenDirLine.has(key)) {
              train.cautionMode25 = true;
              seenDirLine.add(key);
            }
          }
        }
        const cautionNote = caution25 ? '（一番列車25km/h安全確認運転）' : '';
        const scopeLabel = formatScopedStationLabel(cmd.stationId, cmd.lineId, cmd.direction);
        const msg = `${scopeLabel}の抑止を解除しました${cautionNote}。`;
        ctx.addLog('DISPATCH', cmd.lineId, cmd.stationId, null, msg);
        return succeed(ctx, 'STATION_RESUMED', msg, 'CLICK_OK');
      }

      ctx.stationHeld[cmd.stationId] = false;
      if (ctx.scopedStationHolds) {
        const prefix = `${cmd.stationId}:`;
        for (const key of Object.keys(ctx.scopedStationHolds)) {
          if (key.startsWith(prefix)) {
            delete ctx.scopedStationHolds[key];
          }
        }
      }
      recomputePlatformHeld(cmd.stationId, ctx.network, ctx.stationHeld, ctx.scopedStationHolds);

      const seenDirLine = new Set<string>();
      for (const train of Object.values(ctx.trainsById)) {
        if (!isActiveTrain(train)) continue;
        if (train.holdStationId === cmd.stationId) {
          train.holdStationId = null;
        }
        if (
          train.currentStationId === cmd.stationId &&
          train.state !== 'FAULTED' &&
          train.state !== 'HELD'
        ) {
          const key = `${train.lineId}:${train.direction}`;
          if (caution25 && !seenDirLine.has(key)) {
            train.cautionMode25 = true;
            seenDirLine.add(key);
          }
        }
      }
      const cautionNote = caution25 ? '（一番列車25km/h安全確認運転）' : '';
      const msg = `${getStationName(cmd.stationId)} 駅の抑止を解除しました${cautionNote}。`;
      ctx.addLog('DISPATCH', null, cmd.stationId, null, msg);
      return succeed(ctx, 'STATION_RESUMED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 5. SUSPEND_SECTION (区間運転見合わせ)
    // ------------------------------------------------------------------------
    case 'SUSPEND_SECTION': {
      const blocks = getSectionBlocksDirectional(
        ctx.network,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
      );
      if (blocks.length === 0) {
        return reject(
          ctx,
          'SECTION_NOT_FOUND',
          `指定区間（${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)}）の閉塞が見つかりません。`,
        );
      }

      for (const blk of blocks) {
        blk.suspended = true;
        blk.aspect = 'R';
        blk.atcLimitKmh = 0;
      }

      const scopeText = cmd.direction
        ? `${getDirectionLabel(cmd.lineId, cmd.direction)}・${blocks.length} 閉塞`
        : `上下 ${blocks.length} 閉塞`;
      const reasonStr = cmd.reason ? `【理由: ${cmd.reason}】` : '';
      const msg = `${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)} 間（${scopeText}）の運転を見合わせました。${reasonStr}`;
      ctx.addLog('DISPATCH', cmd.lineId, cmd.fromStationId, null, msg);
      return succeed(ctx, 'SECTION_SUSPENDED', msg, 'ALARM_EMERGENCY');
    }

    // ------------------------------------------------------------------------
    // 6. RESUME_SECTION (区間運転再開)
    // ------------------------------------------------------------------------
    case 'RESUME_SECTION': {
      const blocks = getSectionBlocksDirectional(
        ctx.network,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
      );
      if (blocks.length === 0) {
        return reject(
          ctx,
          'SECTION_NOT_FOUND',
          `指定区間（${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)}）の閉塞が見つかりません。`,
        );
      }

      const wasSuspended = blocks.some((b) => b.suspended);
      for (const blk of blocks) {
        blk.suspended = false;
      }
      ctx.resolveSectionIncidents?.(cmd.lineId, cmd.fromStationId, cmd.toStationId, cmd.direction);

      const explicitCaution = getOptionalCaution25(cmd);
      const shouldCaution = explicitCaution ?? wasSuspended;
      const flagged = shouldCaution
        ? applyCaution25ToResumedSection(ctx, blocks, cmd.lineId, cmd.direction)
        : [];

      const dirSuffix = cmd.direction ? `（${getDirectionLabel(cmd.lineId, cmd.direction)}）` : '';
      const cautionText =
        flagged.length > 0
          ? ` 一番列車（${flagged.map((t) => t.trainNumber).join('・')}）は25km/h安全確認運転を実施します。`
          : shouldCaution
            ? ' 進入一番列車は25km/h注意運転で安全確認を行ってください。'
            : '';
      const msg = `${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)} 間${dirSuffix}の運転見合わせを解除しました。${cautionText}`;
      ctx.addLog('DISPATCH', cmd.lineId, cmd.fromStationId, null, msg);
      return succeed(ctx, 'SECTION_RESUMED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 7. SET_TSR (徐行規制設定・解除)
    // ------------------------------------------------------------------------
    case 'SET_TSR': {
      const blocks = getSectionBlocksDirectional(
        ctx.network,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
      );
      if (blocks.length === 0) {
        return reject(
          ctx,
          'SECTION_NOT_FOUND',
          `指定区間（${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)}）が見つかりません。`,
        );
      }

      const dirSuffix = cmd.direction ? `（${getDirectionLabel(cmd.lineId, cmd.direction)}）` : '';
      if (cmd.speedKmh !== null) {
        if (!Number.isFinite(cmd.speedKmh) || cmd.speedKmh < 5 || cmd.speedKmh > 130) {
          return reject(
            ctx,
            'INVALID_SPEED',
            '徐行速度は 5〜130 km/h の範囲（または解除時は null）で指定してください。',
          );
        }
        const limit = Math.round(cmd.speedKmh);
        for (const blk of blocks) {
          blk.tsrSpeedKmh = limit;
        }
        const reasonStr = cmd.reason ? `（${cmd.reason}）` : '';
        const msg = `${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)} 間${dirSuffix}に ${limit}km/h 徐行規制を設定しました${reasonStr}。`;
        ctx.addLog('DISPATCH', cmd.lineId, cmd.fromStationId, null, msg);
        return succeed(ctx, 'TSR_SET', msg, 'CLICK_OK');
      }

      for (const blk of blocks) {
        blk.tsrSpeedKmh = null;
      }
      const msg = `${getLineShortName(cmd.lineId)} ${getStationName(cmd.fromStationId)}〜${getStationName(cmd.toStationId)} 間${dirSuffix}の徐行規制を解除しました。`;
      ctx.addLog('DISPATCH', cmd.lineId, cmd.fromStationId, null, msg);
      return succeed(ctx, 'TSR_CLEARED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 8. SHORT_TURN (途中打切り・折返し運転)
    // ------------------------------------------------------------------------
    case 'SHORT_TURN': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は運行中ではありません。`);
      }

      const st = STATIONS[cmd.turnStationId];
      if (!st) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.turnStationId}) が存在しません。`);
      }

      if (!canStationTurnbackLine(ctx.network, cmd.turnStationId, train.lineId)) {
        return reject(
          ctx,
          'NO_TURNBACK_EQUIPMENT',
          `${st.nameJa} 駅には ${getLineShortName(train.lineId)} の折り返し設備（渡り線・中線）がありません。`,
          'BLOCK_REJECT',
        );
      }

      const idxAhead = getStationIndexAhead(train, cmd.turnStationId, true);
      if (idxAhead === -1) {
        return reject(
          ctx,
          'STATION_NOT_ON_ROUTE',
          `${st.nameJa} 駅は ${train.trainNumber} の前方経路上（未発車区間）にありません。`,
          'BLOCK_REJECT',
        );
      }

      // 非環状路線の始発駅（index 0）での打切りは折り返し不能で列車消滅となるため拒否
      if (!LINES[train.lineId]?.isLoop && idxAhead === 0) {
        return reject(
          ctx,
          'ORIGIN_TURNBACK',
          `${st.nameJa} 駅は ${train.trainNumber} の始発駅のため折り返し打切りを設定できません。`,
          'BLOCK_REJECT',
        );
      }

      const shouldAuto = cmd.autoTurnback ?? true;
      train.shortTurnStationId = cmd.turnStationId;
      train.autoTurnback = shouldAuto;
      train.destinationName = `${st.nameJa}（打切）`;

      const prefPlat = pickPreferredTurnbackPlatform(
        ctx.network,
        cmd.turnStationId,
        train,
        cmd.turnStationId === 'ueno' && !ctx.throughServices.UENO_TOKYO,
      );
      if (prefPlat) {
        if (idxAhead >= 0 && idxAhead < train.stops.length) {
          train.stops[idxAhead] = {
            ...train.stops[idxAhead],
            preferredPlatformId: prefPlat.id,
          };
        }
        if (idxAhead === train.routeStationIndex + 1) {
          train.assignedPlatformId = prefPlat.id;
        }
      }

      if (train.currentStationId === cmd.turnStationId) {
        if (train.state === 'TURNBACK' && shouldAuto && ctx.executeTurnbackNow) {
          ctx.executeTurnbackNow(train);
        } else if (train.state === 'STOPPED_STATION') {
          train.turnbackPending = true;
          if (!hasActiveMedicalIncident(ctx, train)) {
            train.dwellRemainingSec = Math.min(train.dwellRemainingSec, 10);
          }
        }
      }

      const modeNote = shouldAuto ? '（自動折返）' : '（到着後・手動折返待ち）';
      const msg = `${train.trainNumber} を ${st.nameJa} 駅で途中打切り・折返し運転に設定しました${modeNote}。`;
      ctx.addLog('DISPATCH', train.lineId, cmd.turnStationId, train.trainNumber, msg);
      return succeed(ctx, 'SHORT_TURN_SET', msg, 'ROUTE_LOCK');
    }

    // ------------------------------------------------------------------------
    // 9. CHANGE_PLATFORM (着発番線変更)
    // ------------------------------------------------------------------------
    case 'CHANGE_PLATFORM': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は運行中ではありません。`);
      }

      if (STATIONS[cmd.stationId]?.isJunction) {
        return reject(
          ctx,
          'JUNCTION_NOT_SUPPORTED',
          `${getStationName(cmd.stationId)} は信号場のため旅客着発番線の変更はできません。`,
        );
      }

      const layout = ctx.network.stationLayouts[cmd.stationId];
      if (!layout) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.stationId}) の配線データがありません。`);
      }

      const plat = layout.platforms.find((p) => p.id === cmd.platformId);
      if (!plat) {
        return reject(
          ctx,
          'PLATFORM_NOT_FOUND',
          `${layout.nameJa} 駅に番線 (${cmd.platformId}) が存在しません。`,
        );
      }

      if (
        train.currentStationId === cmd.stationId ||
        train.currentBlockId.startsWith(`PLAT:${cmd.stationId}:`)
      ) {
        return reject(
          ctx,
          'ALREADY_AT_STATION',
          `${train.trainNumber} は既に ${layout.nameJa} 駅へ進入・停車中のため番線変更できません。`,
        );
      }

      const idxAhead = getStationIndexAhead(train, cmd.stationId, false);
      if (idxAhead === -1) {
        return reject(
          ctx,
          'STATION_NOT_ON_ROUTE',
          `${layout.nameJa} 駅は ${train.trainNumber} の前方経路上にありません。`,
        );
      }

      if (!plat.lineIds.includes(train.lineId)) {
        return reject(
          ctx,
          'LINE_INCOMPATIBLE',
          `${layout.nameJa} ${plat.label} は ${getLineShortName(train.lineId)} 非対応番線です。`,
        );
      }

      if (
        !platformSupportsLineDir(plat, train.lineId, train.direction, 'ENTRY') &&
        !(plat.isTurnback && plat.lineIds.includes(train.lineId))
      ) {
        return reject(
          ctx,
          'DIRECTION_INCOMPATIBLE',
          `${layout.nameJa} ${plat.label} は進行方向非対応かつ折り返し設備がありません。`,
        );
      }

      if (plat.faulted) {
        return reject(
          ctx,
          'PLATFORM_FAULTED',
          `${layout.nameJa} ${plat.label} は設備障害のため進入できません。`,
        );
      }

      if (plat.held) {
        return reject(
          ctx,
          'PLATFORM_HELD',
          `${layout.nameJa} ${plat.label} は抑止設定中です。`,
        );
      }

      if (plat.occupiedByTrainId !== null && plat.occupiedByTrainId !== train.id) {
        return reject(
          ctx,
          'PLATFORM_OCCUPIED',
          `${layout.nameJa} ${plat.label} は他列車 (${plat.occupiedByTrainId}) が在線中です。`,
        );
      }

      const platBlk = ctx.network.blocks[plat.blockId];
      if (platBlk) {
        if (platBlk.suspended) {
          return reject(
            ctx,
            'PLATFORM_SUSPENDED',
            `${layout.nameJa} ${plat.label} の軌道回路は運転見合わせ中です。`,
          );
        }
        const otherOccupant = platBlk.occupiedByTrainIds.find((id) => id !== train.id);
        if (otherOccupant !== undefined) {
          return reject(
            ctx,
            'PLATFORM_BLOCK_OCCUPIED',
            `${layout.nameJa} ${plat.label} の軌道回路に他列車 (${otherOccupant}) が在線中です。`,
          );
        }
      }

      if (plat.lockedRouteId !== null) {
        const owner = layout.routes.find((r) => r.id === plat.lockedRouteId);
        if (
          owner &&
          owner.locked &&
          owner.lockedByTrainId !== null &&
          owner.lockedByTrainId !== train.id
        ) {
          return reject(
            ctx,
            'PLATFORM_LOCKED',
            `${layout.nameJa} ${plat.label} は他列車 (${owner.lockedByTrainId}) の進路 (${owner.label}) により鎖錠中です。`,
          );
        }
      }

      const curBlk = ctx.network.blocks[train.currentBlockId];
      const lastSegBlk = resolveLastSegmentBlockForDispatch(ctx.network, curBlk);
      if (
        lastSegBlk &&
        !lastSegBlk.id.startsWith('PLAT:') &&
        lastSegBlk.toStationId === cmd.stationId &&
        lastSegBlk.nextBlockIds.length > 0 &&
        !lastSegBlk.nextBlockIds.includes(plat.blockId)
      ) {
        return reject(
          ctx,
          'NO_ROUTE_GRAPH_LINK',
          `現在の接近線区から ${layout.nameJa} ${plat.label} への渡り線接続がありません。`,
        );
      }

      // 既に同駅に予約していた旧進路を安全解錠
      const oldRoutes = layout.routes.filter(
        (r) =>
          r.locked &&
          r.lockedByTrainId === train.id &&
          r.toId !== plat.id &&
          !r.blockIds.includes(plat.blockId),
      );
      for (const oldRoute of oldRoutes) {
        releaseRoute(ctx.network, cmd.stationId, oldRoute.id, train.id);
      }

      // ダイヤ停車情報と直近割当番線を更新
      if (idxAhead >= 0 && idxAhead < train.stops.length) {
        train.stops[idxAhead] = {
          ...train.stops[idxAhead],
          preferredPlatformId: plat.id,
        };
      }
      if (idxAhead === train.routeStationIndex + 1 || lastSegBlk?.toStationId === cmd.stationId) {
        train.assignedPlatformId = plat.id;
      }

      const msg = `${train.trainNumber} の ${layout.nameJa} 着発番線を ${plat.label} へ変更しました。`;
      ctx.addLog('DISPATCH', train.lineId, cmd.stationId, train.trainNumber, msg);
      return succeed(ctx, 'PLATFORM_CHANGED', msg, 'ROUTE_LOCK');
    }

    // ------------------------------------------------------------------------
    // 10. SET_OVERTAKE (待避変更)
    // ------------------------------------------------------------------------
    case 'SET_OVERTAKE': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は運行中ではありません。`);
      }

      train.yieldForOvertake = cmd.enabled;
      if (train.state === 'STOPPED_STATION') {
        if (cmd.enabled) {
          train.dwellRemainingSec = Math.max(train.dwellRemainingSec, 65);
        } else if (!hasActiveMedicalIncident(ctx, train)) {
          train.dwellRemainingSec = Math.min(train.dwellRemainingSec, 15);
        }
      }

      const msg = cmd.enabled
        ? `${train.trainNumber} に待避指示を設定しました（優等列車通過待ち）。`
        : `${train.trainNumber} の待避指示を解除しました。`;
      ctx.addLog('DISPATCH', train.lineId, train.currentStationId, train.trainNumber, msg);
      return succeed(ctx, 'OVERTAKE_UPDATED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 11. DISPATCH_EXTRA (臨時特発出区)
    // ------------------------------------------------------------------------
    case 'DISPATCH_EXTRA': {
      const depot = ctx.network.depots[cmd.depotId];
      if (depot && depot.spareCount > 0 && depot.cooldownRemainingSec > 0) {
        return reject(
          ctx,
          'DEPOT_COOLDOWN',
          `${depot.def.nameJa} は出区準備中です（残り ${Math.ceil(depot.cooldownRemainingSec)}秒）。`,
          'BLOCK_REJECT',
        );
      }
      const spawnRes = ctx.spawnExtraTrain(cmd.depotId, cmd.lineId, cmd.direction, cmd.trainType);
      if (!spawnRes.ok || !spawnRes.train) {
        return reject(ctx, 'DEPOT_REJECT', spawnRes.message, 'BLOCK_REJECT');
      }
      if (cmd.destinationName) {
        spawnRes.train.destinationName = cmd.destinationName;
      }
      const depotName = depot?.def.nameJa ?? cmd.depotId;
      const msg = `${depotName} より臨時特発 ${spawnRes.train.trainNumber}（${getLineShortName(cmd.lineId)}・${spawnRes.train.destinationName}行）を出区させました。`;
      ctx.addLog('DISPATCH', cmd.lineId, spawnRes.train.currentStationId, spawnRes.train.trainNumber, msg);
      return succeed(ctx, 'EXTRA_DISPATCHED', msg, 'ATOS_CHIME');
    }

    // ------------------------------------------------------------------------
    // 12. CANCEL_TRAIN (運休・在線解放)
    // ------------------------------------------------------------------------
    case 'CANCEL_TRAIN': {
      const train = ctx.trainsById[cmd.trainId];
      if (!train || !isActiveTrain(train)) {
        return reject(ctx, 'TRAIN_NOT_FOUND', `対象列車 (${cmd.trainId}) は既に終了または運休済みです。`);
      }

      const prevStation = train.currentStationId;
      removeTrainOccupancyEverywhere(ctx.network, train);
      train.speedKmh = 0;
      train.targetSpeedKmh = 0;
      train.atcLimitKmh = 0;
      train.betweenStationStoppedSec = 0;
      train.dwellRemainingSec = 0;
      train.turnbackPending = false;
      train.heldByDispatcher = false;
      train.aspect = 'R';
      train.state = 'CANCELLED';

      const reasonStr = cmd.reason ? `（理由: ${cmd.reason}）` : '';
      const msg = `${train.trainNumber}（${getLineShortName(train.lineId)}）を運休扱いとし、在線閉塞・進路鎖錠を安全解放しました${reasonStr}。`;
      ctx.addLog('DISPATCH', train.lineId, prevStation, train.trainNumber, msg);
      return succeed(ctx, 'TRAIN_CANCELLED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 13. SET_THROUGH_SERVICE (直通運転中止・系統分離)
    // ------------------------------------------------------------------------
    case 'SET_THROUGH_SERVICE': {
      return handleSetThroughService(cmd.key, cmd.active, ctx);
    }

    // ------------------------------------------------------------------------
    // 14. MANUAL_SET_ROUTE (手動進路鎖錠)
    // ------------------------------------------------------------------------
    case 'MANUAL_SET_ROUTE': {
      const layout = ctx.network.stationLayouts[cmd.stationId];
      if (!layout) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.stationId}) が見つかりません。`);
      }
      const route = layout.routes.find((r) => r.id === cmd.routeId);
      if (!route) {
        return reject(
          ctx,
          'ROUTE_NOT_FOUND',
          `${layout.nameJa} 駅に進路 (${cmd.routeId}) が存在しません。`,
        );
      }

      const realTrain = cmd.trainId ? ctx.trainsById[cmd.trainId] : undefined;
      if (realTrain) {
        if (!isActiveTrain(realTrain)) {
          return reject(
            ctx,
            'TRAIN_NOT_FOUND',
            `対象列車 (${realTrain.trainNumber}) は既に運行終了または運休済みです。`,
          );
        }
        if (!route.lineIds.includes(realTrain.lineId)) {
          return reject(
            ctx,
            'LINE_INCOMPATIBLE',
            `${realTrain.trainNumber}（${getLineShortName(realTrain.lineId)}）は進路「${route.label}」に非対応です。`,
          );
        }
      }

      let requesterId = cmd.trainId ?? null;
      if (!requesterId) {
        const candidate = Object.values(ctx.trainsById).find(
          (t) =>
            isActiveTrain(t) &&
            route.lineIds.includes(t.lineId) &&
            ((t.currentStationId === cmd.stationId && t.assignedPlatformId === route.fromId) ||
              route.blockIds.includes(t.currentBlockId)),
        );
        requesterId = candidate?.id ?? `MANUAL:${cmd.stationId}:${cmd.routeId}`;
      }

      const res = requestRoute(ctx.network, cmd.stationId, cmd.routeId, requesterId);
      if (!res.ok) {
        return reject(
          ctx,
          res.code ?? 'ROUTE_CONFLICT',
          res.reason ?? `${layout.nameJa} 進路「${route.label}」の鎖錠が連動条件により拒否されました。`,
          'BLOCK_REJECT',
        );
      }

      const logTrainNum = realTrain?.trainNumber ?? (cmd.trainId && !cmd.trainId.startsWith('MANUAL:') ? cmd.trainId : null);
      const msg = `${layout.nameJa} 進路「${route.label}」を手動鎖錠しました。`;
      ctx.addLog('DISPATCH', route.lineIds[0] ?? null, cmd.stationId, logTrainNum, msg);
      return succeed(ctx, 'ROUTE_LOCKED', msg, 'ROUTE_LOCK');
    }

    // ------------------------------------------------------------------------
    // 14b. MANUAL_RELEASE_ROUTE (手動進路解錠)
    // ------------------------------------------------------------------------
    case 'MANUAL_RELEASE_ROUTE': {
      const layout = ctx.network.stationLayouts[cmd.stationId];
      if (!layout) {
        return reject(ctx, 'STATION_NOT_FOUND', `指定駅 (${cmd.stationId}) が見つかりません。`);
      }
      const route = layout.routes.find((r) => r.id === cmd.routeId);
      if (!route) {
        return reject(
          ctx,
          'ROUTE_NOT_FOUND',
          `${layout.nameJa} 駅に進路 (${cmd.routeId}) が存在しません。`,
        );
      }
      if (!route.locked) {
        return succeed(ctx, 'ROUTE_ALREADY_RELEASED', `${layout.nameJa} 進路「${route.label}」は既に解錠済みです。`);
      }
      releaseRoute(ctx.network, cmd.stationId, cmd.routeId);
      const msg = `${layout.nameJa} 進路「${route.label}」を手動解錠しました。`;
      ctx.addLog('DISPATCH', route.lineIds[0] ?? null, cmd.stationId, null, msg);
      return succeed(ctx, 'ROUTE_RELEASED', msg, 'CLICK_OK');
    }

    // ------------------------------------------------------------------------
    // 15. MANUAL_TOGGLE_SIGNAL_HOLD (信号機手動抑止)
    // ------------------------------------------------------------------------
    case 'MANUAL_TOGGLE_SIGNAL_HOLD': {
      const res = toggleSignalHold(ctx.network, cmd.stationId, cmd.signalId, cmd.held);
      if (!res.ok) {
        return reject(ctx, 'SIGNAL_NOT_FOUND', res.message, 'BLOCK_REJECT');
      }
      ctx.addLog('DISPATCH', null, cmd.stationId, null, res.message);
      return succeed(
        ctx,
        res.held ? 'SIGNAL_HELD' : 'SIGNAL_RELEASED',
        res.message,
        'CLICK_OK',
      );
    }

    // ------------------------------------------------------------------------
    // 16. SET_JUNCTION_PRIORITY (平面交差優先制御)
    // ------------------------------------------------------------------------
    case 'SET_JUNCTION_PRIORITY': {
      const res = setJunctionPriority(ctx.network, cmd.stationId, cmd.mode);
      if (!res.ok) {
        return reject(ctx, 'JUNCTION_NOT_FOUND', res.message, 'BLOCK_REJECT');
      }
      ctx.addLog('DISPATCH', null, cmd.stationId, null, res.message);
      return succeed(ctx, 'JUNCTION_PRIORITY_SET', res.message, 'CLICK_OK');
    }
  }
}

// ============================================================================
// 4. Shared Depot Spawn / Direction Helpers (used by missions.ts & UI)
// ============================================================================

/**
 * 車両基地の臨時出区駅IDを解決する（基地併設駅が路線外の場合は接続主要駅へ寄せる）。
 */
export function resolveDepotSpawnStationId(
  depotId: DepotId,
  stationId: string,
  lineId: LineId,
): string | null {
  const line = LINES[lineId];
  if (!line) return null;
  if (line.stations.includes(stationId)) return stationId;
  if (depotId === 'depot-tamachi' && lineId === 'JT') return 'shinagawa';
  if (depotId === 'depot-oku' && lineId === 'JS') return 'akabane';
  return line.stations[0] ?? null;
}

/**
 * 車両基地・路線に対して有効な出区方向リストを返す（非環状線の終端方向を除外）。
 */
export function getValidDirectionsForDepot(
  depotId: DepotId,
  stationId: string,
  lineId: LineId,
): DirectionId[] {
  const line = LINES[lineId];
  if (!line) return ['UP'];
  if (line.isLoop) return [...line.directions];
  const stId = resolveDepotSpawnStationId(depotId, stationId, lineId);
  if (!stId) return [...line.directions];
  const idx = line.stations.indexOf(stId);
  if (idx === -1) return [...line.directions];
  const dirs: DirectionId[] = [];
  if (idx > 0) dirs.push('UP');
  if (idx < line.stations.length - 1) dirs.push('DOWN');
  return dirs.length > 0 ? dirs : [...line.directions];
}

