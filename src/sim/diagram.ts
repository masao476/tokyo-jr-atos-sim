/**
 * TOKYO ATOS-23 — 1-Line Mini-Diagram Trajectory Engine (src/sim/diagram.ts)
 *
 * Pure TypeScript forward-projection model computing historical + predicted
 * time-distance ("Suji" / ダイヤグラム) paths for any JR line, including:
 * - Loop line (JY) wraparound indices (0..N where stationIds[N] === stationIds[0])
 * - Incident blockage bands (flat waiting plateaus until estimated clear time)
 * - Short-turn V-bounce return trajectories (when autoTurnback !== false)
 * - Overtake / crowded dwell extensions
 * - Predicted headway bunching alerts (<= 75s consecutive arrivals)
 *
 * NOTE: ZERO DOM / React / window imports.
 */

import { LINES } from './data/lines';
import { STATIONS } from './data/stations';
import type {
  BlockSection,
  DiagramBunchingAlert,
  DiagramIncidentBand,
  DiagramPoint,
  DiagramTrainTrack,
  DirectionId,
  IncidentState,
  LineDiagramSnapshot,
  LineId,
  StationCrowdState,
  TrackNetwork,
  TrainState,
  TrainType,
} from './types';

const DEFAULT_SEGMENT_LENGTH_M = 1100;
const BASE_DWELL_SEC = 25;
const OVERTAKE_EXTRA_DWELL_SEC = 35;
const HIGH_CROWD_EXTRA_DWELL_SEC = 12;
const TURNBACK_DWELL_SEC = 90;
const BUNCHING_HEADWAY_THRESHOLD_SEC = 75;
const BUNCHING_HORIZON_SEC = 900;
const MAX_BUNCHING_ALERTS = 12;

function getNominalCruiseKmh(trainType: TrainType, lineMaxKmh: number): number {
  let factor = 0.72;
  switch (trainType) {
    case 'LIMITED_EXPRESS':
      factor = 0.92;
      break;
    case 'SPECIAL_RAPID':
      factor = 0.86;
      break;
    case 'COMMUTER_RAPID':
    case 'RAPID':
      factor = 0.8;
      break;
    case 'OUT_OF_SERVICE':
      factor = 0.68;
      break;
    case 'LOCAL':
    default:
      factor = 0.66;
      break;
  }
  return Math.max(30, Math.min(110, lineMaxKmh * factor));
}

function getSegmentMetrics(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
): { lengthM: number; limitKmh: number; suspended: boolean } {
  let totalLen = 0;
  let minLimit = Infinity;
  let found = 0;
  let suspended = false;
  for (const blk of Object.values(network.blocks)) {
    if (!blk.lineIds.includes(lineId)) continue;
    const match =
      (blk.fromStationId === fromStationId && blk.toStationId === toStationId) ||
      (blk.fromStationId === toStationId && blk.toStationId === fromStationId);
    if (!match) continue;
    found += 1;
    totalLen += Math.max(120, blk.lengthM || DEFAULT_SEGMENT_LENGTH_M);
    const blkLimit = blk.tsrSpeedKmh !== null ? Math.min(blk.baseSpeedLimitKmh, blk.tsrSpeedKmh) : blk.baseSpeedLimitKmh;
    if (blkLimit < minLimit) minLimit = blkLimit;
    if (blk.suspended) suspended = true;
  }
  if (found === 0) {
    return {
      lengthM: DEFAULT_SEGMENT_LENGTH_M,
      limitKmh: LINES[lineId]?.maxSpeedKmh ?? 90,
      suspended: false,
    };
  }
  // Blocks often cover both directions; divide sum by 2 when more than 1 direction matched
  const approxLen = found >= 2 ? Math.max(350, totalLen * 0.5) : totalLen;
  return {
    lengthM: approxLen,
    limitKmh: Number.isFinite(minLimit) ? Math.max(20, minLimit) : LINES[lineId]?.maxSpeedKmh ?? 90,
    suspended,
  };
}

/**
 * Computes a train's continuous station index coordinate along `lineId`.
 * Returns `null` if the train cannot be mapped onto `lineId`.
 */
export function computeTrainLinePosIdx(
  train: TrainState,
  lineId: LineId,
  blocks: Record<string, BlockSection>,
): number | null {
  const line = LINES[lineId];
  if (!line || line.stations.length === 0) return null;
  const n = line.stations.length;
  const idxMap = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    idxMap.set(line.stations[i], i);
  }

  // Exact current station stop
  if (train.currentStationId) {
    const exact = idxMap.get(train.currentStationId);
    if (exact !== undefined) return exact;
  }

  const blk = blocks[train.currentBlockId];
  if (blk) {
    const fi = idxMap.get(blk.fromStationId);
    const ti = idxMap.get(blk.toStationId);
    const frac = blk.lengthM > 0 ? Math.max(0, Math.min(1, train.blockProgressM / blk.lengthM)) : 0;
    if (fi !== undefined && ti !== undefined) {
      if (line.isLoop) {
        if (fi === n - 1 && ti === 0) {
          return fi + frac; // wraps toward N
        }
        if (fi === 0 && ti === n - 1) {
          return n - frac; // wraps backward from N to N-1
        }
      }
      return fi + (ti - fi) * frac;
    }
    if (fi !== undefined) return fi;
    if (ti !== undefined) return ti;
  }

  // Fallback for non-line junction blocks (e.g., hebikubo-jn)
  const routeSt = train.routeStations[Math.max(0, Math.min(train.routeStations.length - 1, train.routeStationIndex))];
  if (routeSt) {
    const ri = idxMap.get(routeSt);
    if (ri !== undefined) return ri;
  }
  if (train.nextStationId) {
    const ni = idxMap.get(train.nextStationId);
    if (ni !== undefined) return ni;
  }
  return null;
}

function buildIncidentBands(
  lineId: LineId,
  simTimeSec: number,
  incidents: IncidentState[],
  idxMap: Map<string, number>,
  isLoop: boolean,
  stationCount: number,
): DiagramIncidentBand[] {
  const bands: DiagramIncidentBand[] = [];
  for (const inc of incidents) {
    if (!inc.active || inc.resolved) continue;
    if (inc.lineId !== null && inc.lineId !== lineId) continue;

    const fromRaw = inc.stationId ? idxMap.get(inc.stationId) : undefined;
    const toRaw = inc.toStationId ? idxMap.get(inc.toStationId) : undefined;
    if (fromRaw === undefined && toRaw === undefined) continue;

    let fromIdx = fromRaw ?? toRaw!;
    let toIdx = toRaw ?? fromRaw!;

    // Keep wraparound band adjacent instead of spanning full loop height
    if (isLoop && Math.abs(toIdx - fromIdx) > stationCount * 0.5) {
      if (fromIdx === 0 && toIdx === stationCount - 1) {
        fromIdx = stationCount;
      } else if (fromIdx === stationCount - 1 && toIdx === 0) {
        toIdx = stationCount;
      }
    }

    const lo = Math.min(fromIdx, toIdx);
    const hi = Math.max(fromIdx, toIdx);
    const pad = lo === hi ? 0.32 : 0.12;
    bands.push({
      incidentId: inc.id,
      title: inc.title,
      fromPosIdx: Math.max(0, lo - pad),
      toPosIdx: Math.min(isLoop ? stationCount : stationCount - 1, hi + pad),
      startSec: simTimeSec,
      endSec: simTimeSec + Math.max(30, inc.remainingSec),
      severity: inc.severity,
      protectionRadio: Boolean(inc.protectionRadioActive),
    });
  }
  return bands;
}

function findBlockingBand(
  posIdx: number,
  arrivalSec: number,
  bands: DiagramIncidentBand[],
): DiagramIncidentBand | null {
  let latest: DiagramIncidentBand | null = null;
  for (const band of bands) {
    if (arrivalSec >= band.endSec) continue;
    if (posIdx >= band.fromPosIdx - 0.15 && posIdx <= band.toPosIdx + 0.15) {
      if (!latest || band.endSec > latest.endSec) {
        latest = band;
      }
    }
  }
  return latest;
}

export interface BuildLineDiagramParams {
  lineId: LineId;
  simTimeSec: number;
  horizonPastSec?: number;
  horizonFutureSec?: number;
  network: TrackNetwork;
  trains: TrainState[];
  incidents: IncidentState[];
  stationCrowds: Record<string, StationCrowdState>;
  stationHeld: Record<string, boolean>;
  trainHistory: ReadonlyMap<string, DiagramPoint[]>;
}

/**
 * Produces a complete 1-line mini-diagram snapshot (history + predicted paths +
 * incident bands + predicted bunching alerts).
 */
export function buildLineDiagramSnapshot(params: BuildLineDiagramParams): LineDiagramSnapshot {
  const {
    lineId,
    simTimeSec,
    horizonPastSec = 600,
    horizonFutureSec = 1500,
    network,
    trains,
    incidents,
    stationCrowds,
    stationHeld,
    trainHistory,
  } = params;

  const line = LINES[lineId];
  const isLoop = Boolean(line?.isLoop);
  const baseStations = line ? [...line.stations] : [];
  const stationIds = isLoop && baseStations.length > 0 ? [...baseStations, baseStations[0]] : baseStations;
  const maxPosIdx = Math.max(0, stationIds.length - 1);
  const baseCount = baseStations.length;

  const idxMap = new Map<string, number>();
  for (let i = 0; i < baseStations.length; i += 1) {
    idxMap.set(baseStations[i], i);
  }

  const windowStartSec = simTimeSec - horizonPastSec;
  const windowEndSec = simTimeSec + horizonFutureSec;

  const incidentBands = buildIncidentBands(
    lineId,
    simTimeSec,
    incidents,
    idxMap,
    isLoop,
    baseCount,
  );

  // Also collect active blocking incident bands that enforce track stop / protection radio
  const blockingBands = incidentBands.filter((b) => {
    const inc = incidents.find((i) => i.id === b.incidentId);
    return Boolean(inc && (inc.suspendsTrack || inc.protectionRadioActive || inc.severity === 'CRITICAL'));
  });

  const arrivalsByStationDir = new Map<string, Array<{ simTimeSec: number; trainNumber: string; posIdx: number }>>();
  const recordArrival = (stationId: string, direction: DirectionId, posIdx: number, tSec: number, trainNumber: string) => {
    if (tSec < simTimeSec || tSec > simTimeSec + BUNCHING_HORIZON_SEC) return;
    const key = `${stationId}:${direction}`;
    const list = arrivalsByStationDir.get(key);
    if (list) list.push({ simTimeSec: tSec, trainNumber, posIdx });
    else arrivalsByStationDir.set(key, [{ simTimeSec: tSec, trainNumber, posIdx }]);
  };

  const tracks: DiagramTrainTrack[] = [];
  const lineMaxKmh = line?.maxSpeedKmh ?? 90;

  for (const train of trains) {
    if (train.lineId !== lineId) continue;
    if (train.state === 'FINISHED' || train.state === 'CANCELLED') continue;

    const currentPosIdx = computeTrainLinePosIdx(train, lineId, network.blocks);
    if (currentPosIdx === null) continue;

    const rawHist = trainHistory.get(train.id) ?? [];
    const history: DiagramPoint[] = rawHist
      .filter((p) => p.simTimeSec >= windowStartSec && p.simTimeSec <= simTimeSec)
      .map((p) => ({ ...p }));

    const isDelayed = train.delaySec >= 180;
    const isHeldNow = train.state === 'HELD' || train.heldByDispatcher || train.state === 'FAULTED';

    // Ensure history connects seamlessly to current pose
    if (
      history.length === 0 ||
      Math.abs(history[history.length - 1].simTimeSec - simTimeSec) > 0.5
    ) {
      history.push({
        simTimeSec,
        posIdx: currentPosIdx,
        held: isHeldNow,
        delayed: isDelayed,
      });
    }

    const projected: DiagramPoint[] = [
      {
        simTimeSec,
        posIdx: currentPosIdx,
        held: isHeldNow,
        delayed: isDelayed,
      },
    ];

    let curTime = simTimeSec;
    let curPos = currentPosIdx;
    let overtakeDwellApplied = false;
    const cruiseKmh = getNominalCruiseKmh(train.trainType, lineMaxKmh);

    // 1. Immediate hold/fault plateau
    if (isHeldNow) {
      const blocking = findBlockingBand(curPos, curTime, blockingBands);
      const waitEnd = Math.min(windowEndSec, blocking ? blocking.endSec : curTime + 180);
      if (waitEnd > curTime) {
        curTime = waitEnd;
        projected.push({ simTimeSec: curTime, posIdx: curPos, held: true, delayed: true });
      }
    } else if (train.state === 'STOPPED_STATION' && train.dwellRemainingSec > 1) {
      curTime = Math.min(windowEndSec, curTime + train.dwellRemainingSec);
      projected.push({ simTimeSec: curTime, posIdx: curPos, delayed: isDelayed });
    }

    // 2. Forward station projection along train.routeStations
    const startRouteIdx = train.currentStationId
      ? Math.max(0, train.routeStationIndex + 1)
      : Math.max(0, Math.min(train.routeStations.length - 1, train.routeStationIndex + 1));

    let curStationId = train.currentStationId ?? train.routeStations[Math.max(0, train.routeStationIndex)] ?? baseStations[0];
    let turnbackHitStationId: string | null = null;
    let activeDir: DirectionId = train.direction;

    const projectSteps = (stationsSeq: string[], dir: DirectionId, allowTurnbackStop: boolean) => {
      for (const nextStId of stationsSeq) {
        if (curTime >= windowEndSec) break;
        const nextIdxRaw = idxMap.get(nextStId);
        if (nextIdxRaw === undefined) continue;

        let targetPos = nextIdxRaw;
        if (isLoop) {
          if (curPos >= baseCount - 1.1 && nextIdxRaw === 0 && dir === 'CW') {
            targetPos = baseCount;
          } else if (curPos <= 0.1 && nextIdxRaw === baseCount - 1 && dir === 'CCW') {
            curPos = baseCount;
            projected.push({ simTimeSec: curTime, posIdx: curPos, delayed: isDelayed });
          } else if (Math.abs(targetPos - curPos) > baseCount * 0.5) {
            // Wrap seam jump cleanly
            curPos = targetPos;
            projected.push({ simTimeSec: curTime, posIdx: curPos, delayed: isDelayed });
            continue;
          }
        }

        const seg = getSegmentMetrics(network, lineId, curStationId, nextStId);
        const effKmh = Math.max(20, Math.min(cruiseKmh, seg.limitKmh, train.cautionMode25 ? 25 : 999));
        const speedMs = (effKmh * 1000) / 3600;
        const travelSec = Math.max(24, seg.lengthM / speedMs);

        // Wait before entering an active blocking band
        const midPos = (curPos + targetPos) * 0.5;
        const blocking = findBlockingBand(midPos, curTime, blockingBands);
        if (blocking && curTime < blocking.endSec) {
          const waitUntil = Math.min(windowEndSec, blocking.endSec);
          curTime = waitUntil;
          projected.push({ simTimeSec: curTime, posIdx: curPos, held: true, delayed: true });
          if (curTime >= windowEndSec) break;
        }

        // Advance segment arrival
        curTime = Math.min(windowEndSec, curTime + travelSec);
        curPos = targetPos;
        projected.push({ simTimeSec: curTime, posIdx: curPos, delayed: isDelayed });
        recordArrival(nextStId, dir, curPos, curTime, train.trainNumber);

        // Wrap normalized loop position right after reaching N
        if (isLoop && curPos >= baseCount - 0.001) {
          curPos = 0;
        }

        curStationId = nextStId;
        if (curTime >= windowEndSec) break;

        // Check short-turn target
        if (allowTurnbackStop && train.shortTurnStationId && nextStId === train.shortTurnStationId) {
          turnbackHitStationId = nextStId;
          curTime = Math.min(windowEndSec, curTime + TURNBACK_DWELL_SEC);
          projected.push({ simTimeSec: curTime, posIdx: targetPos, held: true, delayed: isDelayed });
          break;
        }

        // Dwell time (extra for overtake or heavy crowd)
        let dwell = BASE_DWELL_SEC;
        const stDef = STATIONS[nextStId];
        if (!overtakeDwellApplied && train.yieldForOvertake && stDef && (stDef.isMajorHub || stDef.canTurnbackLines.includes(lineId))) {
          dwell += OVERTAKE_EXTRA_DWELL_SEC;
          overtakeDwellApplied = true;
        }
        const crowd = stationCrowds[nextStId];
        if (crowd && crowd.crowdPct >= 75) {
          dwell += HIGH_CROWD_EXTRA_DWELL_SEC;
        }
        if (stationHeld[nextStId]) {
          dwell += 60;
        }

        curTime = Math.min(windowEndSec, curTime + dwell);
        projected.push({ simTimeSec: curTime, posIdx: targetPos, delayed: isDelayed });

        // Reset curPos to 0 after dwell at loop wrap point
        if (isLoop && targetPos >= baseCount - 0.001) {
          curPos = 0;
        }
      }
    };

    const remainingRoute = train.routeStations.slice(startRouteIdx);
    projectSteps(remainingRoute, activeDir, true);

    // 3. V-bounce return trajectory after short-turn if autoTurnback !== false
    if (turnbackHitStationId && train.autoTurnback !== false && curTime < windowEndSec) {
      const turnIdx = idxMap.get(turnbackHitStationId);
      if (turnIdx !== undefined) {
        const revSeq: string[] = [];
        const isMovingUp = activeDir === 'DOWN' || activeDir === 'CW';
        if (isLoop) {
          for (let step = 1; step <= Math.min(6, baseCount - 1); step += 1) {
            const idx = isMovingUp
              ? (turnIdx - step + baseCount) % baseCount
              : (turnIdx + step) % baseCount;
            revSeq.push(baseStations[idx]);
          }
        } else if (isMovingUp) {
          for (let idx = turnIdx - 1; idx >= 0; idx -= 1) revSeq.push(baseStations[idx]);
        } else {
          for (let idx = turnIdx + 1; idx < baseCount; idx += 1) revSeq.push(baseStations[idx]);
        }
        const revDir: DirectionId =
          activeDir === 'DOWN'
            ? 'UP'
            : activeDir === 'UP'
              ? 'DOWN'
              : activeDir === 'CW'
                ? 'CCW'
                : 'CW';
        activeDir = revDir;
        curPos = Math.max(0, Math.min(maxPosIdx, turnIdx));
        projectSteps(revSeq, revDir, false);
      }
    }

    tracks.push({
      trainId: train.id,
      trainNumber: train.trainNumber,
      lineId,
      direction: train.direction,
      trainType: train.trainType,
      delayMin: Math.floor(train.delaySec / 60),
      state: train.state,
      isExtra: Boolean(train.isExtra),
      shortTurnStationId: train.shortTurnStationId,
      yieldForOvertake: Boolean(train.yieldForOvertake),
      currentPosIdx,
      history,
      projected,
    });
  }

  // 4. Predicted headway bunching alerts (<= 75s consecutive same-dir arrivals)
  const bunchingAlerts: DiagramBunchingAlert[] = [];
  for (const [key, list] of arrivalsByStationDir.entries()) {
    if (list.length < 2) continue;
    const [stationId, direction] = key.split(':') as [string, DirectionId];
    list.sort((a, b) => a.simTimeSec - b.simTimeSec);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1];
      const cur = list[i];
      if (prev.trainNumber === cur.trainNumber) continue;
      const headwaySec = Math.round(cur.simTimeSec - prev.simTimeSec);
      if (headwaySec >= 0 && headwaySec <= BUNCHING_HEADWAY_THRESHOLD_SEC) {
        bunchingAlerts.push({
          stationId,
          posIdx: cur.posIdx,
          simTimeSec: cur.simTimeSec,
          direction,
          trainNumbers: [prev.trainNumber, cur.trainNumber],
          headwaySec,
        });
        if (bunchingAlerts.length >= MAX_BUNCHING_ALERTS) break;
      }
    }
    if (bunchingAlerts.length >= MAX_BUNCHING_ALERTS) break;
  }

  return {
    lineId,
    isLoop,
    simTimeSec,
    windowStartSec,
    windowEndSec,
    stationIds,
    tracks,
    incidentBands,
    bunchingAlerts,
    stationCrowds,
    stationHeld,
  };
}
