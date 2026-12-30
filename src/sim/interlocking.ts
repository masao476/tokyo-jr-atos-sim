/**
 * TOKYO ATOS-23 — Electronic Interlocking & PRC Route Controller (src/sim/interlocking.ts)
 *
 * 進路鎖錠・解錠、転轍機転換（競合チェック付き）、蛇窪信号場 JO/JS 平面交差優先制御
 * （FIFO / JO_PRIORITY / JS_PRIORITY）、PRC 自動進路設定（故障・在線番線のスマート回避）、
 * および手動進路設定・信号抑止鎖錠を純粋 TypeScript で実装する。
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  InterlockingRouteDef,
  JunctionPriorityMode,
  PlatformTrack,
  StationLayout,
  TrackNetwork,
  TrainState,
} from './types';
import { STATIONS } from './data/stations';
import { canEnterBlock } from './signaling';

// ============================================================================
// 1. Route Lookup & Conflict Detection
// ============================================================================

/**
 * 全駅レイアウトから指定 `routeId` を検索し、所属駅レイアウトと進路定義を返す。
 */
export function findRouteById(
  network: TrackNetwork,
  routeId: string,
): { layout: StationLayout; route: InterlockingRouteDef } | null {
  for (const layout of Object.values(network.stationLayouts)) {
    const route = layout.routes.find((r) => r.id === routeId);
    if (route) {
      return { layout, route };
    }
  }
  return null;
}

/**
 * 指定進路が他列車によって鎖錠された競合進路・転轍機・番線在線と衝突するかを判定する。
 * 任意の4番目の引数 `network` が渡された場合は進路上の全駅間閉塞の在線・見合わせも厳密検証する。
 */
export function isRouteConflicting(
  layout: StationLayout,
  routeId: string,
  requesterTrainId: string,
  network?: TrackNetwork,
): boolean {
  const route = layout.routes.find((r) => r.id === routeId);
  if (!route) return true;

  // 自進路が他列車により鎖錠中
  if (route.locked && route.lockedByTrainId !== null && route.lockedByTrainId !== requesterTrainId) {
    return true;
  }

  // 明示的・自動導出された競合進路の鎖錠確認（蛇窪平面交差・渡り線含む）
  for (const conflictId of route.conflictingRouteIds) {
    const peer = layout.routes.find((r) => r.id === conflictId);
    if (peer && peer.locked && peer.lockedByTrainId !== null && peer.lockedByTrainId !== requesterTrainId) {
      return true;
    }
  }

  // 転轍機の反対開通鎖錠確認
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout || !turnout.locked || turnout.lockedByRouteId === null) continue;
    if (turnout.lockedByRouteId === route.id) continue;
    const ownerRoute = layout.routes.find((r) => r.id === turnout.lockedByRouteId);
    const ownerTrainId = ownerRoute?.lockedByTrainId ?? null;
    if (ownerTrainId !== requesterTrainId && turnout.position !== req.position) {
      return true;
    }
  }

  // 進路が使用する番線軌道回路の故障・他列車在線・他列車鎖錠確認
  for (const plat of layout.platforms) {
    const usedByRoute = route.blockIds.includes(plat.blockId) || plat.id === route.toId;
    if (!usedByRoute) continue;

    if (plat.faulted) {
      return true;
    }
    if (plat.occupiedByTrainId !== null && plat.occupiedByTrainId !== requesterTrainId) {
      return true;
    }
    if (plat.lockedRouteId !== null && plat.lockedRouteId !== route.id) {
      const lockOwner = layout.routes.find((r) => r.id === plat.lockedRouteId);
      if (
        lockOwner &&
        lockOwner.locked &&
        lockOwner.lockedByTrainId !== null &&
        lockOwner.lockedByTrainId !== requesterTrainId
      ) {
        return true;
      }
    }
  }

  // ネットワーク全体の軌道回路在線・見合わせ確認（渡された場合）
  if (network) {
    for (const bid of route.blockIds) {
      const blk = network.blocks[bid];
      if (!blk) continue;
      if (!canEnterBlock(blk, requesterTrainId, false)) {
        return true;
      }
    }
  }

  return false;
}

// ============================================================================
// 2. Route Request / Locking / Release
// ============================================================================

/**
 * 指定進路の安全条件をすべて検証し、問題なければ転轍機転換・進路鎖錠・番線鎖錠を一括実行する。
 * 競合・抑止・故障時は詳細な日本語エラー理由とエラーコードを返す。
 */
export function requestRoute(
  network: TrackNetwork,
  stationId: string,
  routeId: string,
  trainId: string,
): { ok: boolean; reason?: string; code?: string } {
  const layout = network.stationLayouts[stationId];
  if (!layout) {
    return {
      ok: false,
      code: 'STATION_NOT_FOUND',
      reason: `指定駅 (${stationId}) の連動データが見つかりません。`,
    };
  }

  const route = layout.routes.find((r) => r.id === routeId);
  if (!route) {
    return {
      ok: false,
      code: 'ROUTE_NOT_FOUND',
      reason: `進路 (${routeId}) は ${layout.nameJa} 駅に存在しません。`,
    };
  }

  // 同一列車による既に鎖錠済みの進路は冪等成功
  if (route.locked && route.lockedByTrainId === trainId) {
    return { ok: true };
  }

  // 信号機抑止チェック
  const sig = layout.signals.find((s) => s.id === route.signalId);
  if (sig?.heldByDispatcher) {
    return {
      ok: false,
      code: 'SIGNAL_HELD',
      reason: `${layout.nameJa} ${sig.label} は指令により停止鎖錠（抑止）されています。`,
    };
  }

  // 進路上閉塞区間の見合わせ・他列車在線チェック
  for (const bid of route.blockIds) {
    const blk = network.blocks[bid];
    if (!blk) continue;
    if (blk.suspended) {
      return {
        ok: false,
        code: 'BLOCK_SUSPENDED',
        reason: `進路上の閉塞区間 (${bid}) は運転見合わせ中です。`,
      };
    }
    const otherTrainId = blk.occupiedByTrainIds.find((id) => id !== trainId);
    if (otherTrainId !== undefined) {
      return {
        ok: false,
        code: 'BLOCK_OCCUPIED',
        reason: `進路上の軌道回路 (${bid}) が他列車 (${otherTrainId}) 在線中です。`,
      };
    }
  }

  // 対象番線の故障・抑止・他列車在線チェック
  for (const plat of layout.platforms) {
    const usedByRoute = route.blockIds.includes(plat.blockId) || plat.id === route.toId;
    if (!usedByRoute) continue;

    if (plat.faulted) {
      return {
        ok: false,
        code: 'PLATFORM_FAULTED',
        reason: `${layout.nameJa} ${plat.label} は設備障害のため使用できません。`,
      };
    }
    if (plat.held) {
      return {
        ok: false,
        code: 'PLATFORM_HELD',
        reason: `${layout.nameJa} ${plat.label} は抑止設定中です。`,
      };
    }
    if (plat.occupiedByTrainId !== null && plat.occupiedByTrainId !== trainId) {
      return {
        ok: false,
        code: 'PLATFORM_OCCUPIED',
        reason: `${layout.nameJa} ${plat.label} は他列車 (${plat.occupiedByTrainId}) が占有中です。`,
      };
    }
  }

  // 競合進路の詳細理由チェック
  if (route.locked && route.lockedByTrainId !== null && route.lockedByTrainId !== trainId) {
    return {
      ok: false,
      code: 'ROUTE_ALREADY_LOCKED',
      reason: `進路「${route.label}」は他列車 (${route.lockedByTrainId}) により鎖錠中です。`,
    };
  }

  for (const conflictId of route.conflictingRouteIds) {
    const peer = layout.routes.find((r) => r.id === conflictId);
    if (peer && peer.locked && peer.lockedByTrainId !== null && peer.lockedByTrainId !== trainId) {
      const code = route.isDiamondCrossing && peer.isDiamondCrossing ? 'DIAMOND_CONFLICT' : 'ROUTE_CONFLICT';
      const prefix = code === 'DIAMOND_CONFLICT' ? '平面交差支障' : '支障進路鎖錠';
      return {
        ok: false,
        code,
        reason: `${prefix}：${peer.label} が他列車 (${peer.lockedByTrainId}) により鎖錠中です。`,
      };
    }
  }

  // 転轍機鎖錠チェック
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout) continue;
    if (turnout.locked && turnout.lockedByRouteId !== null && turnout.lockedByRouteId !== route.id) {
      const ownerRoute = layout.routes.find((r) => r.id === turnout.lockedByRouteId);
      const ownerTrainId = ownerRoute?.lockedByTrainId ?? null;
      if (ownerTrainId !== trainId && turnout.position !== req.position) {
        return {
          ok: false,
          code: 'TURNOUT_LOCKED',
          reason: `転轍機「${turnout.label}」は進路 (${ownerRoute?.label ?? turnout.lockedByRouteId}) により鎖錠中です。`,
        };
      }
    }
  }

  // 最終包括競合ガード
  if (isRouteConflicting(layout, routeId, trainId, network)) {
    return {
      ok: false,
      code: 'INTERLOCKING_REJECTED',
      reason: `連動条件未充足のため ${layout.nameJa} 進路「${route.label}」を設定できません。`,
    };
  }

  // --- 原子的に転轍機転換・進路鎖錠・番線鎖錠を確定 ---
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout) continue;
    turnout.position = req.position;
    turnout.locked = true;
    turnout.lockedByRouteId = route.id;
  }

  route.locked = true;
  route.lockedByTrainId = trainId;

  for (const plat of layout.platforms) {
    const isDirectEndpoint = plat.id === route.toId || plat.id === route.fromId;
    const isInBlocks = route.blockIds.includes(plat.blockId);
    if (isDirectEndpoint || (isInBlocks && plat.lockedRouteId === null)) {
      plat.lockedRouteId = route.id;
    }
  }

  return { ok: true };
}

/**
 * 指定進路を解錠する。転轍機は他の鎖錠中進路で使用されていない場合のみ解錠する。
 */
export function releaseRoute(
  network: TrackNetwork,
  stationId: string,
  routeId: string,
  trainId?: string,
): void {
  const layout = network.stationLayouts[stationId];
  if (!layout) return;

  const route = layout.routes.find((r) => r.id === routeId);
  if (!route) return;

  if (trainId !== undefined && route.lockedByTrainId !== null && route.lockedByTrainId !== trainId) {
    return;
  }

  route.locked = false;
  route.lockedByTrainId = null;

  // 転轍機を他鎖錠進路が共有していなければ解錠
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout) continue;

    const otherOwner = layout.routes.find(
      (r) => r.locked && r.id !== route.id && r.turnoutSettings.some((ts) => ts.turnoutId === turnout.id),
    );
    if (otherOwner) {
      turnout.locked = true;
      turnout.lockedByRouteId = otherOwner.id;
    } else {
      turnout.locked = false;
      turnout.lockedByRouteId = null;
    }
  }

  // 番線の lockedRouteId を更新またはクリア
  for (const plat of layout.platforms) {
    if (plat.lockedRouteId !== route.id) continue;
    const directPeer = layout.routes.find(
      (r) => r.locked && r.id !== route.id && (r.toId === plat.id || r.fromId === plat.id),
    );
    const blockPeer =
      directPeer ??
      layout.routes.find((r) => r.locked && r.id !== route.id && r.blockIds.includes(plat.blockId));
    plat.lockedRouteId = blockPeer?.id ?? null;
  }
}

/**
 * 指定列車が全駅で保持しているすべての鎖錠進路を一括解錠する（終了・運休・折り返し時）。
 */
export function releaseAllRoutesForTrain(network: TrackNetwork, trainId: string): void {
  for (const [stationId, layout] of Object.entries(network.stationLayouts)) {
    const ownedRouteIds = layout.routes
      .filter((r) => r.locked && r.lockedByTrainId === trainId)
      .map((r) => r.id);
    for (const rid of ownedRouteIds) {
      releaseRoute(network, stationId, rid, trainId);
    }

    // 念のため解錠済み進路へのダングリング参照を掃除
    const activeIds = new Set(layout.routes.filter((r) => r.locked).map((r) => r.id));
    for (const plat of layout.platforms) {
      if (plat.lockedRouteId !== null && !activeIds.has(plat.lockedRouteId)) {
        plat.lockedRouteId = null;
      }
    }
  }
}

// ============================================================================
// 3. Manual Signal Hold & Junction Priority
// ============================================================================

/**
 * 駅連動信号機の手動停止抑止（赤固定鎖錠）を切替・設定する。
 */
export function toggleSignalHold(
  network: TrackNetwork,
  stationId: string,
  signalId: string,
  hold?: boolean,
): { ok: boolean; held: boolean; message: string } {
  const layout = network.stationLayouts[stationId];
  if (!layout) {
    return {
      ok: false,
      held: false,
      message: `指定駅 (${stationId}) が見つかりません。`,
    };
  }

  const sig = layout.signals.find((s) => s.id === signalId);
  if (!sig) {
    return {
      ok: false,
      held: false,
      message: `${layout.nameJa} 駅に信号機 (${signalId}) が見つかりません。`,
    };
  }

  const nextHeld = hold !== undefined ? hold : !sig.heldByDispatcher;
  sig.heldByDispatcher = nextHeld;
  if (nextHeld) {
    sig.aspect = 'R';
  }

  return {
    ok: true,
    held: nextHeld,
    message: nextHeld
      ? `${layout.nameJa} ${sig.label} を手動抑止（停止現示鎖錠）しました。`
      : `${layout.nameJa} ${sig.label} の手動抑止を解除しました。`,
  };
}

/**
 * 信号場・分岐点（主に蛇窪信号場 `hebikubo-jn`）の優先制御モードを変更する。
 */
export function setJunctionPriority(
  network: TrackNetwork,
  junctionId: string,
  mode: JunctionPriorityMode,
): { ok: boolean; message: string } {
  if (!STATIONS[junctionId] && !(junctionId in network.junctionPriority)) {
    return {
      ok: false,
      message: `指定された信号場 (${junctionId}) が存在しません。`,
    };
  }

  network.junctionPriority[junctionId] = mode;
  const label =
    mode === 'JO_PRIORITY'
      ? '横須賀線 (JO) 優先'
      : mode === 'JS_PRIORITY'
        ? '湘南新宿ライン (JS) 優先'
        : '先着順 (FIFO)';
  const jName = STATIONS[junctionId]?.nameJa ?? junctionId;

  return {
    ok: true,
    message: `${jName} の平面交差優先制御を「${label}」に設定しました。`,
  };
}

/**
 * 蛇窪信号場における2列車競合時の優先列車を返す。
 * `network.junctionPriority['hebikubo-jn']` の設定（FIFO / JO_PRIORITY / JS_PRIORITY）に従う。
 */
export function resolveHebikuboPriority(
  network: TrackNetwork,
  trainA: TrainState,
  trainB: TrainState,
): TrainState {
  const mode: JunctionPriorityMode = network.junctionPriority['hebikubo-jn'] ?? 'FIFO';

  if (mode === 'JO_PRIORITY') {
    if (trainA.lineId === 'JO' && trainB.lineId !== 'JO') return trainA;
    if (trainB.lineId === 'JO' && trainA.lineId !== 'JO') return trainB;
  } else if (mode === 'JS_PRIORITY') {
    if (trainA.lineId === 'JS' && trainB.lineId !== 'JS') return trainA;
    if (trainB.lineId === 'JS' && trainA.lineId !== 'JS') return trainB;
  }

  // FIFO または同一路線同士のタイブレーク:
  // 1. 既に信号場構内閉塞に進入済みの列車を最優先
  const inA = trainA.currentBlockId.startsWith('PLAT:hebikubo-jn:');
  const inB = trainB.currentBlockId.startsWith('PLAT:hebikubo-jn:');
  if (inA !== inB) return inA ? trainA : trainB;

  // 2. 既に信号待ち（先着停止）している列車を優先
  const waitA = trainA.state === 'WAITING_SIGNAL';
  const waitB = trainB.state === 'WAITING_SIGNAL';
  if (waitA !== waitB) return waitA ? trainA : trainB;

  // 3. 閉塞進行位置がより信号場に近い（先着）列車を優先
  const blkA = network.blocks[trainA.currentBlockId];
  const blkB = network.blocks[trainB.currentBlockId];
  const progA = blkA ? blkA.orderIndex + trainA.blockProgressM / Math.max(1, blkA.lengthM) : 0;
  const progB = blkB ? blkB.orderIndex + trainB.blockProgressM / Math.max(1, blkB.lengthM) : 0;
  if (Math.abs(progA - progB) > 0.01) {
    return progA > progB ? trainA : trainB;
  }

  // 4. 遅延が大きい列車 → ID 昇順で完全決定論的タイブレーク
  if (trainA.delaySec !== trainB.delaySec) {
    return trainA.delaySec > trainB.delaySec ? trainA : trainB;
  }
  return trainA.id.localeCompare(trainB.id) <= 0 ? trainA : trainB;
}

// ============================================================================
// 4. PRC Smart Platform Selection & Auto Route Setting
// ============================================================================

function isPlatformFreeForTrain(
  layout: StationLayout,
  network: TrackNetwork,
  plat: PlatformTrack,
  train: TrainState,
): boolean {
  if (plat.faulted || plat.held) return false;
  if (plat.occupiedByTrainId !== null && plat.occupiedByTrainId !== train.id) return false;

  const blk = network.blocks[plat.blockId];
  if (blk && !canEnterBlock(blk, train.id, false)) {
    return false;
  }

  if (plat.lockedRouteId !== null) {
    const owner = layout.routes.find((r) => r.id === plat.lockedRouteId);
    if (
      owner &&
      owner.locked &&
      owner.lockedByTrainId !== null &&
      owner.lockedByTrainId !== train.id
    ) {
      return false;
    }
  }

  return true;
}

function isPlatformGraphConnected(
  network: TrackNetwork,
  plat: PlatformTrack,
  train: TrainState,
): boolean {
  const curBlk = network.blocks[train.currentBlockId];
  if (!curBlk || curBlk.id.startsWith('PLAT:')) return true;
  if (curBlk.toStationId !== network.blocks[plat.blockId]?.fromStationId) return true;
  // 直前閉塞から直接この番線へリンクされているかを検証（新宿EXP5/6や御茶ノ水の誤線進入を防止）
  return curBlk.nextBlockIds.includes(plat.blockId);
}

function scoreCandidatePlatform(
  layout: StationLayout,
  network: TrackNetwork,
  plat: PlatformTrack,
  train: TrainState,
  stationId: string,
  preferredPlatformId?: string | null,
): number {
  let score = 0;

  if (preferredPlatformId && plat.id === preferredPlatformId) score += 1000;
  if (train.assignedPlatformId === plat.id && isPlatformGraphConnected(network, plat, train)) {
    score += 400;
  }
  if (isPlatformGraphConnected(network, plat, train)) score += 300;
  if (plat.directions.includes(train.direction)) score += 180;

  const wantsTurnback = train.turnbackPending || train.shortTurnStationId === stationId;
  if (wantsTurnback) {
    score += plat.isTurnback ? 120 : -80;
  } else {
    score += plat.isThroughTrack ? 90 : -40;
  }

  // 基地連絡専用番線（非通過）は通常営業列車では避け、他番線障害時のみフォールバック
  if (plat.isDepotLink && !plat.isThroughTrack) {
    score -= 150;
  }

  // 特急専用番線（新宿 EXP_5/6）の適正優先
  const isExpPlat = plat.id.startsWith('EXP_');
  if (train.trainType === 'LIMITED_EXPRESS') {
    score += isExpPlat ? 110 : 0;
  } else if (isExpPlat) {
    score -= 110;
  }

  if (plat.lengthM >= train.lengthM) {
    score += 40;
  }

  const blk = network.blocks[plat.blockId];
  if (blk && !blk.signalFailed) {
    score += 30;
  }

  const homeSig = layout.signals.find(
    (s) => s.kind === 'HOME' && s.linkedPlatformId === plat.id && s.lineId === train.lineId,
  );
  if (homeSig?.heldByDispatcher) {
    score -= 500;
  }

  return score;
}

function getRankedCompatiblePlatforms(
  network: TrackNetwork,
  stationId: string,
  train: TrainState,
  preferredPlatformId?: string | null,
): PlatformTrack[] {
  const layout = network.stationLayouts[stationId];
  if (!layout) return [];

  const curBlk = network.blocks[train.currentBlockId];
  const checkDirectEdge = Boolean(
    curBlk && !curBlk.id.startsWith('PLAT:') && curBlk.toStationId === stationId && curBlk.nextBlockIds.length > 0,
  );

  // 1次候補: 路線一致 + 方向一致 + 空き（直前閉塞の配線グラフ接続ありを優先）
  const strict = layout.platforms.filter(
    (p) =>
      p.lineIds.includes(train.lineId) &&
      p.directions.includes(train.direction) &&
      isPlatformFreeForTrain(layout, network, p, train) &&
      (!checkDirectEdge || curBlk.nextBlockIds.includes(p.blockId)),
  );

  // 2次候補: 路線一致 + 折り返し可（方向不一致の代替番線回避）または直結未判定の空き番線
  const fallback =
    strict.length > 0
      ? strict
      : layout.platforms.filter(
          (p) =>
            p.lineIds.includes(train.lineId) &&
            isPlatformFreeForTrain(layout, network, p, train) &&
            (p.isTurnback || p.directions.includes(train.direction)),
        );

  const pool =
    fallback.length > 0
      ? fallback
      : layout.platforms.filter(
          (p) => p.lineIds.includes(train.lineId) && isPlatformFreeForTrain(layout, network, p, train),
        );

  return [...pool].sort((a, b) => {
    const scoreDiff =
      scoreCandidatePlatform(layout, network, b, train, stationId, preferredPlatformId) -
      scoreCandidatePlatform(layout, network, a, train, stationId, preferredPlatformId);
    if (scoreDiff !== 0) return scoreDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * PRC 番線自動選定ロジック。
 * 指定 `preferredPlatformId` が適合・空き・正常なら最優先で返し、
 * 故障・抑止・他列車占有・鎖錠競合時は同路線の他の適合空き番線へ自動退避する。
 */
export function selectBestPlatformForTrain(
  network: TrackNetwork,
  stationId: string,
  train: TrainState,
  preferredPlatformId?: string | null,
): PlatformTrack | null {
  const layout = network.stationLayouts[stationId];
  if (!layout) return null;

  if (preferredPlatformId) {
    const pref = layout.platforms.find((p) => p.id === preferredPlatformId);
    if (
      pref &&
      pref.lineIds.includes(train.lineId) &&
      (pref.directions.includes(train.direction) || pref.isTurnback) &&
      isPlatformFreeForTrain(layout, network, pref, train) &&
      isPlatformGraphConnected(network, pref, train)
    ) {
      return pref;
    }
  }

  const ranked = getRankedCompatiblePlatforms(network, stationId, train, preferredPlatformId);
  return ranked[0] ?? null;
}

/**
 * 蛇窪信号場で優先設定（JO_PRIORITY / JS_PRIORITY）が有効な場合、
 * 排他的接近閉塞（品川→蛇窪=JO専用 / 大崎→蛇窪=JS専用）に対向優先列車が在線中であれば譲る。
 */
function shouldYieldAtHebikubo(
  network: TrackNetwork,
  layout: StationLayout,
  train: TrainState,
): string | null {
  const mode: JunctionPriorityMode = network.junctionPriority['hebikubo-jn'] ?? 'FIFO';
  if (mode === 'FIFO') return null;

  if (mode === 'JO_PRIORITY' && train.lineId === 'JS' && train.direction === 'DOWN') {
    const joApproachRoute = layout.routes.find((r) => r.id === 'R_JO_DN');
    if (joApproachRoute) {
      for (const bid of joApproachRoute.blockIds) {
        const blk = network.blocks[bid];
        if (!blk || blk.suspended || blk.id.startsWith('PLAT:')) continue;
        // JO 専用接近閉塞（shinagawa->hebikubo-jn）に JO 列車がいる場合のみ確実に譲る
        if (blk.fromStationId === 'shinagawa' && blk.occupiedByTrainIds.length > 0) {
          return '蛇窪信号場：横須賀線 (JO) 優先制御により待機中';
        }
      }
    }
  }

  if (mode === 'JS_PRIORITY' && train.lineId === 'JO' && train.direction === 'DOWN') {
    const jsApproachRoute = layout.routes.find((r) => r.id === 'R_JS_DN');
    if (jsApproachRoute) {
      for (const bid of jsApproachRoute.blockIds) {
        const blk = network.blocks[bid];
        if (!blk || blk.suspended || blk.id.startsWith('PLAT:')) continue;
        // JS 専用接近閉塞（osaki->hebikubo-jn）に JS 列車がいる場合のみ確実に譲る
        if (blk.fromStationId === 'osaki' && blk.occupiedByTrainIds.length > 0) {
          return '蛇窪信号場：湘南新宿ライン (JS) 優先制御により待機中';
        }
      }
    }
  }

  return null;
}

/**
 * PRC（進路制御装置）による自動進路設定。
 * - `APPROACH`: 優先番線または空いている適合番線を選定し、場内進路を自動鎖錠（蛇窪優先制御対応）
 * - `DEPART`: 在線中番線の出発進路を自動鎖錠
 */
export function autoSetStationRoutePRC(
  network: TrackNetwork,
  stationId: string,
  train: TrainState,
  kind: 'APPROACH' | 'DEPART',
  preferredPlatformId?: string | null,
): { ok: boolean; platformId?: string; routeId?: string; reason?: string } {
  const layout = network.stationLayouts[stationId];
  if (!layout) {
    return { ok: false, reason: `指定駅 (${stationId}) の連動データがありません。` };
  }

  const sigById = new Map(layout.signals.map((s) => [s.id, s]));

  if (kind === 'APPROACH') {
    if (stationId === 'hebikubo-jn') {
      const yieldReason = shouldYieldAtHebikubo(network, layout, train);
      if (yieldReason) {
        return { ok: false, reason: yieldReason };
      }
    }

    const candidates = getRankedCompatiblePlatforms(
      network,
      stationId,
      train,
      preferredPlatformId ?? train.assignedPlatformId,
    );

    if (candidates.length === 0) {
      return {
        ok: false,
        reason: `${layout.nameJa} 駅に ${train.lineId} 用の空き適合番線がありません。`,
      };
    }

    let lastReason: string | undefined;
    for (const plat of candidates) {
      // 場内進路候補を検索（蛇窪信号場のように toId が隣接駅名になっているケースも blockId で対応）
      const matchingRoutes = layout.routes
        .filter((r) => {
          const sig = sigById.get(r.signalId);
          const isHomeKind = sig ? sig.kind === 'HOME' || sig.kind === 'SHUNT' : r.fromId.includes(':APPROACH_');
          if (!isHomeKind) return false;
          if (!r.lineIds.includes(train.lineId)) return false;
          const targetsPlat = r.toId === plat.id || r.blockIds.includes(plat.blockId);
          if (!targetsPlat) return false;
          return true;
        })
        .sort((a, b) => {
          // 1. 直接進路（R_IN_ 等）を緊急渡り進路より優先
          const directA = a.toId === plat.id || a.isDiamondCrossing ? 1 : 0;
          const directB = b.toId === plat.id || b.isDiamondCrossing ? 1 : 0;
          if (directA !== directB) return directB - directA;
          // 2. 進行方向一致を優先
          const dirA = a.direction === train.direction ? 1 : 0;
          const dirB = b.direction === train.direction ? 1 : 0;
          if (dirA !== dirB) return dirB - dirA;
          // 3. 現在閉塞を含む進路を優先
          const curA = a.blockIds.includes(train.currentBlockId) ? 1 : 0;
          const curB = b.blockIds.includes(train.currentBlockId) ? 1 : 0;
          return curB - curA;
        });

      for (const route of matchingRoutes) {
        const res = requestRoute(network, stationId, route.id, train.id);
        if (res.ok) {
          return { ok: true, platformId: plat.id, routeId: route.id };
        }
        lastReason = res.reason;
      }
    }

    return {
      ok: false,
      reason: lastReason ?? `${layout.nameJa} 駅の進入進路を設定できません。`,
    };
  }

  // kind === 'DEPART'
  let plat: PlatformTrack | undefined;
  const prefId = preferredPlatformId ?? train.assignedPlatformId;
  if (prefId) {
    plat = layout.platforms.find((p) => p.id === prefId);
  }
  if (!plat) {
    plat = layout.platforms.find(
      (p) =>
        p.occupiedByTrainId === train.id ||
        Boolean(network.blocks[p.blockId]?.occupiedByTrainIds.includes(train.id)),
    );
  }
  if (!plat) {
    plat = selectBestPlatformForTrain(network, stationId, train, prefId) ?? undefined;
  }
  if (!plat) {
    return {
      ok: false,
      reason: `${layout.nameJa} 駅の出発番線を特定できません。`,
    };
  }

  if (plat.held) {
    return {
      ok: false,
      platformId: plat.id,
      reason: `${layout.nameJa} ${plat.label} は抑止中です。`,
    };
  }

  const departRoutes = layout.routes
    .filter((r) => r.fromId === plat!.id && r.lineIds.includes(train.lineId))
    .sort((a, b) => {
      const dirA = a.direction === train.direction ? 1 : 0;
      const dirB = b.direction === train.direction ? 1 : 0;
      return dirB - dirA;
    });

  if (departRoutes.length === 0) {
    return {
      ok: false,
      platformId: plat.id,
      reason: `${layout.nameJa} ${plat.label} に適合する出発進路がありません。`,
    };
  }

  let lastReason: string | undefined;
  for (const route of departRoutes) {
    const res = requestRoute(network, stationId, route.id, train.id);
    if (res.ok) {
      return { ok: true, platformId: plat.id, routeId: route.id };
    }
    lastReason = res.reason;
  }

  return {
    ok: false,
    platformId: plat.id,
    reason: lastReason ?? `${layout.nameJa} ${plat.label} の出発進路を設定できません。`,
  };
}
