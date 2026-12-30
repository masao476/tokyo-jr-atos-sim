/**
 * TOKYO ATOS-23 — Pure Signaling & ATC Evaluator (src/sim/signaling.ts)
 *
 * D-ATC / CS-ATC 連続ブレーキ曲線ノッチ、ATS-P 5現示（R/YY/Y/YG/G）伝搬、
 * 臨時速度制限（TSR）重畳、信号故障時 25km/h 代用閉塞/警戒運転ルール、
 * および駅連動盤（StationSignalDef）現示同期を純粋 TypeScript で実装する。
 *
 * WeakMap<TrackNetwork, SignalingCache> により静的トポロジ参照とスクラッチバッファを
 * キャッシュし、大規模ダイヤ（150+列車・1,300+閉塞・78駅）でもゼロ割当に近い高速評価を実現する。
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  BlockSection,
  DirectionId,
  IncidentState,
  InterlockingRouteDef,
  LineId,
  PlatformTrack,
  SignalAspect,
  SignalSystem,
  StationSignalDef,
  TrackNetwork,
  TrainState,
} from './types';
import { LINES } from './data/lines';

/**
 * 駅全体抑止または路線・方向別のスコープ抑止が有効かどうかを判定する。
 */
export function isStationDirectionHeld(
  stationId: string,
  lineId: LineId,
  direction: DirectionId,
  stationHeld: Record<string, boolean>,
  scopedStationHolds?: Record<string, boolean>,
): boolean {
  if (stationHeld[stationId]) return true;
  if (!scopedStationHolds) return false;
  return Boolean(
    scopedStationHolds[`${stationId}:${lineId}:${direction}`] ||
      scopedStationHolds[`${stationId}:${lineId}:ALL`],
  );
}

function isPlatformAllDirectionsHeld(
  stationId: string,
  plat: PlatformTrack,
  stationHeld: Record<string, boolean>,
  scopedStationHolds?: Record<string, boolean>,
): boolean {
  if (stationHeld[stationId] || plat.held) return true;
  if (!scopedStationHolds) return false;
  let hasAnyPair = false;
  for (let i = 0; i < plat.lineIds.length; i += 1) {
    const lid = plat.lineIds[i];
    for (let j = 0; j < plat.directions.length; j += 1) {
      hasAnyPair = true;
      if (!isStationDirectionHeld(stationId, lid, plat.directions[j], stationHeld, scopedStationHolds)) {
        return false;
      }
    }
  }
  return hasAnyPair;
}

// ============================================================================
// 1. Constants & Signal System Classification
// ============================================================================

/** D-ATC / CS-ATC 許容速度ノッチ (km/h) */
export const ATC_NOTCHES = [0, 15, 25, 45, 60, 75, 90] as const;

/** 保安装置が ATC ノッチ制御（D-ATC / CS-ATC）の路線集合 */
const ATC_ONLY_LINES = new Set<LineId>(['JY', 'JK', 'JL']);

/** D-ATC / ATS-P 常用より余裕を持たせた標準ブレーキ減速度 (km/h/s) */
const DEFAULT_ATC_DECEL_KMH_PER_SEC = 2.8;

/** 信号現示の厳しさランク（数値が小さいほど制限が強い） */
const ASPECT_RANK: Record<SignalAspect, number> = {
  R: 0,
  YY: 1,
  Y: 2,
  YG: 3,
  G: 4,
};

const RANK_TO_ASPECT: readonly SignalAspect[] = ['R', 'YY', 'Y', 'YG', 'G'];

/** 閉塞伝搬の反復回数（R -> YY -> Y -> YG -> G の5段階を確実に波及） */
const SIGNAL_PROPAGATION_PASSES = 5;

/** 閉塞境界での停止余裕距離（最大 25m / 距離の8%） */
function computeStopMarginM(distanceToStopM: number): number {
  return Math.min(25, Math.max(0, distanceToStopM) * 0.08);
}

function isPlatformBlockId(blockId: string): boolean {
  return blockId.startsWith('PLAT:');
}

// ============================================================================
// 2. WeakMap Topology Cache & Scratch Buffers
// ============================================================================

interface CachedRoute {
  route: InterlockingRouteDef;
  conflictPeers: InterlockingRouteDef[];
  originPlatform: PlatformTrack | null;
  targetPlatform: PlatformTrack | null;
  homeTargetBlockIndices: Int32Array;
  outgoingBlockIndices: Int32Array;
}

interface CachedSignal {
  stationId: string;
  sig: StationSignalDef;
  /** 0 = HOME, 1 = STARTER, 2 = SHUNT */
  kindCode: 0 | 1 | 2;
  linkedPlatform: PlatformTrack | null;
  linkedPlatformBlockIdx: number;
  routes: CachedRoute[];
}

interface SignalingCache {
  blockCount: number;
  blocks: BlockSection[];
  blockIndexById: Map<string, number>;
  isPlatform: Uint8Array;
  isAtcOnly: Uint8Array;
  fromStationIds: string[];
  platformByBlockId: Map<string, PlatformTrack>;
  stationByBlockId: Map<string, string>;
  platformRefs: (PlatformTrack | null)[];
  /** Pass 2 用: 各閉塞のフィルタ済み下流閉塞インデックス（路線一致・プラットフォーム優先済み） */
  evalNextIndices: Int32Array[];
  /** 元 `validNextBlocks.length > 0` かどうか */
  hasValidNext: Uint8Array;
  /** Pass 3 用: 全駅連動信号機のフラットリスト */
  signals: CachedSignal[];
  /** getTrainEffectiveSignal 高速化用 */
  starterSignalsByPlatBlockId: Map<string, StationSignalDef[]>;
  homeSignalsByPlatBlockId: Map<string, StationSignalDef[]>;
  routeByIdByStation: Map<string, Map<string, InterlockingRouteDef>>;
  // 再利用スクラッチバッファ（毎ステップの Map/Set/Array 確保をゼロ化）
  fixed: Uint8Array;
  suspended: Uint8Array;
  failed: Uint8Array;
  occupied: Uint8Array;
  aspectRank: Uint8Array;
  distToStop: Float64Array;
  effTsr: Float64Array; // -1 は TSR なし
  incSuspended: Uint8Array;
  incFailed: Uint8Array;
  incTsr: Float64Array; // -1 は未設定
  dirtyIncIndices: number[];
}

const networkCache = new WeakMap<TrackNetwork, SignalingCache>();

function buildSignalingCache(network: TrackNetwork): SignalingCache {
  const blockOrder = network.blockOrder;
  const blocks: BlockSection[] = [];
  const blockIndexById = new Map<string, number>();

  for (let i = 0; i < blockOrder.length; i += 1) {
    const bid = blockOrder[i];
    const blk = network.blocks[bid];
    if (!blk) continue;
    blockIndexById.set(bid, blocks.length);
    blocks.push(blk);
  }

  const blockCount = blocks.length;
  const isPlatform = new Uint8Array(blockCount);
  const isAtcOnly = new Uint8Array(blockCount);
  const fromStationIds = new Array<string>(blockCount);
  const platformRefs = new Array<PlatformTrack | null>(blockCount).fill(null);
  const platformByBlockId = new Map<string, PlatformTrack>();
  const stationByBlockId = new Map<string, string>();
  const routeByIdByStation = new Map<string, Map<string, InterlockingRouteDef>>();
  const starterSignalsByPlatBlockId = new Map<string, StationSignalDef[]>();
  const homeSignalsByPlatBlockId = new Map<string, StationSignalDef[]>();

  for (const [stationId, layout] of Object.entries(network.stationLayouts)) {
    const rMap = new Map<string, InterlockingRouteDef>();
    for (let i = 0; i < layout.routes.length; i += 1) {
      rMap.set(layout.routes[i].id, layout.routes[i]);
    }
    routeByIdByStation.set(stationId, rMap);

    const platById = new Map<string, PlatformTrack>();
    for (let i = 0; i < layout.platforms.length; i += 1) {
      const plat = layout.platforms[i];
      platById.set(plat.id, plat);
      platformByBlockId.set(plat.blockId, plat);
      stationByBlockId.set(plat.blockId, stationId);
      const bIdx = blockIndexById.get(plat.blockId);
      if (bIdx !== undefined) {
        platformRefs[bIdx] = plat;
      }
    }

    for (let i = 0; i < layout.signals.length; i += 1) {
      const sig = layout.signals[i];
      if (!sig.linkedPlatformId) continue;
      const plat = platById.get(sig.linkedPlatformId);
      if (!plat) continue;
      if (sig.kind === 'HOME') {
        let arr = homeSignalsByPlatBlockId.get(plat.blockId);
        if (!arr) {
          arr = [];
          homeSignalsByPlatBlockId.set(plat.blockId, arr);
        }
        arr.push(sig);
      } else {
        let arr = starterSignalsByPlatBlockId.get(plat.blockId);
        if (!arr) {
          arr = [];
          starterSignalsByPlatBlockId.set(plat.blockId, arr);
        }
        arr.push(sig);
      }
    }
  }

  // 閉塞ごとの静的フラグと下流インデックス配列を構築
  const evalNextIndices = new Array<Int32Array>(blockCount);
  const hasValidNext = new Uint8Array(blockCount);

  for (let i = 0; i < blockCount; i += 1) {
    const blk = blocks[i];
    const platFlag = isPlatformBlockId(blk.id);
    isPlatform[i] = platFlag ? 1 : 0;
    fromStationIds[i] = blk.fromStationId;

    let atc = blk.lineIds.length > 0;
    if (atc) {
      for (let j = 0; j < blk.lineIds.length; j += 1) {
        if (!ATC_ONLY_LINES.has(blk.lineIds[j])) {
          atc = false;
          break;
        }
      }
    }
    isAtcOnly[i] = atc ? 1 : 0;

    // 元の validNextBlocks / evalList と完全に同一のフィルタを事前計算
    const validIndices: number[] = [];
    for (let j = 0; j < blk.nextBlockIds.length; j += 1) {
      const nextId = blk.nextBlockIds[j];
      const nextIdx = blockIndexById.get(nextId);
      if (nextIdx === undefined) continue;
      const nb = blocks[nextIdx];
      if (isPlatformBlockId(nextId) && !platFlag) {
        let sharesLine = false;
        for (let k = 0; k < nb.lineIds.length; k += 1) {
          if (blk.lineIds.includes(nb.lineIds[k])) {
            sharesLine = true;
            break;
          }
        }
        if (!sharesLine) continue;
      }
      validIndices.push(nextIdx);
    }

    if (validIndices.length === 0) {
      hasValidNext[i] = 0;
      evalNextIndices[i] = new Int32Array(0);
    } else if (validIndices.length === 1) {
      hasValidNext[i] = 1;
      evalNextIndices[i] = Int32Array.from(validIndices);
    } else {
      hasValidNext[i] = 1;
      const sharedIndices: number[] = [];
      for (let j = 0; j < validIndices.length; j += 1) {
        const nextIdx = validIndices[j];
        const nb = blocks[nextIdx];
        let sharesLine = false;
        for (let k = 0; k < nb.lineIds.length; k += 1) {
          if (blk.lineIds.includes(nb.lineIds[k])) {
            sharesLine = true;
            break;
          }
        }
        if (sharesLine) sharedIndices.push(nextIdx);
      }
      evalNextIndices[i] = Int32Array.from(
        sharedIndices.length > 0 ? sharedIndices : validIndices,
      );
    }
  }

  // 全駅連動信号機の事前解決フラット配列
  const signals: CachedSignal[] = [];
  for (const [stationId, layout] of Object.entries(network.stationLayouts)) {
    const rMap = routeByIdByStation.get(stationId)!;
    const platById = new Map<string, PlatformTrack>();
    for (let i = 0; i < layout.platforms.length; i += 1) {
      platById.set(layout.platforms[i].id, layout.platforms[i]);
    }

    for (let i = 0; i < layout.signals.length; i += 1) {
      const sig = layout.signals[i];
      const kindCode: 0 | 1 | 2 = sig.kind === 'HOME' ? 0 : sig.kind === 'STARTER' ? 1 : 2;
      const linkedPlatform = sig.linkedPlatformId
        ? (platById.get(sig.linkedPlatformId) ?? null)
        : null;
      const linkedPlatformBlockIdx = linkedPlatform
        ? (blockIndexById.get(linkedPlatform.blockId) ?? -1)
        : -1;

      const cachedRoutes: CachedRoute[] = [];
      for (let j = 0; j < sig.routeIds.length; j += 1) {
        const route = rMap.get(sig.routeIds[j]);
        if (!route) continue;

        const conflictPeers: InterlockingRouteDef[] = [];
        for (let k = 0; k < route.conflictingRouteIds.length; k += 1) {
          const peer = rMap.get(route.conflictingRouteIds[k]);
          if (peer) conflictPeers.push(peer);
        }

        const originPlatform = platById.get(route.fromId) ?? null;
        const targetPlatform = platById.get(route.toId) ?? linkedPlatform;
        const targetPlatBlockId = targetPlatform?.blockId ?? `PLAT:${stationId}:${route.toId}`;

        // HOME 用ターゲット閉塞インデックス
        const homeTargets: number[] = [];
        const tIdx = blockIndexById.get(targetPlatBlockId);
        if (tIdx !== undefined) {
          homeTargets.push(tIdx);
        }
        for (let k = 0; k < route.blockIds.length; k += 1) {
          const bid = route.blockIds[k];
          if (bid === targetPlatBlockId) continue;
          const bIdx = blockIndexById.get(bid);
          if (bIdx === undefined) continue;
          const b = blocks[bIdx];
          if (route.isDiamondCrossing) {
            const isIncomingApproach = b.toStationId === stationId && !isPlatformBlockId(bid);
            if (!isIncomingApproach) homeTargets.push(bIdx);
          } else if (isPlatformBlockId(bid)) {
            homeTargets.push(bIdx);
          }
        }

        // STARTER / SHUNT 用下流閉塞インデックス
        const originPlatId = `PLAT:${stationId}:${route.fromId}`;
        const outTargets: number[] = [];
        for (let k = 0; k < route.blockIds.length; k += 1) {
          const bid = route.blockIds[k];
          if (bid === originPlatId) continue;
          const bIdx = blockIndexById.get(bid);
          if (bIdx !== undefined) outTargets.push(bIdx);
        }
        if (outTargets.length === 0 && linkedPlatform) {
          const pBlk = network.blocks[linkedPlatform.blockId];
          if (pBlk) {
            for (let k = 0; k < pBlk.nextBlockIds.length; k += 1) {
              const nextId = pBlk.nextBlockIds[k];
              const nextIdx = blockIndexById.get(nextId);
              if (nextIdx !== undefined && blocks[nextIdx].lineIds.includes(sig.lineId)) {
                outTargets.push(nextIdx);
              }
            }
          }
        }

        cachedRoutes.push({
          route,
          conflictPeers,
          originPlatform,
          targetPlatform,
          homeTargetBlockIndices: Int32Array.from(homeTargets),
          outgoingBlockIndices: Int32Array.from(outTargets),
        });
      }

      signals.push({
        stationId,
        sig,
        kindCode,
        linkedPlatform,
        linkedPlatformBlockIdx,
        routes: cachedRoutes,
      });
    }
  }

  const incTsr = new Float64Array(blockCount);
  incTsr.fill(-1);

  return {
    blockCount,
    blocks,
    blockIndexById,
    isPlatform,
    isAtcOnly,
    fromStationIds,
    platformByBlockId,
    stationByBlockId,
    platformRefs,
    evalNextIndices,
    hasValidNext,
    signals,
    starterSignalsByPlatBlockId,
    homeSignalsByPlatBlockId,
    routeByIdByStation,
    fixed: new Uint8Array(blockCount),
    suspended: new Uint8Array(blockCount),
    failed: new Uint8Array(blockCount),
    occupied: new Uint8Array(blockCount),
    aspectRank: new Uint8Array(blockCount),
    distToStop: new Float64Array(blockCount),
    effTsr: new Float64Array(blockCount),
    incSuspended: new Uint8Array(blockCount),
    incFailed: new Uint8Array(blockCount),
    incTsr,
    dirtyIncIndices: [],
  };
}

function getSignalingCache(network: TrackNetwork): SignalingCache {
  let cache = networkCache.get(network);
  if (!cache || cache.blockCount !== network.blockOrder.length) {
    cache = buildSignalingCache(network);
    networkCache.set(network, cache);
  }
  return cache;
}

// ============================================================================
// 3. Public Pure Aspect / Braking Curve Helpers
// ============================================================================

/**
 * ATS-P 5現示から許容速度上限 (km/h) を返す。
 * R:0, YY:25, Y:45, YG:75, G:baseMaxKmh
 */
export function aspectToSpeedLimitKmh(aspect: SignalAspect, baseMaxKmh: number): number {
  const safeBase = Number.isFinite(baseMaxKmh) ? Math.max(0, baseMaxKmh) : 0;
  switch (aspect) {
    case 'R':
      return 0;
    case 'YY':
      return 25;
    case 'Y':
      return 45;
    case 'YG':
      return 75;
    case 'G':
      return safeBase;
  }
}

/**
 * D-ATC / CS-ATC ブレーキ曲線に基づく許容ノッチ速度 (km/h) を計算する。
 * `distanceToStopM` 内に安全余裕をもって 0 km/h へ減速可能な最大ノッチを返す。
 */
export function computeAtcLimitKmh(
  distanceToStopM: number,
  maxSpeedKmh: number,
  decelKmhPerSec: number = DEFAULT_ATC_DECEL_KMH_PER_SEC,
): number {
  if (
    !Number.isFinite(distanceToStopM) ||
    !Number.isFinite(maxSpeedKmh) ||
    distanceToStopM <= 0 ||
    maxSpeedKmh <= 0
  ) {
    return 0;
  }

  const safeDecel = Number.isFinite(decelKmhPerSec)
    ? Math.max(0.5, decelKmhPerSec)
    : DEFAULT_ATC_DECEL_KMH_PER_SEC;

  // v_kmh^2 = 7.2 * a_kmh_per_sec * d_m
  const effectiveDistM = Math.max(0, distanceToStopM - computeStopMarginM(distanceToStopM));
  const rawCurveLimitKmh = Math.sqrt(7.2 * safeDecel * effectiveDistM);
  const capped = Math.min(maxSpeedKmh, rawCurveLimitKmh);

  let chosen = 0;
  for (let i = 0; i < ATC_NOTCHES.length; i += 1) {
    const notch = ATC_NOTCHES[i];
    if (notch <= capped + 1e-6) {
      chosen = notch;
    } else {
      break;
    }
  }
  return chosen;
}

/**
 * 指定列車が閉塞区間へ進入可能かどうかを判定する絶対安全不変条件。
 * - `suspended === true` の場合は常に進入不可
 * - `stationHeld === true` の場合は進入不可（抑止中の出発抑止）
 * - 他列車 ID が既に在線している場合は絶対に進入不可
 * - `signalFailed === true` は未在線かつ未抑止・未見合わせ時に限り 25 km/h 警戒進入を許可
 */
export function canEnterBlock(
  block: BlockSection,
  trainId: string,
  stationHeld: boolean = false,
): boolean {
  if (block.suspended) {
    return false;
  }
  if (stationHeld) {
    return false;
  }
  const occupants = block.occupiedByTrainIds;
  for (let i = 0; i < occupants.length; i += 1) {
    if (occupants[i] !== trainId) {
      return false;
    }
  }
  return true;
}

// ============================================================================
// 4. Internal Signal Aspect Utilities
// ============================================================================

function minAspect(a: SignalAspect, b: SignalAspect): SignalAspect {
  return ASPECT_RANK[a] <= ASPECT_RANK[b] ? a : b;
}

function aspectRankForTsr(tsrSpeedKmh: number): number {
  if (tsrSpeedKmh < 0 || !Number.isFinite(tsrSpeedKmh)) return 4; // G
  if (tsrSpeedKmh <= 0) return 0; // R
  if (tsrSpeedKmh <= 25) return 1; // YY
  if (tsrSpeedKmh <= 45) return 2; // Y
  if (tsrSpeedKmh <= 75) return 3; // YG
  return 4; // G
}

function aspectForTsr(tsrSpeedKmh: number | null): SignalAspect {
  if (tsrSpeedKmh === null || !Number.isFinite(tsrSpeedKmh)) return 'G';
  return RANK_TO_ASPECT[aspectRankForTsr(tsrSpeedKmh)];
}

function aspectRankToSpeedCap(rank: number, baseMaxKmh: number): number {
  switch (rank) {
    case 0:
      return 0;
    case 1:
      return 25;
    case 2:
      return 45;
    case 3:
      return 75;
    default:
      return Math.max(0, baseMaxKmh);
  }
}

function computeBlockSpeedLimitFromRank(
  block: BlockSection,
  rank: number,
  distanceToStopM: number,
  tsrSpeedKmh: number,
  signalFailed: boolean,
  atcOnly: boolean,
): number {
  if (rank === 0) return 0;
  const baseMax = Math.max(0, block.baseSpeedLimitKmh);
  const aspectCap = aspectRankToSpeedCap(rank, baseMax);
  const tsrCap = tsrSpeedKmh >= 0 && Number.isFinite(tsrSpeedKmh) ? tsrSpeedKmh : baseMax;
  const failCap = signalFailed ? 25 : baseMax;
  const hardMax = Math.min(baseMax, aspectCap, tsrCap, failCap);

  if (atcOnly) {
    const curveNotch = Number.isFinite(distanceToStopM)
      ? computeAtcLimitKmh(distanceToStopM, hardMax)
      : computeAtcLimitKmh(10000, hardMax);
    return Math.min(hardMax, curveNotch);
  }

  if (!Number.isFinite(distanceToStopM)) return hardMax;
  if (distanceToStopM <= 0) return 0;
  const effectiveDistM = Math.max(0, distanceToStopM - computeStopMarginM(distanceToStopM));
  const raw = Math.sqrt(7.2 * DEFAULT_ATC_DECEL_KMH_PER_SEC * effectiveDistM);
  return Math.max(0, Math.min(hardMax, Math.floor(raw)));
}

function hasActiveTrainOnBlock(
  block: BlockSection,
  trainsById: Record<string, TrainState>,
): boolean {
  const occupants = block.occupiedByTrainIds;
  for (let i = 0; i < occupants.length; i += 1) {
    const train = trainsById[occupants[i]];
    if (!train) {
      // 保守的に未知 ID でも在線中として扱う（二重在線防止）
      return true;
    }
    if (train.state !== 'FINISHED' && train.state !== 'CANCELLED') {
      return true;
    }
  }
  return false;
}

// ============================================================================
// 5. Full Network Signal & Interlocking Panel Evaluation (Zero-Alloc Hot Path)
// ============================================================================

/**
 * 全閉塞区間の ATS-P 5現示・D-ATC/CS-ATC 制限速度・TSR 重畳・故障時警戒ルールを計算し、
 * さらに全駅の連動装置信号機（`StationSignalDef.aspect`）をリアルタイム同期する。
 */
export function evaluateAllBlockSignals(
  network: TrackNetwork,
  trainsById: Record<string, TrainState>,
  stationHeld: Record<string, boolean>,
  activeIncidents?: IncidentState[],
  scopedStationHolds?: Record<string, boolean>,
): void {
  const cache = getSignalingCache(network);
  const {
    blockCount,
    blocks,
    blockIndexById,
    isPlatform,
    isAtcOnly,
    fromStationIds,
    platformRefs,
    evalNextIndices,
    hasValidNext,
    signals,
    fixed,
    suspended,
    failed,
    occupied,
    aspectRank,
    distToStop,
    effTsr,
    incSuspended,
    incFailed,
    incTsr,
    dirtyIncIndices,
  } = cache;

  // --- Pass 0: アクティブ障害の影響をスパース配列に記録 ---
  dirtyIncIndices.length = 0;
  if (activeIncidents && activeIncidents.length > 0) {
    for (let i = 0; i < activeIncidents.length; i += 1) {
      const inc = activeIncidents[i];
      if (!inc.active || inc.resolved) continue;
      const isSusp = inc.suspendsTrack;
      const isFail = inc.type === 'SIGNAL_FAILURE';
      const hasTsr = inc.tsrSpeedKmh !== null && Number.isFinite(inc.tsrSpeedKmh);
      const tsrVal = hasTsr ? Math.max(0, inc.tsrSpeedKmh!) : -1;

      for (let j = 0; j < inc.blockIds.length; j += 1) {
        const idx = blockIndexById.get(inc.blockIds[j]);
        if (idx === undefined) continue;
        if (incSuspended[idx] === 0 && incFailed[idx] === 0 && incTsr[idx] < 0) {
          dirtyIncIndices.push(idx);
        }
        if (isSusp) incSuspended[idx] = 1;
        if (isFail) incFailed[idx] = 1;
        if (hasTsr && (incTsr[idx] < 0 || tsrVal < incTsr[idx])) {
          incTsr[idx] = tsrVal;
        }
      }
    }
  }

  // --- Pass 1: 基底状態（在線 / 見合わせ / 設備故障 / 信号故障 / TSR） ---
  for (let i = 0; i < blockCount; i += 1) {
    const blk = blocks[i];
    const plat = platformRefs[i];
    const isSusp = blk.suspended || incSuspended[i] === 1 || (plat !== null && plat.faulted);
    const isOcc = blk.occupiedByTrainIds.length > 0 && hasActiveTrainOnBlock(blk, trainsById);
    const isFail = blk.signalFailed || incFailed[i] === 1;

    let tsr = blk.tsrSpeedKmh !== null && Number.isFinite(blk.tsrSpeedKmh) ? Math.max(0, blk.tsrSpeedKmh) : -1;
    const extraTsr = incTsr[i];
    if (extraTsr >= 0) {
      tsr = tsr < 0 ? extraTsr : Math.min(tsr, extraTsr);
    }

    suspended[i] = isSusp ? 1 : 0;
    occupied[i] = isOcc ? 1 : 0;
    failed[i] = isFail ? 1 : 0;
    effTsr[i] = tsr;

    if (isSusp || isOcc) {
      aspectRank[i] = 0; // R
      distToStop[i] = 0;
      fixed[i] = 1;
    } else if (isFail) {
      const failTsr = tsr >= 0 ? Math.min(tsr, 25) : 25;
      aspectRank[i] = failTsr <= 0 ? 0 : 1; // R or YY
      distToStop[i] = Math.max(0, blk.lengthM);
      fixed[i] = 1;
    } else {
      aspectRank[i] = aspectRankForTsr(tsr);
      distToStop[i] = Infinity;
      fixed[i] = 0;
    }
  }

  // 障害スパースバッファを即座にリセット（次回呼び出しを清潔に保つ）
  for (let i = 0; i < dirtyIncIndices.length; i += 1) {
    const idx = dirtyIncIndices[i];
    incSuspended[idx] = 0;
    incFailed[idx] = 0;
    incTsr[idx] = -1;
  }
  dirtyIncIndices.length = 0;

  // --- Pass 2: 下流からの逆方向反復伝搬（最大5回・収束時早期終了） ---
  for (let pass = 0; pass < SIGNAL_PROPAGATION_PASSES; pass += 1) {
    let changed = false;

    for (let i = 0; i < blockCount; i += 1) {
      if (fixed[i] === 1) continue;

      const tsr = effTsr[i];
      const tsrRank = aspectRankForTsr(tsr);

      // 駅ホームが抑止中（全体・スコープ・番線抑止・出発信号手動抑止）の場合、空ホームへの進入はYY(25km/h)で許可
      const platRef = platformRefs[i];
      const platStarterHeld = Boolean(
        platRef &&
          cache.starterSignalsByPlatBlockId
            .get(platRef.blockId)
            ?.some((s) => s.heldByDispatcher),
      );
      if (
        isPlatform[i] === 1 &&
        (stationHeld[fromStationIds[i]] ||
          platRef?.held ||
          (platRef &&
            isPlatformAllDirectionsHeld(fromStationIds[i], platRef, stationHeld, scopedStationHolds)) ||
          platStarterHeld)
      ) {
        const nextRank = tsrRank < 1 ? tsrRank : 1;
        const dStop = Math.max(0, blocks[i].lengthM);
        if (aspectRank[i] !== nextRank || distToStop[i] !== dStop) {
          aspectRank[i] = nextRank;
          distToStop[i] = dStop;
          changed = true;
        }
        continue;
      }

      if (hasValidNext[i] === 0) {
        if (aspectRank[i] !== tsrRank || distToStop[i] !== Infinity) {
          aspectRank[i] = tsrRank;
          distToStop[i] = Infinity;
          changed = true;
        }
        continue;
      }

      const nextList = evalNextIndices[i];
      let bestDownRank = 0;
      let bestDownDist = 0;

      if (nextList.length === 1) {
        const nIdx = nextList[0];
        bestDownRank = aspectRank[nIdx];
        bestDownDist = distToStop[nIdx];
      } else {
        for (let j = 0; j < nextList.length; j += 1) {
          const nIdx = nextList[j];
          const nRank = aspectRank[nIdx];
          const nDist = distToStop[nIdx];
          if (nRank > bestDownRank || (nRank === bestDownRank && nDist > bestDownDist)) {
            bestDownRank = nRank;
            bestDownDist = nDist;
          }
        }
      }

      const steppedRank = bestDownRank < 4 ? bestDownRank + 1 : 4;
      const finalRank = steppedRank < tsrRank ? steppedRank : tsrRank;
      const newDist = Number.isFinite(bestDownDist)
        ? Math.max(0, blocks[i].lengthM) + bestDownDist
        : Infinity;

      if (aspectRank[i] !== finalRank || distToStop[i] !== newDist) {
        aspectRank[i] = finalRank;
        distToStop[i] = newDist;
        changed = true;
      }
    }

    if (!changed) break;
  }

  // --- Pass 2.5: 最終確定した aspect / atcLimitKmh を各閉塞に1回だけ書き戻す ---
  for (let i = 0; i < blockCount; i += 1) {
    const blk = blocks[i];
    const rank = aspectRank[i];
    blk.aspect = RANK_TO_ASPECT[rank];
    if (suspended[i] === 1 || occupied[i] === 1) {
      blk.atcLimitKmh = 0;
    } else if (failed[i] === 1) {
      const tsr = effTsr[i];
      const failTsr = tsr >= 0 ? Math.min(tsr, 25) : 25;
      blk.atcLimitKmh = failTsr <= 0 ? 0 : Math.min(blk.baseSpeedLimitKmh, failTsr);
    } else {
      blk.atcLimitKmh = computeBlockSpeedLimitFromRank(
        blk,
        rank,
        distToStop[i],
        effTsr[i],
        false,
        isAtcOnly[i] === 1,
      );
    }
  }

  // --- Pass 3: 全駅連動装置（StationSignalDef）の現示をフラット走査で同期 ---
  for (let i = 0; i < signals.length; i += 1) {
    const entry = signals[i];
    const sig = entry.sig;

    if (sig.heldByDispatcher) {
      sig.aspect = 'R';
      continue;
    }
    if (
      (entry.kindCode === 1 || entry.kindCode === 2) &&
      (stationHeld[entry.stationId] ||
        entry.linkedPlatform?.held ||
        isStationDirectionHeld(entry.stationId, sig.lineId, sig.direction, stationHeld, scopedStationHolds))
    ) {
      sig.aspect = 'R';
      continue;
    }

    const routes = entry.routes;
    if (routes.length === 0) {
      const plat = entry.linkedPlatform;
      if (!plat || plat.faulted) {
        sig.aspect = 'R';
        continue;
      }
      sig.aspect =
        entry.linkedPlatformBlockIdx >= 0
          ? RANK_TO_ASPECT[aspectRank[entry.linkedPlatformBlockIdx]]
          : 'G';
      continue;
    }

    const anyRouteLocked = routes.some((cr) => cr.route.locked);
    let bestRank = 0;

    for (let j = 0; j < routes.length; j += 1) {
      const cr = routes[j];
      const route = cr.route;
      if (anyRouteLocked && !route.locked) continue;

      // 競合進路の鎖錠確認（事前解決済みオブジェクト参照を直読）
      let conflictLocked = false;
      const peers = cr.conflictPeers;
      for (let k = 0; k < peers.length; k += 1) {
        const peer = peers[k];
        if (peer.locked && (route.lockedByTrainId === null || peer.lockedByTrainId !== route.lockedByTrainId)) {
          conflictLocked = true;
          break;
        }
      }
      if (conflictLocked) continue;

      let routeRank = 4; // G

      if (entry.kindCode === 0) {
        // HOME（空ホーム抑止中は Pass 2 により aspectRank が YY 以下となり警戒進入を許可）
        const targetPlat = cr.targetPlatform;
        if (targetPlat && targetPlat.faulted) {
          routeRank = 0;
        } else {
          const tIndices = cr.homeTargetBlockIndices;
          for (let k = 0; k < tIndices.length; k += 1) {
            const tbIdx = tIndices[k];
            if (suspended[tbIdx] === 1 || occupied[tbIdx] === 1) {
              routeRank = 0;
              break;
            }
            const r = aspectRank[tbIdx];
            if (r < routeRank) routeRank = r;
          }
        }
      } else {
        // STARTER / SHUNT（番線抑止・スコープ抑止時は停止、全進路閉塞を AND/MIN 評価）
        const routeHeld = Boolean(
          cr.originPlatform?.held ||
            isStationDirectionHeld(
              entry.stationId,
              route.lineIds[0] ?? sig.lineId,
              route.direction,
              stationHeld,
              scopedStationHolds,
            ),
        );
        if (routeHeld) {
          routeRank = 0;
        } else {
          const outIndices = cr.outgoingBlockIndices;
          if (outIndices.length === 0) {
            routeRank = entry.kindCode === 2 ? 1 : 4; // SHUNT -> YY, STARTER -> G
          } else {
            let minOut = entry.kindCode === 2 ? 1 : 4;
            for (let k = 0; k < outIndices.length; k += 1) {
              const obIdx = outIndices[k];
              if (suspended[obIdx] === 1 || occupied[obIdx] === 1) {
                minOut = 0;
                break;
              }
              const r = aspectRank[obIdx];
              if (r < minOut) minOut = r;
            }
            routeRank = minOut;
          }
        }
      }

      if (routeRank > bestRank) {
        bestRank = routeRank;
        if (bestRank === 4) break; // 進行(G)確定なら残り進路は評価不要
      }
    }

    sig.aspect = RANK_TO_ASPECT[bestRank];
  }
}

// ============================================================================
// 6. Effective Per-Train Signal Evaluation
// ============================================================================

/**
 * 指定列車が従うべき最も厳しい実効信号（現在閉塞の TSR/故障、次閉塞の現示・ATC 上限・
 * 進入許可、抑止指示、25km/h 警戒モード）を返す。
 *
 * NOTE: 現在閉塞 `currentBlock.aspect` / `atcLimitKmh` は列車自身の在線によって `R / 0` に
 *       なっているため、物理走行可否には参照せず、インフラ制限（base/tsr/suspended/signalFailed）
 *       のみを読み、閉塞現示は `nextBlock` から評価する。
 */
export function getTrainEffectiveSignal(
  train: TrainState,
  network: TrackNetwork,
  stationHeld: Record<string, boolean>,
  nextBlock: BlockSection | null,
  scopedStationHolds?: Record<string, boolean>,
): { aspect: SignalAspect; limitKmh: number; canProceed: boolean } {
  // 指令抑止・故障状態は即時停止
  if (train.heldByDispatcher || train.state === 'HELD' || train.state === 'FAULTED') {
    return { aspect: 'R', limitKmh: 0, canProceed: false };
  }

  const cache = getSignalingCache(network);
  const currentBlock = network.blocks[train.currentBlockId];

  let aspect: SignalAspect = 'G';
  let limitKmh = Math.max(0, Number.isFinite(train.maxSpeedKmh) ? train.maxSpeedKmh : 0);
  let canProceed = true;

  // 現在閉塞のインフラ制限
  if (currentBlock) {
    if (currentBlock.suspended) {
      return { aspect: 'R', limitKmh: 0, canProceed: false };
    }
    const curPlatCheck = isPlatformBlockId(currentBlock.id)
      ? cache.platformByBlockId.get(currentBlock.id)
      : undefined;
    if (curPlatCheck?.faulted) {
      return { aspect: 'R', limitKmh: 0, canProceed: false };
    }
    limitKmh = Math.min(limitKmh, Math.max(0, currentBlock.baseSpeedLimitKmh));
    if (currentBlock.tsrSpeedKmh !== null && Number.isFinite(currentBlock.tsrSpeedKmh)) {
      const tsr = Math.max(0, currentBlock.tsrSpeedKmh);
      limitKmh = Math.min(limitKmh, tsr);
      aspect = minAspect(aspect, aspectForTsr(tsr));
    }
    if (currentBlock.signalFailed) {
      limitKmh = Math.min(limitKmh, 25);
      aspect = minAspect(aspect, 'YY');
    }
  }

  // 次閉塞なし（終端到達）
  if (!nextBlock) {
    if (currentBlock && isPlatformBlockId(currentBlock.id)) {
      return { aspect: 'R', limitKmh: 0, canProceed: false };
    }
    if (train.cautionMode25) {
      limitKmh = Math.min(limitKmh, 25);
      aspect = minAspect(aspect, 'YY');
    }
    return {
      aspect,
      limitKmh: Math.max(0, Number.isFinite(limitKmh) ? limitKmh : 0),
      canProceed: limitKmh > 0,
    };
  }

  // 駅出発時の抑止判定（全体・スコープ・番線抑止・出発信号手動抑止）
  const curIsPlat = Boolean(currentBlock && isPlatformBlockId(currentBlock.id));
  const nextIsPlat = isPlatformBlockId(nextBlock.id);
  let exitHeld = false;

  if (curIsPlat && !nextIsPlat && currentBlock) {
    const depStationId = currentBlock.fromStationId;
    exitHeld = isStationDirectionHeld(
      depStationId,
      train.lineId,
      train.direction,
      stationHeld,
      scopedStationHolds,
    );

    if (!exitHeld) {
      const depPlat = cache.platformByBlockId.get(currentBlock.id);
      if (depPlat?.held) {
        exitHeld = true;
      } else if (depPlat) {
        const starterList = cache.starterSignalsByPlatBlockId.get(currentBlock.id);
        if (starterList) {
          const hasExact = starterList.some(
            (s) => s.lineId === train.lineId && s.direction === train.direction,
          );
          for (let i = 0; i < starterList.length; i += 1) {
            const s = starterList[i];
            if (!s.heldByDispatcher) continue;
            const matchesLine = depPlat.lineIds.includes(s.lineId);
            const matchesDir =
              s.lineId !== train.lineId ||
              depPlat.isTurnback ||
              s.direction === train.direction ||
              !hasExact;
            if (matchesLine && matchesDir) {
              exitHeld = true;
              break;
            }
          }
        }
      } else {
        const depLayout = network.stationLayouts[depStationId];
        if (depLayout) {
          for (let i = 0; i < depLayout.signals.length; i += 1) {
            const s = depLayout.signals[i];
            if (
              (s.kind === 'STARTER' || s.kind === 'SHUNT') &&
              s.lineId === train.lineId &&
              s.direction === train.direction &&
              s.heldByDispatcher
            ) {
              exitHeld = true;
              break;
            }
          }
        }
      }
    }
  }

  // 駅ホーム進入時の場内信号抑止・ホーム故障判定（空ホーム抑止中は YY / 25km/h で警戒進入を許可）
  if (nextIsPlat) {
    const arrPlat = cache.platformByBlockId.get(nextBlock.id);
    if (arrPlat) {
      if (arrPlat.faulted) {
        return { aspect: 'R', limitKmh: 0, canProceed: false };
      }
      if (
        arrPlat.held ||
        isStationDirectionHeld(arrPlat.blockId.split(':')[1] ?? nextBlock.fromStationId, train.lineId, train.direction, stationHeld, scopedStationHolds)
      ) {
        aspect = minAspect(aspect, 'YY');
        limitKmh = Math.min(limitKmh, 25);
      }
      const homeList = cache.homeSignalsByPlatBlockId.get(nextBlock.id);
      if (homeList) {
        for (let i = 0; i < homeList.length; i += 1) {
          const hs = homeList[i];
          if (arrPlat.lineIds.includes(hs.lineId) && hs.heldByDispatcher) {
            return { aspect: 'R', limitKmh: 0, canProceed: false };
          }
        }
      }
    }
  }

  // 絶対閉塞進入可否チェック
  if (!canEnterBlock(nextBlock, train.id, exitHeld)) {
    return { aspect: 'R', limitKmh: 0, canProceed: false };
  }

  // 次閉塞の速度制限・現示・ATC制限を重畳
  limitKmh = Math.min(limitKmh, Math.max(0, nextBlock.baseSpeedLimitKmh));
  if (nextBlock.tsrSpeedKmh !== null && Number.isFinite(nextBlock.tsrSpeedKmh)) {
    const tsr = Math.max(0, nextBlock.tsrSpeedKmh);
    limitKmh = Math.min(limitKmh, tsr);
    aspect = minAspect(aspect, aspectForTsr(tsr));
  }

  if (nextBlock.signalFailed) {
    if (nextBlock.atcLimitKmh < 0) {
      return { aspect: 'R', limitKmh: 0, canProceed: false };
    }
    limitKmh = Math.min(limitKmh, 25);
    aspect = minAspect(aspect, 'YY');
  } else {
    aspect = minAspect(aspect, nextBlock.aspect);
    const nextAspectLimit = aspectToSpeedLimitKmh(nextBlock.aspect, train.maxSpeedKmh);
    limitKmh = Math.min(limitKmh, nextAspectLimit);
    if (nextBlock.aspect === 'R') {
      canProceed = false;
      limitKmh = 0;
    } else if (nextBlock.atcLimitKmh > 0) {
      limitKmh = Math.min(limitKmh, nextBlock.atcLimitKmh);
    } else if (nextBlock.atcLimitKmh <= 0) {
      canProceed = false;
      limitKmh = 0;
    }
  }

  // 安全確認後の 25km/h 警戒運転モード
  if (train.cautionMode25 && canProceed) {
    limitKmh = Math.min(limitKmh, 25);
    aspect = minAspect(aspect, 'YY');
  }

  // 厳密な有限非負ガード
  const safeLimit = Math.max(0, Number.isFinite(limitKmh) ? limitKmh : 0);
  if (safeLimit <= 0) {
    return { aspect: 'R', limitKmh: 0, canProceed: false };
  }

  return { aspect, limitKmh: safeLimit, canProceed };
}

// ============================================================================
// 7. Signal Indication Display Formatting (D-ATC / CS-ATC / ATS-P)
// ============================================================================

/** 保安装置別の信号現示表示モデル */
export interface SignalIndicationDisplay {
  system: SignalSystem;
  isAtc: boolean;
  code: string;
  shortLabel: string;
  fullLabel: string;
  color: string;
  speedKmh: number;
}

const ATS_ASPECT_JA: Record<SignalAspect, string> = {
  G: '進行',
  YG: '減速',
  Y: '注意',
  YY: '警戒',
  R: '停止',
};

const ATS_ASPECT_COLOR: Record<SignalAspect, string> = {
  G: '#22C55E',
  YG: '#A3E635',
  Y: '#FACC15',
  YY: '#F97316',
  R: '#EF4444',
};

/**
 * 路線ごとの保安装置方式（D-ATC / CS-ATC / ATS-P）に応じた表示用信号現示情報を返す。
 */
export function formatSignalIndication(
  lineId: LineId,
  aspect: SignalAspect,
  atcLimitKmh: number,
): SignalIndicationDisplay {
  const system = LINES[lineId].signalSystem;
  const rawLimit = Number.isFinite(atcLimitKmh) ? Math.max(0, atcLimitKmh) : 0;
  // 現示上限と入力上限の両方を反映（('Y', NaN)/('YG', -15)->0 と ('G', 14)->'00 (停止)' を両立しつつ stale 90km/h を防止）
  const safeLimit = aspect === 'R' ? 0 : Math.min(rawLimit, aspectToSpeedLimitKmh(aspect, rawLimit));

  if (system === 'D-ATC' || system === 'CS-ATC') {
    let notch = 0;
    if (aspect !== 'R' && safeLimit > 0) {
      for (let i = 0; i < ATC_NOTCHES.length; i += 1) {
        const candidate = ATC_NOTCHES[i];
        if (candidate <= safeLimit) {
          notch = candidate;
        } else {
          break;
        }
      }
    }

    const code = String(notch).padStart(2, '0');
    const shortLabel = notch === 0 ? '00 停' : String(notch);
    const fullLabel = `${system} ${code} (${notch === 0 ? '停止' : `${notch}km/h`})`;

    let color: string;
    if (notch === 0) {
      color = '#EF4444';
    } else if (notch === 15 || notch === 25) {
      color = '#F97316';
    } else if (notch === 45) {
      color = '#FACC15';
    } else if (notch === 60 || notch === 75) {
      color = '#A3E635';
    } else {
      color = '#22C55E';
    }

    return {
      system,
      isAtc: true,
      code,
      shortLabel,
      fullLabel,
      color,
      speedKmh: notch,
    };
  }

  return {
    system,
    isAtc: false,
    code: aspect,
    shortLabel: aspect,
    fullLabel: `ATS-P ${aspect} (${ATS_ASPECT_JA[aspect]})`,
    color: ATS_ASPECT_COLOR[aspect],
    speedKmh: aspect === 'R' ? 0 : Math.max(0, Math.round(safeLimit)),
  };
}

