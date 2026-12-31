/**
 * TOKYO ATOS-23 — Unified Safety Interlock & Fatal Violation Rules (src/sim/safety.ts)
 *
 * パターン1（重大保安事故・一発アウト）の単一判定ロジック。
 * `engine.ts`（実行阻止・ゲームオーバー）、`DispatchConsole.tsx` / `InterlockingView.tsx`
 * （事前赤警告バナー）、`missions.ts`（アドバイス・選択肢安全確認）で共通参照し、
 * 画面警告と実判定の乖離を構造的にゼロ化する。
 *
 * NOTE: ZERO DOM / React imports.
 */

import type {
  DirectionId,
  DispatchCommand,
  FatalSafetyViolation,
  IncidentState,
  LineId,
  TrackNetwork,
  TrainState,
  WeatherState,
} from './types';
import { STATIONS } from './data/stations';
import { getSectionBlocksDirectional } from './dispatch';
import { getTrainNextBlock } from './physics';

export interface SafetyEvalContext {
  network: TrackNetwork;
  trainsById: Record<string, TrainState>;
  incidents: IncidentState[];
  weather: WeatherState;
}

export interface SafetyBlockerInfo {
  code: FatalSafetyViolation['code'];
  title: string;
  detail: string;
  incidentId?: string;
}

function getActiveIncidents(incidents: IncidentState[]): IncidentState[] {
  return incidents.filter((inc) => inc.active && !inc.resolved);
}

function getLineBlocksInSection(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction?: DirectionId,
) {
  return getSectionBlocksDirectional(network, lineId, fromStationId, toStationId, direction);
}

function sectionOverlapsIncident(
  network: TrackNetwork,
  inc: IncidentState,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction: DirectionId | undefined,
  matchEndpointOnly: boolean,
): boolean {
  const targetBlocks = getLineBlocksInSection(network, lineId, fromStationId, toStationId, direction);
  if (targetBlocks.length > 0 && inc.blockIds.length > 0) {
    const incSet = new Set(inc.blockIds);
    if (targetBlocks.some((b) => incSet.has(b.id))) {
      return true;
    }
  }

  // 共用コリドーを持つ別路線からの操作も確認（独立した平行路線は誤検知しない）
  const sharesLineOrCorridor =
    !inc.lineId ||
    inc.lineId === lineId ||
    targetBlocks.some((b) => (inc.lineId ? b.lineIds.includes(inc.lineId) : false));

  if (!sharesLineOrCorridor) return false;

  if (matchEndpointOnly) {
    if (
      inc.stationId === fromStationId ||
      inc.stationId === toStationId ||
      (inc.toStationId !== null &&
        (inc.toStationId === fromStationId || inc.toStationId === toStationId))
    ) {
      return true;
    }
  } else {
    const samePair =
      (inc.stationId === fromStationId && inc.toStationId === toStationId) ||
      (inc.stationId === toStationId && inc.toStationId === fromStationId);
    if (samePair) return true;
  }
  return false;
}

function stationMatchesIncident(
  network: TrackNetwork,
  inc: IncidentState,
  stationId: string,
  lineId?: LineId,
  direction?: DirectionId,
): boolean {
  const stationHit =
    inc.stationId === stationId || (inc.suspendsTrack && inc.toStationId === stationId);
  if (!stationHit) return false;

  if (lineId && inc.lineId && lineId !== inc.lineId) {
    const incSharesLine = inc.blockIds.some((bid) =>
      network.blocks[bid]?.lineIds.includes(lineId),
    );
    if (!incSharesLine) return false;
  }

  if (direction && inc.blockIds.length > 0) {
    const dirMatchesBlock = inc.blockIds.some((bid) => {
      const blk = network.blocks[bid];
      if (!blk) return false;
      if (bid.startsWith('PLAT:')) {
        const plat = network.stationLayouts[blk.fromStationId]?.platforms.find(
          (p) => p.blockId === bid,
        );
        return plat ? plat.directions.includes(direction) : true;
      }
      return blk.direction === direction;
    });
    if (!dirMatchesBlock) return false;
  }

  return true;
}

function trainSharesLineOrCorridor(
  network: TrackNetwork,
  train: TrainState,
  inc: IncidentState,
): boolean {
  if (!inc.lineId || train.lineId === inc.lineId) return true;
  const trainBlock = network.blocks[train.currentBlockId];
  if (!trainBlock) return false;
  if (trainBlock.lineIds.includes(inc.lineId)) return true;
  return inc.blockIds.some(
    (bid) => !bid.startsWith('PLAT:') && network.blocks[bid]?.corridorId === trainBlock.corridorId,
  );
}

function trainOccupiesOrEntersIncident(
  network: TrackNetwork,
  train: TrainState,
  inc: IncidentState,
): boolean {
  if (inc.blockIds.length === 0) return false;
  const incSet = new Set(inc.blockIds);
  if (incSet.has(train.currentBlockId)) return true;
  if (train.occupiedBlockIds.some((bid) => incSet.has(bid))) return true;
  const nextBlk = getTrainNextBlock(train, network);
  if (nextBlk && incSet.has(nextBlk.id)) return true;
  return false;
}

/**
 * 気象情報・橋梁強風ゾーン・アクティブ強風障害から対象区間の実効風速 (m/s) を算出する。
 */
export function getEffectiveWindSpeedMs(
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  weather: WeatherState,
  incidents: IncidentState[],
): number {
  let maxWind = Number.isFinite(weather.windSpeedMs) ? weather.windSpeedMs : 0;

  for (const zone of weather.windZones) {
    const matchesPair = zone.affectedStationPairs.some(
      ([a, b]) =>
        (a === fromStationId && b === toStationId) || (b === fromStationId && a === toStationId),
    );
    const matchesLine = zone.affectedLineIds.length === 0 || zone.affectedLineIds.includes(lineId);
    if (matchesPair && matchesLine) {
      maxWind = Math.max(maxWind, zone.windSpeedMs);
    }
  }

  for (const inc of getActiveIncidents(incidents)) {
    if (inc.type !== 'HIGH_WIND') continue;
    const samePair =
      (inc.stationId === fromStationId && inc.toStationId === toStationId) ||
      (inc.stationId === toStationId && inc.toStationId === fromStationId);
    if (samePair && (!inc.lineId || inc.lineId === lineId)) {
      if (inc.suspendsTrack) {
        maxWind = Math.max(maxWind, 30.0);
      } else {
        maxWind = Math.max(maxWind, 21.5);
      }
    }
  }

  return maxWind;
}

/**
 * 指定指令がパターン1の重大保安事故（一発アウト）に該当するかを判定する。
 */
export function evaluateFatalSafetyViolation(
  cmd: DispatchCommand,
  ctx: SafetyEvalContext,
): FatalSafetyViolation | null {
  const activeIncidents = getActiveIncidents(ctx.incidents);
  const targetTrain =
    cmd.type === 'RESUME_TRAIN' ? (ctx.trainsById[cmd.trainId] ?? null) : null;

  // --- Rule 1: PREMATURE_RESUME_OBSTRUCTION ---
  for (const inc of activeIncidents) {
    if (!inc.requiresSafetyClearance || inc.safetyCleared) continue;
    if (
      inc.type !== 'HUMAN_ACCIDENT' &&
      inc.type !== 'TRESPASS' &&
      inc.type !== 'OVERHEAD_WIRE' &&
      inc.type !== 'VEHICLE_FAULT'
    ) {
      continue;
    }

    if (
      cmd.type === 'RESUME_SECTION' &&
      sectionOverlapsIncident(
        ctx.network,
        inc,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
        false,
      )
    ) {
      return {
        code: 'PREMATURE_RESUME_OBSTRUCTION',
        title: '安全確認未完了での運転再開（支障物・人身接触）',
        detail: `${inc.title} の現場安全確認が完了する前に区間再開を指示したため、重大保安事故が発生しました。`,
        incidentId: inc.id,
        stationId: inc.stationId ?? cmd.fromStationId,
        lineId: inc.lineId ?? cmd.lineId,
      };
    }

    if (
      cmd.type === 'RESUME_STATION' &&
      stationMatchesIncident(ctx.network, inc, cmd.stationId, cmd.lineId, cmd.direction)
    ) {
      return {
        code: 'PREMATURE_RESUME_OBSTRUCTION',
        title: '安全確認未完了での駅抑止解除（支障物・人身接触）',
        detail: `${inc.title} の現場安全確認が完了する前に駅抑止を解除したため、重大保安事故が発生しました。`,
        incidentId: inc.id,
        stationId: inc.stationId,
        lineId: inc.lineId ?? cmd.lineId ?? null,
      };
    }

    if (cmd.type === 'RESUME_TRAIN' && targetTrain) {
      const incSet = new Set(inc.blockIds);
      const directlyOnIncident =
        inc.trainId === targetTrain.id ||
        (targetTrain.state === 'FAULTED' &&
          (!inc.stationId ||
            targetTrain.currentStationId === inc.stationId ||
            incSet.has(targetTrain.currentBlockId))) ||
        incSet.has(targetTrain.currentBlockId) ||
        targetTrain.occupiedBlockIds.some((bid) => incSet.has(bid));
      const approachingOnly =
        !directlyOnIncident && trainOccupiesOrEntersIncident(ctx.network, targetTrain, inc);
      const matchesTrain =
        directlyOnIncident || (approachingOnly && !inc.protectionRadioActive);
      if (matchesTrain) {
        return {
          code: 'PREMATURE_RESUME_OBSTRUCTION',
          title: '安全確認未完了での列車運転再開（支障物・車両故障）',
          detail: `${inc.title} の現場安全確認が完了する前に ${targetTrain.trainNumber} へ運転再開を指示したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId ?? targetTrain.currentStationId,
          lineId: inc.lineId ?? targetTrain.lineId,
        };
      }
    }

    if (cmd.type === 'MANUAL_SET_ROUTE') {
      const layout = ctx.network.stationLayouts[cmd.stationId];
      const route = layout?.routes.find((r) => r.id === cmd.routeId);
      if (route) {
        const incSet = new Set(inc.blockIds);
        const overlapsRoute = route.blockIds.some((bid) => incSet.has(bid));
        if (overlapsRoute) {
          return {
            code: 'PREMATURE_RESUME_OBSTRUCTION',
            title: '安全確認未完了区間への手動進路設定（支障物・人身接触）',
            detail: `${inc.title} の現場安全確認が完了する前に進路「${route.label}」を手動鎖錠したため、重大保安事故が発生しました。`,
            incidentId: inc.id,
            stationId: cmd.stationId,
            lineId: inc.lineId ?? route.lineIds[0] ?? null,
          };
        }
      }
    }
  }

  // --- Rule 2: PREMATURE_DEPARTURE_MEDICAL ---
  for (const inc of activeIncidents) {
    if (inc.type !== 'MEDICAL_EMERGENCY' || !inc.requiresSafetyClearance || inc.safetyCleared) {
      continue;
    }

    const incTrain = inc.trainId ? ctx.trainsById[inc.trainId] : undefined;

    if (
      cmd.type === 'RESUME_STATION' &&
      stationMatchesIncident(
        ctx.network,
        inc,
        cmd.stationId,
        cmd.lineId,
        cmd.direction && incTrain ? (cmd.direction === incTrain.direction ? cmd.direction : undefined) : cmd.direction,
      )
    ) {
      // 急病人対応列車が特定できており方向指定がある場合は別方向の解除を許可
      if (incTrain && cmd.direction && cmd.direction !== incTrain.direction) {
        continue;
      }
      return {
        code: 'PREMATURE_DEPARTURE_MEDICAL',
        title: '救護活動中の発車指示（急病人対応未完了）',
        detail: `${inc.title} の救護・安全確認が完了する前に駅抑止を解除したため、旅客事故が発生しました。`,
        incidentId: inc.id,
        stationId: inc.stationId,
        lineId: inc.lineId ?? cmd.lineId ?? null,
      };
    }

    if (cmd.type === 'RESUME_TRAIN' && targetTrain) {
      const sameOwner = inc.trainId !== null && inc.trainId === targetTrain.id;
      const stoppedAtIncidentStation =
        inc.stationId !== null &&
        targetTrain.currentStationId === inc.stationId &&
        (!inc.trainId || targetTrain.direction === incTrain?.direction) &&
        (!inc.lineId || targetTrain.lineId === inc.lineId) &&
        (targetTrain.state === 'STOPPED_STATION' ||
          targetTrain.state === 'HELD' ||
          targetTrain.state === 'WAITING_SIGNAL' ||
          targetTrain.state === 'TURNBACK' ||
          targetTrain.state === 'FAULTED');
      if (sameOwner || stoppedAtIncidentStation) {
        return {
          code: 'PREMATURE_DEPARTURE_MEDICAL',
          title: '救護活動中の列車発車指示（急病人対応未完了）',
          detail: `${inc.title} の救護・安全確認が完了する前に ${targetTrain.trainNumber} へ発車指示を出したため、旅客事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId,
          lineId: inc.lineId ?? targetTrain.lineId,
        };
      }
    }

    if (cmd.type === 'MANUAL_SET_ROUTE' && inc.stationId === cmd.stationId && incTrain) {
      const layout = ctx.network.stationLayouts[cmd.stationId];
      const route = layout?.routes.find((r) => r.id === cmd.routeId);
      if (route && route.fromId === incTrain.assignedPlatformId) {
        return {
          code: 'PREMATURE_DEPARTURE_MEDICAL',
          title: '救護活動中列車の出発進路設定',
          detail: `${inc.title} の救護・安全確認が完了する前に ${incTrain.trainNumber} の出発進路を設定したため、旅客事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId,
          lineId: inc.lineId ?? incTrain.lineId,
        };
      }
    }
  }

  // --- Rule 3: PROTECTION_RADIO_VIOLATION ---
  for (const inc of activeIncidents) {
    if (inc.protectionRadioActive !== true) continue;

    if (
      cmd.type === 'RESUME_SECTION' &&
      sectionOverlapsIncident(
        ctx.network,
        inc,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
        true,
      )
    ) {
      return {
        code: 'PROTECTION_RADIO_VIOLATION',
        title: '防護無線発報中の区間再開違反',
        detail: `${inc.title} による防護無線発報中に周辺区間の運転再開を指示したため、重大保安事故が発生しました。`,
        incidentId: inc.id,
        stationId: inc.stationId ?? cmd.fromStationId,
        lineId: inc.lineId ?? cmd.lineId,
      };
    }

    if (
      cmd.type === 'RESUME_STATION' &&
      stationMatchesIncident(ctx.network, inc, cmd.stationId, cmd.lineId, cmd.direction)
    ) {
      return {
        code: 'PROTECTION_RADIO_VIOLATION',
        title: '防護無線発報中の駅抑止解除違反',
        detail: `${inc.title} による防護無線発報中に対象駅・隣接区間の抑止を解除したため、重大保安事故が発生しました。`,
        incidentId: inc.id,
        stationId: inc.stationId ?? cmd.stationId,
        lineId: inc.lineId ?? cmd.lineId ?? null,
      };
    }

    if (cmd.type === 'RESUME_TRAIN' && targetTrain) {
      const sameLineOrCorridor = trainSharesLineOrCorridor(ctx.network, targetTrain, inc);
      const atOrHeadingToIncident =
        (inc.stationId !== null &&
          (targetTrain.currentStationId === inc.stationId ||
            targetTrain.nextStationId === inc.stationId)) ||
        (inc.toStationId !== null &&
          (targetTrain.currentStationId === inc.toStationId ||
            targetTrain.nextStationId === inc.toStationId)) ||
        trainOccupiesOrEntersIncident(ctx.network, targetTrain, inc);

      if (sameLineOrCorridor && atOrHeadingToIncident) {
        return {
          code: 'PROTECTION_RADIO_VIOLATION',
          title: '防護無線発報中の列車進行指示違反',
          detail: `${inc.title} による防護無線発報中に ${targetTrain.trainNumber} へ運転再開を指示したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId ?? targetTrain.currentStationId,
          lineId: inc.lineId ?? targetTrain.lineId,
        };
      }
    }

    if (cmd.type === 'MANUAL_SET_ROUTE') {
      const layout = ctx.network.stationLayouts[cmd.stationId];
      const route = layout?.routes.find((r) => r.id === cmd.routeId);
      if (route) {
        const incSet = new Set(inc.blockIds);
        const overlapsRoute = route.blockIds.some((bid) => incSet.has(bid));
        const atIncidentStation =
          (inc.stationId === cmd.stationId || inc.toStationId === cmd.stationId) &&
          (!inc.lineId || route.lineIds.includes(inc.lineId));
        if (overlapsRoute || atIncidentStation) {
          return {
            code: 'PROTECTION_RADIO_VIOLATION',
            title: '防護無線発報中の手動進路設定違反',
            detail: `${inc.title} による防護無線発報中に進路「${route.label}」を手動鎖錠したため、重大保安事故が発生しました。`,
            incidentId: inc.id,
            stationId: cmd.stationId,
            lineId: inc.lineId ?? route.lineIds[0] ?? null,
          };
        }
      }
    }
  }

  // --- Rule 4: HIGH_WIND_TSR_VIOLATION ---
  if (cmd.type === 'SET_TSR') {
    const effectiveWindMs = getEffectiveWindSpeedMs(
      cmd.lineId,
      cmd.fromStationId,
      cmd.toStationId,
      ctx.weather,
      activeIncidents,
    );
    if (effectiveWindMs >= 25 && (cmd.speedKmh === null || cmd.speedKmh > 45)) {
      const blocks = getLineBlocksInSection(
        ctx.network,
        cmd.lineId,
        cmd.fromStationId,
        cmd.toStationId,
        cmd.direction,
      );
      const overlapsHighWindInc = activeIncidents.some(
        (inc) =>
          inc.type === 'HIGH_WIND' &&
          sectionOverlapsIncident(
            ctx.network,
            inc,
            cmd.lineId,
            cmd.fromStationId,
            cmd.toStationId,
            cmd.direction,
            false,
          ),
      );
      if (blocks.some((blk) => blk.isWindProne === true) || overlapsHighWindInc) {
        const fromName = STATIONS[cmd.fromStationId]?.nameJa ?? cmd.fromStationId;
        const toName = STATIONS[cmd.toStationId]?.nameJa ?? cmd.toStationId;
        return {
          code: 'HIGH_WIND_TSR_VIOLATION',
          title: '強風規制違反（脱線・架線事故）',
          detail: `風速 ${effectiveWindMs.toFixed(1)}m/s の強風下に橋梁・高架区間（${fromName}〜${toName}）の速度規制を${cmd.speedKmh === null ? '解除' : `${cmd.speedKmh}km/hへ緩和`}したため、重大保安事故が発生しました。`,
          stationId: cmd.fromStationId,
          lineId: cmd.lineId,
        };
      }
    }
  }

  if (cmd.type === 'RESUME_SECTION') {
    for (const inc of activeIncidents) {
      if (inc.type !== 'HIGH_WIND' || !inc.suspendsTrack) continue;
      if (
        sectionOverlapsIncident(
          ctx.network,
          inc,
          cmd.lineId,
          cmd.fromStationId,
          cmd.toStationId,
          cmd.direction,
          false,
        )
      ) {
        return {
          code: 'HIGH_WIND_TSR_VIOLATION',
          title: '強風抑止中の区間運転再開違反',
          detail: `${inc.title} による強風運転見合わせが解除される前に区間再開を指示したため、重大保安事故が発生しました。`,
          incidentId: inc.id,
          stationId: inc.stationId ?? cmd.fromStationId,
          lineId: inc.lineId ?? cmd.lineId,
        };
      }
    }
  }

  return null;
}

export function getTrainFatalBlockers(
  train: TrainState,
  ctx: SafetyEvalContext,
): SafetyBlockerInfo[] {
  const v = evaluateFatalSafetyViolation({ type: 'RESUME_TRAIN', trainId: train.id }, ctx);
  return v ? [{ code: v.code, title: v.title, detail: v.detail, incidentId: v.incidentId }] : [];
}

export function getStationFatalBlockers(
  stationId: string,
  lineId: LineId | undefined,
  direction: DirectionId | undefined,
  ctx: SafetyEvalContext,
): SafetyBlockerInfo[] {
  const v = evaluateFatalSafetyViolation(
    { type: 'RESUME_STATION', stationId, lineId, direction },
    ctx,
  );
  return v ? [{ code: v.code, title: v.title, detail: v.detail, incidentId: v.incidentId }] : [];
}

export function getSectionFatalBlockers(
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction: DirectionId | undefined,
  ctx: SafetyEvalContext,
): SafetyBlockerInfo[] {
  const v = evaluateFatalSafetyViolation(
    { type: 'RESUME_SECTION', lineId, fromStationId, toStationId, direction },
    ctx,
  );
  return v ? [{ code: v.code, title: v.title, detail: v.detail, incidentId: v.incidentId }] : [];
}

export function getTsrFatalBlocker(
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  speedKmh: number | null,
  ctx: SafetyEvalContext,
): SafetyBlockerInfo | null {
  const v = evaluateFatalSafetyViolation(
    { type: 'SET_TSR', lineId, fromStationId, toStationId, speedKmh },
    ctx,
  );
  return v ? { code: v.code, title: v.title, detail: v.detail, incidentId: v.incidentId } : null;
}

export function getRouteFatalBlockers(
  stationId: string,
  routeId: string,
  ctx: SafetyEvalContext,
): SafetyBlockerInfo[] {
  const v = evaluateFatalSafetyViolation(
    { type: 'MANUAL_SET_ROUTE', stationId, routeId },
    ctx,
  );
  return v ? [{ code: v.code, title: v.title, detail: v.detail, incidentId: v.incidentId }] : [];
}

/**
 * 列車が現在「安全確認未完了 / 運転見合わせ / 防護無線」により正当に停車待機させられているかを判定する。
 * `true` の間は駅間缶詰の信頼度ペナルティを課さず、UI では再開厳禁の安全待機案内を表示する。
 */
function checkTrainStoppedBySafetyIncident(
  train: TrainState,
  ctx: SafetyEvalContext,
  visited: Set<string>,
  depth: number,
): { blocked: boolean; incident?: IncidentState; reason?: string } {
  visited.add(train.id);
  const curBlk = ctx.network.blocks[train.currentBlockId];
  const nextBlk = getTrainNextBlock(train, ctx.network);

  for (const inc of getActiveIncidents(ctx.incidents)) {
    const isSafetyLock =
      (inc.requiresSafetyClearance && !inc.safetyCleared) ||
      inc.suspendsTrack ||
      inc.protectionRadioActive;
    if (!isSafetyLock) continue;

    if (inc.trainId === train.id) {
      return { blocked: true, incident: inc, reason: `${inc.title} の現場安全確認完了まで待機中` };
    }
    if (trainOccupiesOrEntersIncident(ctx.network, train, inc)) {
      return { blocked: true, incident: inc, reason: `${inc.title} による運転見合わせ・安全確認待ち` };
    }
    if (
      inc.protectionRadioActive &&
      trainSharesLineOrCorridor(ctx.network, train, inc) &&
      ((inc.stationId !== null &&
        (train.currentStationId === inc.stationId || train.nextStationId === inc.stationId)) ||
        (inc.toStationId !== null &&
          (train.currentStationId === inc.toStationId || train.nextStationId === inc.toStationId)))
    ) {
      return { blocked: true, incident: inc, reason: `${inc.title} による防護無線発報中のため停止待機中` };
    }
  }

  if (curBlk?.suspended || nextBlk?.suspended) {
    return { blocked: true, reason: '前方区間の運転見合わせによる停止待機中' };
  }

  if (
    depth < 6 &&
    !train.heldByDispatcher &&
    (train.state === 'WAITING_SIGNAL' || train.speedKmh < 1) &&
    nextBlk
  ) {
    const blockerIds = new Set<string>(nextBlk.occupiedByTrainIds);
    const nextLayout = ctx.network.stationLayouts[nextBlk.fromStationId];
    if (nextLayout) {
      for (const r of nextLayout.routes) {
        if (
          r.locked &&
          r.lockedByTrainId &&
          r.lockedByTrainId !== train.id &&
          r.blockIds.includes(nextBlk.id)
        ) {
          blockerIds.add(r.lockedByTrainId);
        }
      }
    }
    for (const blockerId of blockerIds) {
      if (visited.has(blockerId)) continue;
      const blocker = ctx.trainsById[blockerId];
      if (!blocker) continue;
      const ahead = checkTrainStoppedBySafetyIncident(blocker, ctx, visited, depth + 1);
      if (ahead.blocked) {
        return {
          blocked: true,
          incident: ahead.incident,
          reason: `${ahead.incident?.title ?? '前方障害'} の影響による抑止列車の後方で待機中`,
        };
      }
    }
  }

  return { blocked: false };
}

export function isTrainStoppedBySafetyIncident(
  train: TrainState,
  ctx: SafetyEvalContext,
): { blocked: boolean; incident?: IncidentState; reason?: string } {
  return checkTrainStoppedBySafetyIncident(train, ctx, new Set<string>(), 0);
}
