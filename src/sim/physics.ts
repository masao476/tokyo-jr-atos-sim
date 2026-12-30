/**
 * TOKYO ATOS-23 — Deterministic Train Kinematics & Multi-Block Occupancy Physics
 * (src/sim/physics.ts)
 *
 * 固定ステップ運動学、加減速曲線、車両長に基づく複数閉塞の尾端在線維持・解錠、
 * 遅延回復付き停車時間管理、25km/h 警戒運転モード、遅延秒数算出、
 * および軌道ジオメトリ上の厳密な (mapX, mapY, headingRad) 補間を純粋 TypeScript で実装する。
 *
 * WeakMap<TrackNetwork, PhysicsCache> による逆引きインデックス（routesByBlockId,
 * segmentBlocks, platformByBlockId）で O(1) 進路解錠・ゼロ割当ホットパスを実現する。
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  BlockSection,
  DirectionId,
  InterlockingRouteDef,
  LineId,
  PlatformTrack,
  TimetableStop,
  TrackNetwork,
  TrainState,
} from './types';
import { LINES } from './data/lines';
import { ROLLING_STOCK } from './data/rollingStock';
import { STATIONS } from './data/stations';
import { getSegmentBlocks } from './data/tracks';
import { canEnterBlock, getTrainEffectiveSignal, isStationDirectionHeld } from './signaling';
import {
  autoSetStationRoutePRC,
  releaseAllRoutesForTrain,
  releaseRoute,
  selectBestPlatformForTrain,
} from './interlocking';

// ============================================================================
// 1. Physics Events & Constants
// ============================================================================

export type PhysicsEvent =
  | {
      type: 'ARRIVED_STATION';
      trainId: string;
      stationId: string;
      platformId: string | null;
      delaySec: number;
    }
  | {
      type: 'DEPARTED_STATION';
      trainId: string;
      stationId: string;
      platformId: string | null;
      delaySec: number;
    }
  | {
      type: 'FINISHED';
      trainId: string;
      stationId: string | null;
      delaySec: number;
    }
  | {
      type: 'TURNBACK_TRIGGERED';
      trainId: string;
      stationId: string;
      platformId: string | null;
    }
  | {
      type: 'SAFETY_VIOLATION';
      trainId: string;
      blockId: string;
      reason: string;
    }
  | {
      type: 'ROUTE_RELEASED';
      trainId: string;
      stationId: string;
      routeId: string;
    }
  | {
      type: 'CAUTION_CHECK_COMPLETE';
      trainId: string;
      stationId: string;
    };

/** 1ステップあたりの最大 dt クランプ（大スパイク時のトンネリング防止） */
const MAX_STEP_DT_SEC = 2.0;

/** 駅進入前に PRC 進路予約・自動設定を開始する距離しきい値 (m) */
const PRC_APPROACH_DISTANCE_M = 300;

/** 停止信号手前の停止許容マージン (m) */
const SIGNAL_STOP_MARGIN_M = 10;

// ============================================================================
// 2. WeakMap Static Topology Cache
// ============================================================================

interface RouteRef {
  stationId: string;
  route: InterlockingRouteDef;
  isApproachRoute: boolean;
  approachBlockIds: string[];
}

interface PhysicsCache {
  blockCount: number;
  platformByBlockId: Map<string, PlatformTrack>;
  /** 閉塞ID → その閉塞を含む全駅連動進路の逆引きマップ（O(1) 進路解錠用） */
  routesByBlockId: Map<string, RouteRef[]>;
  /** 駅ID → R_IN 進路リスト（駅到着時早期解錠用） */
  approachRoutesByStationId: Map<string, RouteRef[]>;
  /** コリドー閉塞配列キャッシュ（getSegmentBlocks の配列確保を回避） */
  segmentCache: Map<string, BlockSection[]>;
}

const physicsNetworkCache = new WeakMap<TrackNetwork, PhysicsCache>();

function buildPhysicsCache(network: TrackNetwork): PhysicsCache {
  const platformByBlockId = new Map<string, PlatformTrack>();
  const routesByBlockId = new Map<string, RouteRef[]>();
  const approachRoutesByStationId = new Map<string, RouteRef[]>();

  for (const [stationId, layout] of Object.entries(network.stationLayouts)) {
    for (let i = 0; i < layout.platforms.length; i += 1) {
      const plat = layout.platforms[i];
      platformByBlockId.set(plat.blockId, plat);
    }

    const stationApproach: RouteRef[] = [];
    for (let i = 0; i < layout.routes.length; i += 1) {
      const route = layout.routes[i];
      const isApproachRoute = !route.isDiamondCrossing && route.fromId.includes(':APPROACH_');
      const approachBlockIds = isApproachRoute
        ? route.blockIds.filter((bid) => !isPlatformBlockId(bid))
        : [];
      const ref: RouteRef = {
        stationId,
        route,
        isApproachRoute,
        approachBlockIds,
      };
      if (isApproachRoute && approachBlockIds.length > 0) {
        stationApproach.push(ref);
      }

      for (let j = 0; j < route.blockIds.length; j += 1) {
        const bid = route.blockIds[j];
        let list = routesByBlockId.get(bid);
        if (!list) {
          list = [];
          routesByBlockId.set(bid, list);
        }
        list.push(ref);
      }
    }
    if (stationApproach.length > 0) {
      approachRoutesByStationId.set(stationId, stationApproach);
    }
  }

  return {
    blockCount: network.blockOrder.length,
    platformByBlockId,
    routesByBlockId,
    approachRoutesByStationId,
    segmentCache: new Map<string, BlockSection[]>(),
  };
}

function getPhysicsCache(network: TrackNetwork): PhysicsCache {
  let cache = physicsNetworkCache.get(network);
  if (!cache || cache.blockCount !== network.blockOrder.length) {
    cache = buildPhysicsCache(network);
    physicsNetworkCache.set(network, cache);
  }
  return cache;
}

function getCachedSegmentBlocks(
  cache: PhysicsCache,
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction: DirectionId,
): BlockSection[] {
  const key = `${lineId}|${direction}|${fromStationId}|${toStationId}`;
  const cached = cache.segmentCache.get(key);
  if (cached) return cached;

  let blocks = getSegmentBlocks(network, lineId, fromStationId, toStationId, direction);
  if (blocks.length === 0) {
    const inferred = inferDirectionForPair(lineId, fromStationId, toStationId, direction);
    if (inferred !== direction) {
      blocks = getSegmentBlocks(network, lineId, fromStationId, toStationId, inferred);
    }
  }
  cache.segmentCache.set(key, blocks);
  return blocks;
}

// ============================================================================
// 3. Numeric / Topology Utility Helpers
// ============================================================================

function safeNum(value: number, fallback: number = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function isPlatformBlockId(blockId: string): boolean {
  return blockId.startsWith('PLAT:');
}

function getStopForStationIndex(train: TrainState, index: number): TimetableStop | undefined {
  if (index >= 0 && index < train.stops.length) {
    return train.stops[index];
  }
  const stId = train.routeStations[index];
  if (!stId) return undefined;
  for (let i = 0; i < train.stops.length; i += 1) {
    if (train.stops[i].stationId === stId) return train.stops[i];
  }
  return undefined;
}

function isPassStopAtStation(train: TrainState, stationId: string): boolean {
  // 折り返し指定駅では通過種別であっても強制停車する
  if (train.shortTurnStationId === stationId || train.turnbackPending) {
    return false;
  }

  const nextIdx = train.routeStationIndex + 1;
  const nextStop =
    train.routeStations[nextIdx] === stationId
      ? getStopForStationIndex(train, nextIdx)
      : undefined;
  const curStop =
    !nextStop && train.routeStations[train.routeStationIndex] === stationId
      ? getStopForStationIndex(train, train.routeStationIndex)
      : undefined;
  let stop = nextStop ?? curStop;
  if (!stop) {
    for (let i = 0; i < train.stops.length; i += 1) {
      if (train.stops[i].stationId === stationId) {
        stop = train.stops[i];
        break;
      }
    }
  }

  if (stop) {
    return Boolean(stop.pass);
  }
  // 信号場（蛇窪信号場等）は明示的停車指定がない限り通過扱い
  return Boolean(STATIONS[stationId]?.isJunction);
}

function inferDirectionForPair(
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  fallback: DirectionId,
): DirectionId {
  const line = LINES[lineId];
  if (!line) return fallback;
  const list = line.stations;
  const n = list.length;
  const fromIdx = list.indexOf(fromStationId);
  const toIdx = list.indexOf(toStationId);
  if (fromIdx === -1 || toIdx === -1 || n < 2 || fromIdx === toIdx) return fallback;

  if (line.isLoop) {
    if ((fromIdx + 1) % n === toIdx) return 'CW';
    if ((fromIdx - 1 + n) % n === toIdx) return 'CCW';
    const cwDist = (toIdx - fromIdx + n) % n;
    const ccwDist = (fromIdx - toIdx + n) % n;
    return cwDist <= ccwDist ? 'CW' : 'CCW';
  }
  return toIdx > fromIdx ? 'DOWN' : 'UP';
}

function getPlatformBerthProgressM(platformLengthM: number, trainLengthM: number): number {
  const safeLen = Math.max(0, platformLengthM);
  const desired = Math.max(safeLen * 0.65, trainLengthM);
  return Math.min(safeLen, desired);
}

// ============================================================================
// 4. Exported Route & Geometry Helpers
// ============================================================================

/**
 * 列車の `routeStations` と `routeStationIndex` から次の駅間ペアを返す。
 * 終着駅到達済みまたは経路長不足の場合は `null` を返す。
 */
export function resolveNextStationPair(
  train: TrainState,
): { fromStationId: string; toStationId: string } | null {
  if (train.routeStations.length < 2) return null;
  if (train.routeStationIndex < 0 || train.routeStationIndex >= train.routeStations.length - 1) {
    return null;
  }
  const fromStationId = train.routeStations[train.routeStationIndex];
  const toStationId = train.routeStations[train.routeStationIndex + 1];
  if (!fromStationId || !toStationId) return null;
  return { fromStationId, toStationId };
}

/**
 * 列車が次に進入すべき物理 `BlockSection` を正確に決定する。
 * `getSegmentBlocks` キャッシュによる路線・方向別コリドー参照と `selectBestPlatformForTrain` を用い、
 * 分岐・多路線ハブ（東京・新宿・上野・品川・大崎・池袋・御茶ノ水・蛇窪信号場・西大井）
 * でも他路線へ誤進入しないことを保証する。
 */
export function getTrainNextBlock(train: TrainState, network: TrackNetwork): BlockSection | null {
  const curBlk = network.blocks[train.currentBlockId];
  if (!curBlk) return null;
  const cache = getPhysicsCache(network);

  // --- Case 1: 現在地が駅ホーム軌道回路（PLAT:*） ---
  if (isPlatformBlockId(curBlk.id)) {
    const stationId = curBlk.fromStationId;
    let pair = resolveNextStationPair(train);
    if (!pair) return null;

    // もし routeStationIndex 更新タイミングのずれで toStationId にいる場合は1つ先を参照
    if (pair.fromStationId !== stationId && pair.toStationId === stationId) {
      const nextFrom = train.routeStations[train.routeStationIndex + 1];
      const nextTo = train.routeStations[train.routeStationIndex + 2];
      if (!nextFrom || !nextTo) return null;
      pair = { fromStationId: nextFrom, toStationId: nextTo };
    }

    const segBlocks = getCachedSegmentBlocks(
      cache,
      network,
      train.lineId,
      pair.fromStationId,
      pair.toStationId,
      train.direction,
    );
    return segBlocks[0] ?? null;
  }

  // --- Case 2: 現在地が駅間閉塞区間 ---
  const pair = resolveNextStationPair(train);
  const segFrom =
    pair && pair.fromStationId === curBlk.fromStationId && pair.toStationId === curBlk.toStationId
      ? pair.fromStationId
      : curBlk.fromStationId;
  const segTo =
    pair && pair.fromStationId === curBlk.fromStationId && pair.toStationId === curBlk.toStationId
      ? pair.toStationId
      : curBlk.toStationId;

  const segBlocks = getCachedSegmentBlocks(
    cache,
    network,
    train.lineId,
    segFrom,
    segTo,
    train.direction,
  );

  let idx = -1;
  for (let i = 0; i < segBlocks.length; i += 1) {
    if (segBlocks[i].id === curBlk.id) {
      idx = i;
      break;
    }
  }
  if (idx >= 0 && idx < segBlocks.length - 1) {
    return segBlocks[idx + 1];
  }

  if (idx === -1) {
    const corridorIds = network.corridorBlocks[curBlk.corridorId];
    if (corridorIds) {
      const cIdx = corridorIds.indexOf(curBlk.id);
      if (cIdx >= 0 && cIdx < corridorIds.length - 1) {
        return network.blocks[corridorIds[cIdx + 1]] ?? null;
      }
    }
  }

  // --- Case 3: 駅間最終閉塞 → 到着駅（または信号場）のホーム軌道回路 ---
  const targetStationId = curBlk.toStationId;
  const layout = network.stationLayouts[targetStationId];
  if (!layout) {
    for (let i = 0; i < curBlk.nextBlockIds.length; i += 1) {
      const b = network.blocks[curBlk.nextBlockIds[i]];
      if (b && b.lineIds.includes(train.lineId)) return b;
    }
    return null;
  }

  // 希望番線: 対象駅に実在する assignedPlatformId またはダイヤ上の preferredPlatformId
  const stopIdx =
    train.routeStations[train.routeStationIndex + 1] === targetStationId
      ? train.routeStationIndex + 1
      : -1;
  const stopPref =
    stopIdx >= 0 ? (getStopForStationIndex(train, stopIdx)?.preferredPlatformId ?? null) : null;
  let assignedValid = false;
  if (train.assignedPlatformId !== null) {
    for (let i = 0; i < layout.platforms.length; i += 1) {
      if (layout.platforms[i].id === train.assignedPlatformId) {
        assignedValid = true;
        break;
      }
    }
  }
  const preferredPlatformId = assignedValid ? train.assignedPlatformId : stopPref;

  const bestPlat = selectBestPlatformForTrain(
    network,
    targetStationId,
    train,
    preferredPlatformId,
  );
  if (bestPlat && network.blocks[bestPlat.blockId]) {
    return network.blocks[bestPlat.blockId];
  }

  // 全適合番線が満線・故障中の場合でも null を返さず既存適合ホーム閉塞を返すことで、
  // 終着誤判定を防ぎ、前閉塞境界で安全停止（WAITING_SIGNAL）させる
  for (let i = 0; i < layout.platforms.length; i += 1) {
    const p = layout.platforms[i];
    if (
      p.lineIds.includes(train.lineId) &&
      p.directions.includes(train.direction) &&
      curBlk.nextBlockIds.includes(p.blockId)
    ) {
      const blk = network.blocks[p.blockId];
      if (blk) return blk;
    }
  }

  for (let i = 0; i < layout.platforms.length; i += 1) {
    const p = layout.platforms[i];
    if (p.lineIds.includes(train.lineId) && curBlk.nextBlockIds.includes(p.blockId)) {
      const blk = network.blocks[p.blockId];
      if (blk) return blk;
    }
  }
  return null;
}

/**
 * 現在の閉塞区間ジオメトリ `(startX, startY) -> (endX, endY)` と進捗率から
 * 列車の `(mapX, mapY, headingRad)` を厳密に再計算する。
 */
export function recomputeTrainCoordinates(train: TrainState, network: TrackNetwork): void {
  const blk = network.blocks[train.currentBlockId];
  if (!blk) return;

  const safeLen = Math.max(1e-3, safeNum(blk.lengthM, 1));
  const safeProg = Math.max(0, Math.min(safeLen, safeNum(train.blockProgressM, 0)));
  const ratio = blk.lengthM > 0 ? safeProg / safeLen : 0;

  if (isPlatformBlockId(blk.id)) {
    const st = STATIONS[blk.fromStationId];
    train.mapX = safeNum(blk.startX, st?.x ?? train.mapX);
    train.mapY = safeNum(blk.startY, st?.y ?? train.mapY);

    // 停車中・ホーム通過中は次閉塞（無ければ前閉塞）の進行方位を維持
    const nb = getTrainNextBlock(train, network);
    if (nb && !isPlatformBlockId(nb.id)) {
      const dx = nb.endX - nb.startX;
      const dy = nb.endY - nb.startY;
      if (Math.hypot(dx, dy) > 1e-4) {
        train.headingRad = Math.atan2(dy, dx);
        return;
      }
    }
    for (let i = 0; i < blk.prevBlockIds.length; i += 1) {
      const pb = network.blocks[blk.prevBlockIds[i]];
      if (!pb || isPlatformBlockId(pb.id) || !pb.lineIds.includes(train.lineId)) continue;
      const dx = pb.endX - pb.startX;
      const dy = pb.endY - pb.startY;
      if (Math.hypot(dx, dy) > 1e-4) {
        train.headingRad = Math.atan2(dy, dx);
        return;
      }
    }
    if (!Number.isFinite(train.headingRad)) {
      train.headingRad = 0;
    }
    return;
  }

  const dx = blk.endX - blk.startX;
  const dy = blk.endY - blk.startY;
  const computedX = blk.startX + dx * ratio;
  const computedY = blk.startY + dy * ratio;
  const stFallback = STATIONS[blk.fromStationId];

  train.mapX = safeNum(computedX, stFallback?.x ?? 0);
  train.mapY = safeNum(computedY, stFallback?.y ?? 0);
  if (Math.hypot(dx, dy) > 1e-4) {
    const heading = Math.atan2(dy, dx);
    train.headingRad = safeNum(heading, 0);
  } else if (!Number.isFinite(train.headingRad)) {
    train.headingRad = 0;
  }
}

// ============================================================================
// 5. Exclusive Occupancy Guard & O(1) Multi-Block Tail Release
// ============================================================================

/**
 * 閉塞区間への排他的在線登録ガード。
 * 見合わせ中または他列車 ID が既に在線中の場合は絶対に登録せず `false` を返す。
 */
export function occupyBlockExclusive(block: BlockSection, trainId: string): boolean {
  if (block.suspended) {
    return false;
  }
  const occupants = block.occupiedByTrainIds;
  for (let i = 0; i < occupants.length; i += 1) {
    if (occupants[i] !== trainId) {
      return false;
    }
  }
  if (!occupants.includes(trainId)) {
    occupants.push(trainId);
  }
  return true;
}

function removeTrainFromBlock(
  cache: PhysicsCache,
  network: TrackNetwork,
  blockId: string,
  trainId: string,
): void {
  const blk = network.blocks[blockId];
  if (!blk) return;

  const occupants = blk.occupiedByTrainIds;
  if (occupants.length === 1 && occupants[0] === trainId) {
    occupants.length = 0;
  } else if (occupants.length > 0) {
    const idx = occupants.indexOf(trainId);
    if (idx !== -1) {
      occupants.splice(idx, 1);
    }
  }

  if (isPlatformBlockId(blockId)) {
    const plat = cache.platformByBlockId.get(blockId);
    if (plat && plat.occupiedByTrainId === trainId) {
      plat.occupiedByTrainId = null;
    }
  }
}

function isAnyBlockOccupiedByTrain(occupiedBlockIds: string[], blockIds: string[]): boolean {
  for (let i = 0; i < blockIds.length; i += 1) {
    if (occupiedBlockIds.includes(blockIds[i])) {
      return true;
    }
  }
  return false;
}

/**
 * 尾端開放された閉塞 ID 集合および到着駅（任意）に関係する鎖錠進路のみを
 * `routesByBlockId` 逆引きインデックス経由で O(1) 解錠する。
 * 全78駅走査と `Set` / `Object.entries` の毎ティック割当を完全に排除する。
 */
function releaseClearedRoutesForVacated(
  cache: PhysicsCache,
  network: TrackNetwork,
  train: TrainState,
  vacatedBlockIds: string[] | null,
  arrivedStationId: string | null,
  onEvent?: (evt: PhysicsEvent) => void,
): void {
  const occ = train.occupiedBlockIds;
  const trainId = train.id;

  if (vacatedBlockIds !== null) {
    for (let i = 0; i < vacatedBlockIds.length; i += 1) {
      const refs = cache.routesByBlockId.get(vacatedBlockIds[i]);
      if (!refs) continue;
      for (let j = 0; j < refs.length; j += 1) {
        const ref = refs[j];
        const route = ref.route;
        if (!route.locked || route.lockedByTrainId !== trainId) continue;

        // 1. 進路上の全閉塞から列車尾端が抜けた場合は即解錠（出発・平面交差含む）
        if (!isAnyBlockOccupiedByTrain(occ, route.blockIds)) {
          releaseRoute(network, ref.stationId, route.id, trainId);
          onEvent?.({ type: 'ROUTE_RELEASED', trainId, stationId: ref.stationId, routeId: route.id });
          continue;
        }

        // 2. 通常の場内進路（R_IN_*）は駅間接近閉塞を尾端が抜けてホーム停車済みなら早期解錠
        if (
          ref.isApproachRoute &&
          ref.approachBlockIds.length > 0 &&
          train.state === 'STOPPED_STATION' &&
          train.currentStationId === ref.stationId &&
          !isAnyBlockOccupiedByTrain(occ, ref.approachBlockIds)
        ) {
          releaseRoute(network, ref.stationId, route.id, trainId);
          onEvent?.({ type: 'ROUTE_RELEASED', trainId, stationId: ref.stationId, routeId: route.id });
        }
      }
    }
  }

  // 駅停車完了時、該当駅で既に接近閉塞が開放済みの R_IN_* 進路も確実に解錠
  if (arrivedStationId !== null) {
    const approachRefs = cache.approachRoutesByStationId.get(arrivedStationId);
    if (approachRefs) {
      for (let i = 0; i < approachRefs.length; i += 1) {
        const ref = approachRefs[i];
        const route = ref.route;
        if (!route.locked || route.lockedByTrainId !== trainId) continue;
        if (!isAnyBlockOccupiedByTrain(occ, ref.approachBlockIds)) {
          releaseRoute(network, ref.stationId, route.id, trainId);
          onEvent?.({ type: 'ROUTE_RELEASED', trainId, stationId: ref.stationId, routeId: route.id });
        }
      }
    }
  }
}

function releaseTailBlocks(
  cache: PhysicsCache,
  network: TrackNetwork,
  train: TrainState,
  arrivedStationId: string | null,
  onEvent?: (evt: PhysicsEvent) => void,
): void {
  const occ = train.occupiedBlockIds;

  // 高速パス: 単一閉塞占有かつ先頭一致なら正規化・尾端開放の割当は一切不要
  if (occ.length === 1 && occ[0] === train.currentBlockId) {
    if (arrivedStationId !== null) {
      releaseClearedRoutesForVacated(cache, network, train, null, arrivedStationId, onEvent);
    }
    return;
  }

  // 無効ブロック参照を除去し、currentBlockId が常に先頭（末尾要素）となるよう正規化
  for (let i = occ.length - 1; i >= 0; i -= 1) {
    if (!network.blocks[occ[i]]) {
      occ.splice(i, 1);
    }
  }
  const curIdx = occ.indexOf(train.currentBlockId);
  if (curIdx === -1) {
    occ.push(train.currentBlockId);
  } else if (curIdx !== occ.length - 1) {
    occ.splice(curIdx, 1);
    occ.push(train.currentBlockId);
  }

  const requiredLengthM = Math.max(0, safeNum(train.lengthM, 200));
  let vacatedBlockIds: string[] | null = null;

  // 最後尾（index 0）から前方全閉塞の合計距離 >= train.lengthM の間、尾端閉塞を順次開放
  while (occ.length > 1) {
    const tailId = occ[0];
    if (tailId === train.currentBlockId) break;

    let distAheadOfTailM = Math.max(0, safeNum(train.blockProgressM, 0));
    for (let i = 1; i < occ.length - 1; i += 1) {
      const midBlk = network.blocks[occ[i]];
      if (midBlk) {
        distAheadOfTailM += Math.max(0, safeNum(midBlk.lengthM, 0));
      }
    }

    if (distAheadOfTailM >= requiredLengthM) {
      occ.shift();
      removeTrainFromBlock(cache, network, tailId, train.id);
      if (vacatedBlockIds === null) {
        vacatedBlockIds = [tailId];
      } else {
        vacatedBlockIds.push(tailId);
      }
    } else {
      break;
    }
  }

  if (vacatedBlockIds !== null || arrivedStationId !== null) {
    releaseClearedRoutesForVacated(cache, network, train, vacatedBlockIds, arrivedStationId, onEvent);
  }
}

function releaseAllOccupancyForTrain(
  cache: PhysicsCache,
  network: TrackNetwork,
  train: TrainState,
): void {
  const occ = train.occupiedBlockIds;
  for (let i = 0; i < occ.length; i += 1) {
    removeTrainFromBlock(cache, network, occ[i], train.id);
  }
  removeTrainFromBlock(cache, network, train.currentBlockId, train.id);
  occ.length = 0;
  releaseAllRoutesForTrain(network, train.id);
}

// ============================================================================
// 6. Delay Calculation & Station Arrival Transition
// ============================================================================

function computeSegmentProgressRatio(
  cache: PhysicsCache,
  train: TrainState,
  network: TrackNetwork,
): number {
  const pair = resolveNextStationPair(train);
  if (!pair) return 0;
  // 既に到着駅ホーム閉塞に進入済みの場合は進捗 1.0 を返す（到着時の遅延スパイク防止）
  if (train.currentBlockId.startsWith(`PLAT:${pair.toStationId}:`)) {
    return 1;
  }
  const segBlocks = getCachedSegmentBlocks(
    cache,
    network,
    train.lineId,
    pair.fromStationId,
    pair.toStationId,
    train.direction,
  );
  if (segBlocks.length === 0) {
    const curBlk = network.blocks[train.currentBlockId];
    if (!curBlk || curBlk.lengthM <= 0) return 0;
    return Math.max(0, Math.min(1, safeNum(train.blockProgressM, 0) / curBlk.lengthM));
  }

  let totalLen = 0;
  let traveled = 0;
  let found = false;
  for (let i = 0; i < segBlocks.length; i += 1) {
    const blk = segBlocks[i];
    const len = Math.max(0, blk.lengthM);
    if (blk.id === train.currentBlockId) {
      traveled = totalLen + Math.max(0, Math.min(len, safeNum(train.blockProgressM, 0)));
      found = true;
    }
    totalLen += len;
  }
  if (!found || totalLen <= 0) return 0;
  return Math.max(0, Math.min(1, traveled / totalLen));
}

function updateTrainDelay(
  cache: PhysicsCache,
  train: TrainState,
  simTimeSec: number,
  network: TrackNetwork,
): void {
  if (!Number.isFinite(simTimeSec)) return;

  if (train.state === 'STOPPED_STATION' || train.state === 'TURNBACK') {
    const stop = getStopForStationIndex(train, train.routeStationIndex);
    if (!stop) return;
    const expectedDepSec = train.scheduledDepartureSec + stop.departureOffsetSec;
    train.delaySec = Math.max(0, Math.round(simTimeSec - expectedDepSec));
    return;
  }

  const fromStop = getStopForStationIndex(train, train.routeStationIndex);
  const toStop = getStopForStationIndex(train, train.routeStationIndex + 1);

  if (fromStop && toStop) {
    const depSec = train.scheduledDepartureSec + fromStop.departureOffsetSec;
    const arrSec = train.scheduledDepartureSec + toStop.arrivalOffsetSec;
    const segDur = Math.max(1, arrSec - depSec);
    const ratio = computeSegmentProgressRatio(cache, train, network);
    const expectedNow = depSec + segDur * ratio;
    train.delaySec = Math.max(0, Math.round(simTimeSec - expectedNow));
  } else if (fromStop) {
    const expectedDepSec = train.scheduledDepartureSec + fromStop.departureOffsetSec;
    train.delaySec = Math.max(0, Math.round(simTimeSec - expectedDepSec));
  }
}

function updateBetweenStationStoppedSec(
  train: TrainState,
  dt: number,
  targetSpeedKmh: number = 0,
): void {
  const isPlat = isPlatformBlockId(train.currentBlockId);
  const platStId = isPlat ? train.currentBlockId.split(':')[1] : null;
  const onPassengerPlatform = isPlat && !(platStId && STATIONS[platStId]?.isJunction);

  if (
    train.state === 'TURNBACK' ||
    train.state === 'FAULTED' ||
    train.state === 'FINISHED' ||
    train.state === 'CANCELLED' ||
    train.state === 'STOPPED_STATION' ||
    onPassengerPlatform ||
    train.speedKmh >= 5
  ) {
    train.betweenStationStoppedSec = 0;
    return;
  }

  const isStalledBetweenStations =
    train.state === 'WAITING_SIGNAL' ||
    train.state === 'HELD' ||
    (train.state === 'RUNNING' && train.speedKmh < 1 && targetSpeedKmh < 1);
  if (isStalledBetweenStations) {
    train.betweenStationStoppedSec =
      Math.max(0, safeNum(train.betweenStationStoppedSec ?? 0, 0)) + dt;
  }
}

function handleStationArrival(
  cache: PhysicsCache,
  train: TrainState,
  platformBlock: BlockSection,
  simTimeSec: number,
  network: TrackNetwork,
  onEvent?: (evt: PhysicsEvent) => void,
): void {
  const stationId = platformBlock.fromStationId;
  const plat = cache.platformByBlockId.get(platformBlock.id);
  const stock = ROLLING_STOCK[train.rollingStockId];
  const minDwell = stock?.minDwellSec ?? 18;
  const stdDwell = stock?.standardDwellSec ?? 26;

  train.speedKmh = 0;
  train.targetSpeedKmh = 0;
  train.atcLimitKmh = 0;
  train.betweenStationStoppedSec = 0;
  train.state = 'STOPPED_STATION';
  train.currentStationId = stationId;

  if (plat) {
    plat.occupiedByTrainId = train.id;
    train.assignedPlatformId = plat.id;
  }

  if (train.routeStations[train.routeStationIndex + 1] === stationId) {
    train.routeStationIndex += 1;
  }
  train.nextStationId = train.routeStations[train.routeStationIndex + 1] ?? null;

  // 25km/h 警戒運転モードは信号場以外の旅客駅到着・確認完了で解除
  const clearedCautionCheck = train.cautionMode25 && !STATIONS[stationId]?.isJunction;
  if (clearedCautionCheck) {
    train.cautionMode25 = false;
  }

  const stop = getStopForStationIndex(train, train.routeStationIndex);
  const scheduledDwell = stop && !stop.pass && stop.dwellSec > 0 ? stop.dwellSec : stdDwell;
  train.dwellRemainingSec = Math.max(minDwell, scheduledDwell);

  if (stop) {
    const expectedArrSec = train.scheduledDepartureSec + stop.arrivalOffsetSec;
    train.delaySec = Math.max(0, Math.round(simTimeSec - expectedArrSec));
  }

  // 尾端開放（駅ホーム長 >= 列車長またはホーム先端まで停止完了時は接近閉塞・R_IN進路を強制開放）
  releaseTailBlocks(cache, network, train, stationId, onEvent);
  if (train.blockProgressM >= platformBlock.lengthM - 1) {
    const vacated: string[] = [];
    for (let i = train.occupiedBlockIds.length - 1; i >= 0; i -= 1) {
      const bid = train.occupiedBlockIds[i];
      if (bid === train.currentBlockId || isPlatformBlockId(bid)) continue;
      train.occupiedBlockIds.splice(i, 1);
      removeTrainFromBlock(cache, network, bid, train.id);
      vacated.push(bid);
    }
    if (vacated.length > 0) {
      releaseClearedRoutesForVacated(cache, network, train, vacated, stationId, onEvent);
    }
  }
  recomputeTrainCoordinates(train, network);

  onEvent?.({
    type: 'ARRIVED_STATION',
    trainId: train.id,
    stationId,
    platformId: train.assignedPlatformId,
    delaySec: train.delaySec,
  });
  if (clearedCautionCheck) {
    onEvent?.({
      type: 'CAUTION_CHECK_COMPLETE',
      trainId: train.id,
      stationId,
    });
  }
}

// ============================================================================
// 7. Main Fixed-Step Train Physics Integration
// ============================================================================

/**
 * 1列車の物理状態・閉塞遷移・駅停車/発車・尾端在線開放を固定ステップ `dtSec` で進める。
 * 排他的閉塞占有を構造的に強制し、二重在線（dual-train block occupancy）を 100% 防止する。
 */
export function stepTrainPhysics(
  train: TrainState,
  dtSec: number,
  simTimeSec: number,
  network: TrackNetwork,
  trainsById: Record<string, TrainState>,
  stationHeld: Record<string, boolean>,
  onEvent?: (evt: PhysicsEvent) => void,
  scopedStationHolds?: Record<string, boolean>,
): void {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return;
  if (train.state === 'CANCELLED' || train.state === 'FINISHED') return;

  const dt = Math.min(dtSec, MAX_STEP_DT_SEC);

  // 数値サニタイズ
  train.speedKmh = Math.max(0, safeNum(train.speedKmh, 0));
  train.blockProgressM = Math.max(0, safeNum(train.blockProgressM, 0));
  train.dwellRemainingSec = Math.max(0, safeNum(train.dwellRemainingSec, 0));
  train.delaySec = Math.max(0, safeNum(train.delaySec, 0));
  train.distanceTraveledM = Math.max(0, safeNum(train.distanceTraveledM, 0));

  const currentBlock = network.blocks[train.currentBlockId];
  if (!currentBlock) {
    train.speedKmh = 0;
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    return;
  }

  // 在線整合性チェック（単一在線かつ自己一致の高速パスではクロージャ確保なし）
  const occupants = currentBlock.occupiedByTrainIds;
  if (occupants.length !== 1 || occupants[0] !== train.id) {
    let conflictingOccupant: string | undefined;
    for (let i = 0; i < occupants.length; i += 1) {
      const id = occupants[i];
      if (id === train.id) continue;
      const other = trainsById[id];
      if (!other || (other.state !== 'FINISHED' && other.state !== 'CANCELLED')) {
        conflictingOccupant = id;
        break;
      }
    }
    if (conflictingOccupant !== undefined) {
      train.speedKmh = 0;
      train.targetSpeedKmh = 0;
      train.atcLimitKmh = 0;
      train.aspect = 'R';
      onEvent?.({
        type: 'SAFETY_VIOLATION',
        trainId: train.id,
        blockId: currentBlock.id,
        reason: `閉塞区間 ${currentBlock.id} に他列車 (${conflictingOccupant}) との二重在線を検知`,
      });
      return;
    }
    if (!occupants.includes(train.id)) {
      occupyBlockExclusive(currentBlock, train.id);
    }
  }
  if (!train.occupiedBlockIds.includes(train.currentBlockId)) {
    train.occupiedBlockIds.push(train.currentBlockId);
  }

  const cache = getPhysicsCache(network);
  const stock = ROLLING_STOCK[train.rollingStockId];
  const accelKmhPerSec = Math.max(0.5, stock?.accelKmhPerSec ?? 2.8);
  const serviceDecelKmhPerSec = Math.max(0.5, stock?.serviceDecelKmhPerSec ?? 3.8);
  const emergencyDecelKmhPerSec = Math.max(serviceDecelKmhPerSec, stock?.emergencyDecelKmhPerSec ?? 4.8);
  const minDwellSec = Math.max(8, stock?.minDwellSec ?? 18);

  // --- 1. FAULTED（車両故障）: 減速停止維持（復帰は incidents.ts が管理） ---
  if (train.state === 'FAULTED') {
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    train.aspect = 'R';
    train.betweenStationStoppedSec = 0;
    if (train.speedKmh > 0) {
      train.speedKmh = Math.max(0, train.speedKmh - serviceDecelKmhPerSec * dt);
      const rollM = (train.speedKmh / 3.6) * dt;
      const clampedRoll = Math.min(rollM, Math.max(0, currentBlock.lengthM - train.blockProgressM));
      train.blockProgressM += clampedRoll;
      train.distanceTraveledM += clampedRoll;
      releaseTailBlocks(cache, network, train, null, onEvent);
      recomputeTrainCoordinates(train, network);
    }
    updateTrainDelay(cache, train, simTimeSec, network);
    return;
  }

  // --- 2. TURNBACK（折り返し遷移待ち） ---
  if (train.state === 'TURNBACK') {
    train.speedKmh = 0;
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    train.aspect = 'R';
    train.betweenStationStoppedSec = 0;
    updateTrainDelay(cache, train, simTimeSec, network);
    return;
  }

  // --- 3. HELD または指令抑止中 ---
  if (train.state === 'HELD' || train.heldByDispatcher) {
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    train.aspect = 'R';
    if (train.speedKmh > 0) {
      train.speedKmh = Math.max(0, train.speedKmh - serviceDecelKmhPerSec * dt);
      const rollM = (train.speedKmh / 3.6) * dt;
      const clampedRoll = Math.min(rollM, Math.max(0, currentBlock.lengthM - train.blockProgressM));
      train.blockProgressM += clampedRoll;
      train.distanceTraveledM += clampedRoll;
      releaseTailBlocks(cache, network, train, null, onEvent);
      recomputeTrainCoordinates(train, network);
    }
    updateBetweenStationStoppedSec(train, dt, 0);
    updateTrainDelay(cache, train, simTimeSec, network);
    return;
  }

  // --- 4. STOPPED_STATION（駅停車・乗降・発車判断） ---
  if (train.state === 'STOPPED_STATION') {
    train.speedKmh = 0;
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    train.betweenStationStoppedSec = 0;

    const stationId = train.currentStationId ?? currentBlock.fromStationId;

    // 遅延が 30 秒を超える場合は緩やかな回復運転レート（1.18x、ただし極端な短縮は避ける）
    const dwellRecoveryRate =
      train.delaySec > 30 && train.dwellRemainingSec > minDwellSec * 0.35 ? 1.18 : 1.0;
    train.dwellRemainingSec = Math.max(0, train.dwellRemainingSec - dwellRecoveryRate * dt);

    updateTrainDelay(cache, train, simTimeSec, network);

    if (train.dwellRemainingSec > 0) {
      return;
    }

    // 折り返し・区間短縮チェック
    if (
      train.turnbackPending ||
      (train.shortTurnStationId !== null && train.shortTurnStationId === stationId)
    ) {
      train.state = 'TURNBACK';
      train.turnbackPending = false;
      train.aspect = 'R';
      // 折り返し移行時に現在ホーム以外の尾端閉塞・他駅進路をクリーンアップ
      for (let i = train.occupiedBlockIds.length - 1; i >= 0; i -= 1) {
        const bid = train.occupiedBlockIds[i];
        if (bid === train.currentBlockId) continue;
        train.occupiedBlockIds.splice(i, 1);
        removeTrainFromBlock(cache, network, bid, train.id);
      }
      for (const [stId, stLayout] of Object.entries(network.stationLayouts)) {
        if (stId === stationId) continue;
        for (const r of stLayout.routes) {
          if (r.locked && r.lockedByTrainId === train.id) {
            releaseRoute(network, stId, r.id, train.id);
          }
        }
      }
      recomputeTrainCoordinates(train, network);
      onEvent?.({
        type: 'TURNBACK_TRIGGERED',
        trainId: train.id,
        stationId,
        platformId: train.assignedPlatformId,
      });
      return;
    }

    // 終着駅到達チェック
    const pair = resolveNextStationPair(train);
    if (!pair) {
      train.state = 'FINISHED';
      train.aspect = 'R';
      releaseAllOccupancyForTrain(cache, network, train);
      recomputeTrainCoordinates(train, network);
      onEvent?.({
        type: 'FINISHED',
        trainId: train.id,
        stationId,
        delaySec: train.delaySec,
      });
      return;
    }

    // 駅抑止・スコープ抑止・個別駅抑止・番線抑止中は発車見送り（他番線の運行は継続）
    const plat =
      cache.platformByBlockId.get(train.currentBlockId) ??
      (train.assignedPlatformId
        ? cache.platformByBlockId.get(`PLAT:${stationId}:${train.assignedPlatformId}`)
        : undefined);
    const heldForExit =
      isStationDirectionHeld(stationId, train.lineId, train.direction, stationHeld, scopedStationHolds) ||
      train.holdStationId === stationId ||
      Boolean(plat?.held);
    if (heldForExit) {
      train.aspect = 'R';
      return;
    }

    // 早発防止（ダイヤ出発時刻前であれば最大180秒の範囲で待機）
    const curStop = getStopForStationIndex(train, train.routeStationIndex);
    if (curStop && !curStop.pass) {
      const schedDepSec = train.scheduledDepartureSec + curStop.departureOffsetSec;
      if (simTimeSec < schedDepSec && schedDepSec - simTimeSec < 180) {
        train.aspect = 'R';
        return;
      }
    }

    // 出発進路鎖錠 & 次閉塞進入許可 & 排他在線チェック
    const nextBlock = getTrainNextBlock(train, network);
    const prc = autoSetStationRoutePRC(
      network,
      stationId,
      train,
      'DEPART',
      train.assignedPlatformId,
      trainsById,
      nextBlock?.id ?? null,
    );
    if (!prc.ok || !nextBlock) {
      if (prc.ok && prc.routeId) {
        releaseRoute(network, stationId, prc.routeId, train.id);
      }
      train.aspect = 'R';
      return;
    }

    const effSig = getTrainEffectiveSignal(train, network, stationHeld, nextBlock, scopedStationHolds);
    if (
      !effSig.canProceed ||
      !canEnterBlock(nextBlock, train.id, heldForExit) ||
      !occupyBlockExclusive(nextBlock, train.id)
    ) {
      // 発車不可となった場合は直前に鎖錠した出発進路を即時解錠（リーク防止）
      if (prc.routeId) {
        releaseRoute(network, stationId, prc.routeId, train.id);
      }
      train.aspect = 'R';
      train.atcLimitKmh = 0;
      return;
    }

    // 発車実行（ホーム閉塞は尾端が抜けるまで occupiedBlockIds に保持）
    const departedPlatformId = train.assignedPlatformId;
    train.currentBlockId = nextBlock.id;
    train.blockProgressM = 0;
    if (!train.occupiedBlockIds.includes(nextBlock.id)) {
      train.occupiedBlockIds.push(nextBlock.id);
    }
    train.state = 'RUNNING';
    train.currentStationId = null;
    train.nextStationId = pair.toStationId;
    train.assignedPlatformId = null;
    train.aspect = effSig.aspect;
    train.atcLimitKmh = effSig.limitKmh;
    train.targetSpeedKmh = effSig.limitKmh;
    train.speedKmh = Math.min(effSig.limitKmh, accelKmhPerSec * dt);

    const initMoveM = Math.max(0, (train.speedKmh / 3.6) * dt);
    const clampedInit = Math.min(initMoveM, Math.max(0, nextBlock.lengthM));
    train.blockProgressM = clampedInit;
    train.distanceTraveledM += clampedInit;

    releaseTailBlocks(cache, network, train, null, onEvent);
    updateTrainDelay(cache, train, simTimeSec, network);
    recomputeTrainCoordinates(train, network);

    onEvent?.({
      type: 'DEPARTED_STATION',
      trainId: train.id,
      stationId,
      platformId: departedPlatformId,
      delaySec: train.delaySec,
    });
    return;
  }

  // --- 5. RUNNING / WAITING_SIGNAL（駅間走行・信号追従・駅進入停止） ---
  const nextBlock = getTrainNextBlock(train, network);
  const effSig = getTrainEffectiveSignal(train, network, stationHeld, nextBlock, scopedStationHolds);
  train.aspect = effSig.aspect;
  train.atcLimitKmh = effSig.canProceed ? effSig.limitKmh : 0;

  const distToBlockEndM = Math.max(0, currentBlock.lengthM - train.blockProgressM);
  const nextIsPlat = Boolean(nextBlock && isPlatformBlockId(nextBlock.id));

  // 駅・信号場（蛇窪含む）への接近時は PRC 自動進路設定を先行実行し、
  // 競合・優先待機・故障番線退避を滑らかに反映する
  let prcPermitsNext = true;
  if (nextBlock && nextIsPlat && distToBlockEndM <= PRC_APPROACH_DISTANCE_M) {
    const arrStationId = nextBlock.fromStationId;
    const plat = cache.platformByBlockId.get(nextBlock.id);
    const prc = autoSetStationRoutePRC(
      network,
      arrStationId,
      train,
      'APPROACH',
      plat?.id ?? null,
      trainsById,
    );
    if (!prc.ok) {
      prcPermitsNext = false;
      train.aspect = 'R';
      train.atcLimitKmh = 0;
    } else if (prc.platformId) {
      train.assignedPlatformId = prc.platformId;
    }
  }

  const canProceedNext = effSig.canProceed && prcPermitsNext && Boolean(nextBlock);
  const isStoppingAtNext = Boolean(
    nextBlock && nextIsPlat && !isPassStopAtStation(train, nextBlock.fromStationId),
  );
  const curIsPlat = isPlatformBlockId(currentBlock.id);
  const isStoppingAtCur = curIsPlat && !isPassStopAtStation(train, currentBlock.fromStationId);

  // 現在閉塞の実効速度上限（TSR / 信号故障 / 警戒25km/h / 車両最高速度）
  const curTsrCap =
    currentBlock.tsrSpeedKmh !== null && Number.isFinite(currentBlock.tsrSpeedKmh)
      ? Math.max(0, currentBlock.tsrSpeedKmh)
      : Infinity;
  const currentBlockSpeedCap = Math.max(
    0,
    Math.min(
      safeNum(train.maxSpeedKmh, 100),
      safeNum(currentBlock.baseSpeedLimitKmh, 100),
      curTsrCap,
      currentBlock.signalFailed ? 25 : Infinity,
      train.cautionMode25 ? 25 : Infinity,
    ),
  );

  // 目標速度計算（停車ホーム内バーシングを !canProceedNext より先に評価し、停止曲線を必ず上限でキャップ）
  let targetLimitKmh = Math.min(effSig.limitKmh, currentBlockSpeedCap);

  if (currentBlock.suspended) {
    targetLimitKmh = 0;
  } else if (isStoppingAtCur) {
    const berthM = getPlatformBerthProgressM(currentBlock.lengthM, train.lengthM);
    const remBerthM = Math.max(0, berthM - train.blockProgressM);
    const berthCurveKmh = Math.sqrt(
      Math.max(0, 7.2 * (serviceDecelKmhPerSec * 0.9) * remBerthM),
    );
    targetLimitKmh = Math.min(currentBlockSpeedCap, berthCurveKmh);
  } else if (!canProceedNext) {
    const stopCurveKmh = Math.sqrt(
      Math.max(0, 7.2 * (serviceDecelKmhPerSec * 0.85) * Math.max(0, distToBlockEndM - SIGNAL_STOP_MARGIN_M)),
    );
    targetLimitKmh =
      distToBlockEndM <= SIGNAL_STOP_MARGIN_M
        ? 0
        : Math.min(currentBlockSpeedCap, stopCurveKmh);
  } else if (isStoppingAtNext && nextBlock) {
    const berthM = getPlatformBerthProgressM(nextBlock.lengthM, train.lengthM);
    const distToBerthM = distToBlockEndM + berthM;
    const approachCurveKmh = Math.max(
      15,
      Math.sqrt(Math.max(0, 7.2 * (serviceDecelKmhPerSec * 0.82) * distToBerthM)),
    );
    targetLimitKmh = Math.min(targetLimitKmh, approachCurveKmh);
  }

  const clampedTarget = Math.max(0, safeNum(targetLimitKmh, 0));
  train.targetSpeedKmh = clampedTarget;

  // 加減速積分
  if (train.speedKmh < clampedTarget) {
    train.speedKmh = Math.min(clampedTarget, train.speedKmh + accelKmhPerSec * dt);
  } else if (train.speedKmh > clampedTarget) {
    const decelRate = currentBlock.suspended ? emergencyDecelKmhPerSec : serviceDecelKmhPerSec;
    train.speedKmh = Math.max(clampedTarget, train.speedKmh - decelRate * dt);
  }

  let remainingMoveM = Math.max(0, (train.speedKmh / 3.6) * dt);

  // 見合わせ閉塞内で停車した列車は位置に関わらず即座に WAITING_SIGNAL へ遷移
  if (currentBlock.suspended && train.speedKmh <= 0.5) {
    train.speedKmh = 0;
    train.targetSpeedKmh = 0;
    train.atcLimitKmh = 0;
    train.aspect = 'R';
    train.state = 'WAITING_SIGNAL';
    updateBetweenStationStoppedSec(train, dt, 0);
    updateTrainDelay(cache, train, simTimeSec, network);
    return;
  }

  // 駅ホーム内の低速停止判定（赤信号の次閉塞待機より先に処理して確実に駅到着へ遷移）
  if (isStoppingAtCur) {
    const berthM = getPlatformBerthProgressM(currentBlock.lengthM, train.lengthM);
    const remBerthM = berthM - train.blockProgressM;
    if (remBerthM <= Math.max(remainingMoveM + 3, 6) || (remBerthM <= 18 && train.speedKmh <= 6)) {
      train.blockProgressM = berthM;
      train.distanceTraveledM += Math.max(0, remBerthM);
      handleStationArrival(cache, train, currentBlock, simTimeSec, network, onEvent);
      return;
    }
  }

  // 閉塞境界で赤信号待機中の場合は即座に WAITING_SIGNAL 維持
  if (remainingMoveM <= 1e-4 && distToBlockEndM <= SIGNAL_STOP_MARGIN_M + 2 && !canProceedNext) {
    train.speedKmh = 0;
    train.atcLimitKmh = 0;
    train.state = 'WAITING_SIGNAL';
    updateBetweenStationStoppedSec(train, dt, clampedTarget);
    updateTrainDelay(cache, train, simTimeSec, network);
    return;
  }

  // 閉塞境界跨ぎループ（短ホームや大 dt でもトンネリングしない）
  let guard = 0;
  while (remainingMoveM > 0 && guard < 8) {
    guard += 1;
    const curBlk = network.blocks[train.currentBlockId];
    if (!curBlk) break;
    const curBlkIsPlat = isPlatformBlockId(curBlk.id);

    if (curBlkIsPlat && !isPassStopAtStation(train, curBlk.fromStationId)) {
      const berthM = getPlatformBerthProgressM(curBlk.lengthM, train.lengthM);
      const remBerthM = berthM - train.blockProgressM;
      if (remBerthM <= remainingMoveM + 3 || (remBerthM <= 18 && train.speedKmh <= 6)) {
        train.blockProgressM = berthM;
        train.distanceTraveledM += Math.max(0, remBerthM);
        handleStationArrival(cache, train, curBlk, simTimeSec, network, onEvent);
        return;
      }
    }

    const remInCur = Math.max(0, curBlk.lengthM - train.blockProgressM);
    if (remainingMoveM < remInCur) {
      train.blockProgressM += remainingMoveM;
      train.distanceTraveledM += remainingMoveM;
      train.state = 'RUNNING';
      remainingMoveM = 0;
      break;
    }

    // 閉塞終端に到達 → 次閉塞への進入判定（初回は既に取得済みの nextBlock を再利用）
    let nb = guard === 1 ? nextBlock : getTrainNextBlock(train, network);
    if (!nb) {
      train.blockProgressM = curBlk.lengthM;
      train.distanceTraveledM += remInCur;
      train.speedKmh = 0;
      train.targetSpeedKmh = 0;
      train.atcLimitKmh = 0;
      train.state = 'FINISHED';
      releaseAllOccupancyForTrain(cache, network, train);
      recomputeTrainCoordinates(train, network);
      onEvent?.({
        type: 'FINISHED',
        trainId: train.id,
        stationId: train.currentStationId ?? curBlk.toStationId,
        delaySec: train.delaySec,
      });
      return;
    }

    // ホーム進入時は PRC による最終進路確認と空き番線フォールバック切替
    let routeAllowed = true;
    const nbIsPlat = isPlatformBlockId(nb.id);
    if (nbIsPlat) {
      const arrStId = nb.fromStationId;
      const plat = cache.platformByBlockId.get(nb.id);
      const prc = autoSetStationRoutePRC(
        network,
        arrStId,
        train,
        'APPROACH',
        plat?.id ?? null,
        trainsById,
      );
      if (!prc.ok) {
        routeAllowed = false;
      } else if (prc.platformId) {
        const chosenBlk = network.blocks[`PLAT:${arrStId}:${prc.platformId}`];
        if (chosenBlk) {
          nb = chosenBlk;
          train.assignedPlatformId = prc.platformId;
        }
      }
    }

    const curPlat = curBlkIsPlat ? cache.platformByBlockId.get(curBlk.id) : undefined;
    const isExitHeld =
      curBlkIsPlat &&
      (isStationDirectionHeld(curBlk.fromStationId, train.lineId, train.direction, stationHeld, scopedStationHolds) ||
        Boolean(curPlat?.held));
    if (
      !routeAllowed ||
      !canEnterBlock(nb, train.id, isExitHeld) ||
      !occupyBlockExclusive(nb, train.id)
    ) {
      // 進入不可 → 閉塞境界で確実に停止（二重在線ゼロ保証）
      train.blockProgressM = curBlk.lengthM;
      train.distanceTraveledM += remInCur;
      train.speedKmh = 0;
      train.targetSpeedKmh = 0;
      train.atcLimitKmh = 0;
      train.state = 'WAITING_SIGNAL';
      train.aspect = 'R';
      break;
    }

    // 次閉塞へ安全進入
    const exitingPassPlatform = curBlkIsPlat && isPassStopAtStation(train, curBlk.fromStationId);
    train.distanceTraveledM += remInCur;
    remainingMoveM -= remInCur;
    train.currentBlockId = nb.id;
    train.blockProgressM = 0;
    if (!train.occupiedBlockIds.includes(nb.id)) {
      train.occupiedBlockIds.push(nb.id);
    }
    train.state = 'RUNNING';

    if (nbIsPlat) {
      const arrStId = nb.fromStationId;
      const arrPlat = cache.platformByBlockId.get(nb.id);
      if (arrPlat) {
        arrPlat.occupiedByTrainId = train.id;
        train.assignedPlatformId = arrPlat.id;
      }
      if (isPassStopAtStation(train, arrStId)) {
        if (train.routeStations[train.routeStationIndex + 1] === arrStId) {
          train.routeStationIndex += 1;
        }
        train.nextStationId = train.routeStations[train.routeStationIndex + 1] ?? null;
        if (train.cautionMode25 && !STATIONS[arrStId]?.isJunction) {
          train.cautionMode25 = false;
          onEvent?.({
            type: 'CAUTION_CHECK_COMPLETE',
            trainId: train.id,
            stationId: arrStId,
          });
        }
      }
    } else if (exitingPassPlatform) {
      train.assignedPlatformId = null;
    }
  }

  // 尾端開放（複数閉塞長にまたがる車両の最後尾が抜けた閉塞・進路を O(1) 開放）
  releaseTailBlocks(cache, network, train, null, onEvent);
  updateBetweenStationStoppedSec(train, dt, clampedTarget);
  updateTrainDelay(cache, train, simTimeSec, network);
  recomputeTrainCoordinates(train, network);
}
