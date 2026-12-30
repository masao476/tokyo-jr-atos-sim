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
  BlockSection,
  DirectionId,
  InterlockingRouteDef,
  JunctionPriorityMode,
  LineId,
  PlatformTrack,
  StationLayout,
  TrackNetwork,
  TrainState,
} from './types';
import { STATIONS } from './data/stations';
import { canEnterBlock } from './signaling';

/**
 * 番線が指定 `(lineId, direction)` の進入または出発を受け入れ可能か判定する。
 * `entryAllowedLineDirs` / `exitAllowedLineDirs` / `allowedLineDirs` を厳密に尊重し、
 * `isTurnback` 番線は明示的な `exitAllowedLineDirs` がない限り逆方向出発も許可する。
 */
export function platformSupportsLineDir(
  plat: PlatformTrack,
  lineId: LineId,
  direction: DirectionId,
  kind: 'ENTRY' | 'EXIT' = 'ENTRY',
): boolean {
  if (kind === 'ENTRY') {
    const filter = plat.entryAllowedLineDirs ?? plat.allowedLineDirs;
    if (filter && filter.length > 0) {
      return filter.some((ld) => ld.lineId === lineId && ld.direction === direction);
    }
    return plat.lineIds.includes(lineId) && plat.directions.includes(direction);
  }
  if (plat.exitAllowedLineDirs && plat.exitAllowedLineDirs.length > 0) {
    return plat.exitAllowedLineDirs.some((ld) => ld.lineId === lineId && ld.direction === direction);
  }
  if (plat.isTurnback) {
    return plat.lineIds.includes(lineId);
  }
  if (plat.allowedLineDirs && plat.allowedLineDirs.length > 0) {
    return plat.allowedLineDirs.some((ld) => ld.lineId === lineId && ld.direction === direction);
  }
  return plat.lineIds.includes(lineId) && plat.directions.includes(direction);
}

function resolveLastSegmentBlock(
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

  // 転轍機の反対開通鎖錠確認（全鎖錠済み進路を走査）
  for (const req of route.turnoutSettings) {
    for (const other of layout.routes) {
      if (!other.locked || other.id === route.id) continue;
      if (other.lockedByTrainId === requesterTrainId) continue;
      const otherSetting = other.turnoutSettings.find((ts) => ts.turnoutId === req.turnoutId);
      if (otherSetting && otherSetting.position !== req.position) {
        return true;
      }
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

  // 信号機抑止チェック（冪等リターンより先に評価し、抑止後の古い鎖錠を無効化）
  const sig = layout.signals.find((s) => s.id === route.signalId);
  const isHomeRoute = sig ? sig.kind === 'HOME' : route.fromId.includes(':APPROACH_');
  if (sig?.heldByDispatcher) {
    if (route.locked && route.lockedByTrainId === trainId) {
      releaseRoute(network, stationId, route.id, trainId);
    }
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
      if (route.locked && route.lockedByTrainId === trainId) {
        releaseRoute(network, stationId, route.id, trainId);
      }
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
  // ※空ホームへの場内進入（HOME）は番線抑止中でも YY 警戒進入を許可し、出発進路のみ抑止でブロックする
  for (const plat of layout.platforms) {
    const usedByRoute = route.blockIds.includes(plat.blockId) || plat.id === route.toId;
    if (!usedByRoute) continue;

    if (plat.faulted) {
      if (route.locked && route.lockedByTrainId === trainId) {
        releaseRoute(network, stationId, route.id, trainId);
      }
      return {
        ok: false,
        code: 'PLATFORM_FAULTED',
        reason: `${layout.nameJa} ${plat.label} は設備障害のため使用できません。`,
      };
    }
    if (plat.held && !isHomeRoute && plat.id === route.fromId) {
      if (route.locked && route.lockedByTrainId === trainId) {
        releaseRoute(network, stationId, route.id, trainId);
      }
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

  // 同一列車による既に鎖錠済みの進路は冪等成功（上記安全条件すべて通過後）
  if (route.locked && route.lockedByTrainId === trainId) {
    return { ok: true };
  }

  // 実列車は同一進路に設定された MANUAL:* 手動進路鎖錠を引き継ぎ可能
  const adoptingManualLock = Boolean(
    route.locked &&
      route.lockedByTrainId !== null &&
      route.lockedByTrainId.startsWith('MANUAL:') &&
      !trainId.startsWith('MANUAL:'),
  );
  const previousManualOwner = adoptingManualLock ? route.lockedByTrainId : null;
  if (adoptingManualLock && previousManualOwner) {
    releaseRoute(network, stationId, route.id, previousManualOwner);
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

  // 転轍機鎖錠チェック（全鎖錠済み進路に対して反対開通を防止）
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout) continue;
    for (const other of layout.routes) {
      if (!other.locked || other.id === route.id) continue;
      if (other.lockedByTrainId === trainId) continue;
      const otherSetting = other.turnoutSettings.find((ts) => ts.turnoutId === req.turnoutId);
      if (otherSetting && otherSetting.position !== req.position) {
        return {
          ok: false,
          code: 'TURNOUT_LOCKED',
          reason: `転轍機「${turnout.label}」は進路 (${other.label}) により鎖錠中です。`,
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
 * 指定進路を解錠する。転轍機は他の鎖錠中進路で使用されていない場合のみ解錠し、
 * 残存する鎖錠進路がある場合はその開通位置を復元する。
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

  // 転轍機を他鎖錠進路が共有していなければ解錠、共有中ならその位置へ復元
  for (const req of route.turnoutSettings) {
    const turnout = layout.turnouts.find((t) => t.id === req.turnoutId);
    if (!turnout) continue;

    const otherOwner = layout.routes.find(
      (r) => r.locked && r.id !== route.id && r.turnoutSettings.some((ts) => ts.turnoutId === turnout.id),
    );
    if (otherOwner) {
      const otherSetting = otherOwner.turnoutSettings.find((ts) => ts.turnoutId === turnout.id);
      if (otherSetting) {
        turnout.position = otherSetting.position;
      }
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
  if (!STATIONS[junctionId]?.isJunction && !(junctionId in network.junctionPriority)) {
    return {
      ok: false,
      message: `指定された駅 (${junctionId}) は平面交差優先制御対象の信号場ではありません。`,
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
  allowHeldForApproach: boolean = false,
): boolean {
  if (plat.faulted || (!allowHeldForApproach && plat.held)) return false;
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
      owner.lockedByTrainId !== train.id &&
      !(owner.lockedByTrainId.startsWith('MANUAL:') && !train.id.startsWith('MANUAL:'))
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
  const lastSegBlk = resolveLastSegmentBlock(network, curBlk);
  if (!lastSegBlk || lastSegBlk.id.startsWith('PLAT:')) return true;
  if (lastSegBlk.toStationId !== network.blocks[plat.blockId]?.fromStationId) return true;
  // 直前駅間セグメント最終閉塞から直接この番線へリンクされているかを検証
  return lastSegBlk.nextBlockIds.includes(plat.blockId);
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
  if (plat.lineIds[0] === train.lineId) score += 240;
  if (plat.directions[0] === train.direction) score += 120;
  if (plat.directions.length === 1 && plat.directions[0] === train.direction) score += 80;
  if (plat.directions.includes(train.direction)) score += 180;

  const wantsTurnback = train.turnbackPending || train.shortTurnStationId === stationId;
  if (wantsTurnback) {
    if (plat.isTurnback) {
      score += 120;
      if (!plat.isThroughTrack) score += 80;
    } else {
      score -= 80;
    }
  } else {
    score += plat.isThroughTrack ? 90 : -40;
    if (!plat.isTurnback) score += 50;
  }

  // 基地連絡番線は通常営業列車では避け、非通過専用線はさらに強く回避
  if (!wantsTurnback && plat.isDepotLink) {
    score -= 40;
  }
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

  // 共用番線では主路線の SIG_H_* のみ存在するため lineId 非限定で抑止を確認
  const homeSig = layout.signals.find(
    (s) => s.kind === 'HOME' && s.linkedPlatformId === plat.id,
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
  kind: 'ENTRY' | 'EXIT' = 'ENTRY',
): PlatformTrack[] {
  const layout = network.stationLayouts[stationId];
  if (!layout) return [];

  const allowHeldForApproach = kind === 'ENTRY';
  const curBlk = network.blocks[train.currentBlockId];
  const lastSegBlk =
    kind === 'ENTRY' ? resolveLastSegmentBlock(network, curBlk) : undefined;
  const checkDirectEdge = Boolean(
    kind === 'ENTRY' &&
      lastSegBlk &&
      !lastSegBlk.id.startsWith('PLAT:') &&
      lastSegBlk.toStationId === stationId &&
      lastSegBlk.nextBlockIds.length > 0,
  );
  const reachable = (p: PlatformTrack): boolean =>
    !checkDirectEdge || Boolean(lastSegBlk && lastSegBlk.nextBlockIds.includes(p.blockId));

  // 1次候補: 路線・方向（entry/exit/allowedLineDirs含む）完全一致 + 空き + 直結
  const strict = layout.platforms.filter(
    (p) =>
      reachable(p) &&
      platformSupportsLineDir(p, train.lineId, train.direction, kind) &&
      isPlatformFreeForTrain(layout, network, p, train, allowHeldForApproach),
  );

  // 2次候補: 路線一致 + 折り返し可（直結制約は絶対に外さない）
  const fallback =
    strict.length > 0
      ? strict
      : layout.platforms.filter(
          (p) =>
            reachable(p) &&
            p.lineIds.includes(train.lineId) &&
            isPlatformFreeForTrain(layout, network, p, train, allowHeldForApproach) &&
            (p.isTurnback || p.directions.includes(train.direction)),
        );

  const pool =
    fallback.length > 0
      ? fallback
      : layout.platforms.filter(
          (p) =>
            reachable(p) &&
            p.lineIds.includes(train.lineId) &&
            isPlatformFreeForTrain(layout, network, p, train, allowHeldForApproach),
        );

  return [...pool].sort((a, b) => {
    const scoreDiff =
      scoreCandidatePlatform(layout, network, b, train, stationId, preferredPlatformId) -
      scoreCandidatePlatform(layout, network, a, train, stationId, preferredPlatformId);
    if (scoreDiff !== 0) return scoreDiff;
    return a.id.localeCompare(b.id, undefined, { numeric: true });
  });
}

/**
 * PRC 番線自動選定ロジック。
 * 指定 `preferredPlatformId` が適合・空き・正常なら最優先で返し、
 * 故障・他列車占有・鎖錠競合時は同路線の他の適合空き番線へ自動退避する。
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
      (platformSupportsLineDir(pref, train.lineId, train.direction, 'ENTRY') ||
        (pref.isTurnback && pref.lineIds.includes(train.lineId))) &&
      isPlatformFreeForTrain(layout, network, pref, train, true) &&
      isPlatformGraphConnected(network, pref, train)
    ) {
      return pref;
    }
  }

  const ranked = getRankedCompatiblePlatforms(network, stationId, train, preferredPlatformId, 'ENTRY');
  return ranked[0] ?? null;
}

/**
 * 蛇窪信号場で優先設定（JO_PRIORITY / JS_PRIORITY）が有効な場合、
 * 既に自列車が鎖錠済みの場合は譲らず、未鎖錠時のみ対向・合流する稼働中の優先列車に譲る。
 */
function shouldYieldAtHebikubo(
  network: TrackNetwork,
  layout: StationLayout,
  train: TrainState,
  trainsById?: Record<string, TrainState>,
): string | null {
  const mode: JunctionPriorityMode = network.junctionPriority['hebikubo-jn'] ?? 'FIFO';
  if (mode === 'FIFO') return null;

  // 既に信号場内の進路を鎖錠済みの場合は決して譲らない（相互デッドロック防止）
  if (layout.routes.some((r) => r.locked && r.lockedByTrainId === train.id)) {
    return null;
  }

  const hasActiveOpposing = (blk: BlockSection): boolean => {
    for (const occId of blk.occupiedByTrainIds) {
      if (occId === train.id) continue;
      if (!trainsById) return true;
      const other = trainsById[occId];
      if (
        !other ||
        (other.state !== 'HELD' &&
          other.state !== 'FAULTED' &&
          other.state !== 'CANCELLED' &&
          other.state !== 'FINISHED')
      ) {
        return true;
      }
    }
    return false;
  };

  if (mode === 'JO_PRIORITY' && train.lineId === 'JS' && train.direction === 'DOWN') {
    const joRoutes = layout.routes.filter((r) => r.id === 'R_JO_DN' || r.id === 'R_JO_UP');
    for (const joRoute of joRoutes) {
      for (const bid of joRoute.blockIds) {
        const blk = network.blocks[bid];
        if (!blk || blk.suspended || blk.id.startsWith('PLAT:')) continue;
        if (
          (blk.fromStationId === 'shinagawa' || blk.fromStationId === 'nishi-oi') &&
          hasActiveOpposing(blk)
        ) {
          return '蛇窪信号場：横須賀線 (JO) 優先制御により待機中';
        }
      }
    }
  }

  if (mode === 'JS_PRIORITY' && train.lineId === 'JO' && (train.direction === 'DOWN' || train.direction === 'UP')) {
    const jsApproachRoute = layout.routes.find((r) => r.id === 'R_JS_DN');
    if (jsApproachRoute) {
      for (const bid of jsApproachRoute.blockIds) {
        const blk = network.blocks[bid];
        if (!blk || blk.suspended || blk.id.startsWith('PLAT:')) continue;
        if (blk.fromStationId === 'osaki' && hasActiveOpposing(blk)) {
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
  trainsById?: Record<string, TrainState>,
  nextBlockId?: string | null,
): { ok: boolean; platformId?: string; routeId?: string; reason?: string } {
  const layout = network.stationLayouts[stationId];
  if (!layout) {
    return { ok: false, reason: `指定駅 (${stationId}) の連動データがありません。` };
  }

  const sigById = new Map(layout.signals.map((s) => [s.id, s]));

  if (kind === 'APPROACH') {
    if (stationId === 'hebikubo-jn') {
      const yieldReason = shouldYieldAtHebikubo(network, layout, train, trainsById);
      if (yieldReason) {
        return { ok: false, reason: yieldReason };
      }
    }

    const candidates = getRankedCompatiblePlatforms(
      network,
      stationId,
      train,
      preferredPlatformId ?? train.assignedPlatformId,
      'ENTRY',
    );

    if (candidates.length === 0) {
      return {
        ok: false,
        reason: `${layout.nameJa} 駅に ${train.lineId} 用の空き適合番線がありません。`,
      };
    }

    const lastSegBlk = resolveLastSegmentBlock(network, network.blocks[train.currentBlockId]);
    let lastReason: string | undefined;

    for (const plat of candidates) {
      const matchingRoutes = layout.routes
        .filter((r) => {
          if (r.id.startsWith('R_OUT_')) return false;
          const sig = sigById.get(r.signalId);
          if (sig && sig.kind === 'STARTER') return false;
          const isHomeKind = sig ? sig.kind === 'HOME' : r.fromId.includes(':APPROACH_');
          if (!isHomeKind) return false;
          if (!r.lineIds.includes(train.lineId)) return false;
          const targetsPlat = r.toId === plat.id || r.blockIds.includes(plat.blockId);
          if (!targetsPlat) return false;
          return true;
        })
        .sort((a, b) => {
          // 1. 緊急渡り・クロスオーバー進路を後回しにし、通常の場内直進進路を優先
          const emergA = a.id.includes('EMERG') || a.id.includes('XOVER') ? 1 : 0;
          const emergB = b.id.includes('EMERG') || b.id.includes('XOVER') ? 1 : 0;
          if (emergA !== emergB) return emergA - emergB;
          // 2. 直接進路（R_IN_ 等）を優先
          const directA = a.toId === plat.id || a.isDiamondCrossing ? 1 : 0;
          const directB = b.toId === plat.id || b.isDiamondCrossing ? 1 : 0;
          if (directA !== directB) return directB - directA;
          // 3. セグメント最終接近閉塞を含む進路を優先
          const segA = lastSegBlk && a.blockIds.includes(lastSegBlk.id) ? 1 : 0;
          const segB = lastSegBlk && b.blockIds.includes(lastSegBlk.id) ? 1 : 0;
          if (segA !== segB) return segB - segA;
          // 4. 進行方向一致を優先
          const dirA = a.direction === train.direction ? 1 : 0;
          const dirB = b.direction === train.direction ? 1 : 0;
          if (dirA !== dirB) return dirB - dirA;
          // 5. 主路線一致を優先
          const lineA = a.lineIds[0] === train.lineId ? 1 : 0;
          const lineB = b.lineIds[0] === train.lineId ? 1 : 0;
          if (lineA !== lineB) return lineB - lineA;
          // 6. 現在閉塞を含む進路を優先
          const curA = a.blockIds.includes(train.currentBlockId) ? 1 : 0;
          const curB = b.blockIds.includes(train.currentBlockId) ? 1 : 0;
          return curB - curA;
        });

      for (const route of matchingRoutes) {
        const res = requestRoute(network, stationId, route.id, train.id);
        if (res.ok) {
          // 同一列車がこの駅で保持していた旧 APPROACH 進路があれば解錠
          for (const old of layout.routes) {
            if (!old.locked || old.lockedByTrainId !== train.id || old.id === route.id) continue;
            if (old.id.startsWith('R_OUT_')) continue;
            const oldSig = sigById.get(old.signalId);
            if (oldSig?.kind === 'HOME' || old.fromId.includes(':APPROACH_')) {
              releaseRoute(network, stationId, old.id, train.id);
            }
          }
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

  // kind === 'DEPART' — 現在在線中の番線軌道回路を最優先で特定
  let plat: PlatformTrack | undefined = layout.platforms.find(
    (p) => p.blockId === train.currentBlockId,
  );
  if (!plat) {
    plat = layout.platforms.find(
      (p) =>
        p.occupiedByTrainId === train.id ||
        Boolean(network.blocks[p.blockId]?.occupiedByTrainIds.includes(train.id)),
    );
  }
  const prefId = preferredPlatformId ?? train.assignedPlatformId;
  if (!plat && prefId) {
    plat = layout.platforms.find((p) => p.id === prefId);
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

  const platIdSet = new Set(layout.platforms.map((p) => p.id));
  const rawDepartRoutes = layout.routes.filter((r) => {
    if (r.fromId !== plat!.id) return false;
    if (r.id.startsWith('R_IN_')) return false;
    const sig = sigById.get(r.signalId);
    if (sig && sig.kind === 'HOME') return false;
    if (!r.lineIds.includes(train.lineId)) return false;
    return true;
  });

  const nonShuntRoutes = rawDepartRoutes.filter(
    (r) => !(platIdSet.has(r.toId) && !r.toId.includes(':EXIT_')),
  );
  let departRoutes = nonShuntRoutes.length > 0 ? nonShuntRoutes : rawDepartRoutes;

  if (nextBlockId) {
    const exactNext = departRoutes.filter((r) => r.blockIds.includes(nextBlockId));
    if (exactNext.length > 0) {
      departRoutes = exactNext;
    }
  }

  departRoutes = [...departRoutes].sort((a, b) => {
    const nextA = nextBlockId && a.blockIds.includes(nextBlockId) ? 1 : 0;
    const nextB = nextBlockId && b.blockIds.includes(nextBlockId) ? 1 : 0;
    if (nextA !== nextB) return nextB - nextA;
    const dirA = a.direction === train.direction ? 1 : 0;
    const dirB = b.direction === train.direction ? 1 : 0;
    if (dirA !== dirB) return dirB - dirA;
    const lineA = a.lineIds[0] === train.lineId ? 1 : 0;
    const lineB = b.lineIds[0] === train.lineId ? 1 : 0;
    return lineB - lineA;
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
