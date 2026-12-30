/**
 * TOKYO ATOS-23 — Signaling, ATC & Electronic Interlocking Tests
 *
 * Verifies D-ATC notches and braking-curve stopping safety, ATS-P 5-aspect
 * speed limits and propagation, TSR capping, station-hold starter/entry
 * semantics, degraded signal-failure entry, StationSignalDef aspect sync,
 * Hebikubo diamond-crossing mutual exclusion, turnout lock/release safety,
 * junction priority resolution, PRC faulted-platform fallback, and exclusive
 * block occupancy.
 */

import { describe, expect, it } from 'vitest';
import { buildTrackNetwork, getSegmentBlocks } from '../sim/data/tracks';
import {
  autoSetStationRoutePRC,
  isRouteConflicting,
  releaseRoute,
  requestRoute,
  resolveHebikuboPriority,
  selectBestPlatformForTrain,
  setJunctionPriority,
  toggleSignalHold,
} from '../sim/interlocking';
import { occupyBlockExclusive, stepTrainPhysics } from '../sim/physics';
import {
  aspectToSpeedLimitKmh,
  ATC_NOTCHES,
  canEnterBlock,
  computeAtcLimitKmh,
  evaluateAllBlockSignals,
  formatSignalIndication,
  getTrainEffectiveSignal,
} from '../sim/signaling';
import type { BlockSection, LineId, TrackNetwork, TrainState } from '../sim/types';

function makeDummyTrain(overrides: Partial<TrainState> & { id: string }): TrainState {
  return {
    trainNumber: '1001A',
    lineId: 'JO',
    direction: 'DOWN',
    trainType: 'RAPID',
    rollingStockId: 'e235-1000',
    carCount: 15,
    lengthM: 300,
    originName: '千葉',
    destinationName: '逗子',
    routeStations: ['shinagawa', 'hebikubo-jn', 'nishi-oi'],
    routeStationIndex: 0,
    stops: [],
    scheduledDepartureSec: 28800,
    currentBlockId: '',
    blockProgressM: 0,
    occupiedBlockIds: [],
    speedKmh: 0,
    targetSpeedKmh: 0,
    maxSpeedKmh: 120,
    aspect: 'G',
    atcLimitKmh: 120,
    state: 'RUNNING',
    currentStationId: null,
    nextStationId: null,
    assignedPlatformId: null,
    dwellRemainingSec: 0,
    delaySec: 0,
    heldByDispatcher: false,
    holdStationId: null,
    shortTurnStationId: null,
    autoTurnback: false,
    yieldForOvertake: false,
    isExtra: false,
    cautionMode25: false,
    faultRemainingSec: 0,
    turnbackPending: false,
    mapX: 0,
    mapY: 0,
    headingRad: 0,
    distanceTraveledM: 0,
    ...overrides,
  };
}

function makeChainNetwork(blockCount: number, lengthM = 400, baseSpeedLimitKmh = 100): TrackNetwork {
  const blocks: Record<string, BlockSection> = {};
  const blockOrder: string[] = [];
  for (let i = 0; i < blockCount; i += 1) {
    const id = `JC:DOWN:TEST:B${i}`;
    blocks[id] = {
      id,
      corridorId: 'JC:DOWN:TEST',
      lineIds: ['JC'],
      fromStationId: 'tokyo',
      toStationId: 'kanda',
      direction: 'DOWN',
      orderIndex: i,
      lengthM,
      baseSpeedLimitKmh,
      tsrSpeedKmh: null,
      suspended: false,
      signalFailed: false,
      occupiedByTrainIds: [],
      aspect: 'G',
      atcLimitKmh: baseSpeedLimitKmh,
      nextBlockIds: i < blockCount - 1 ? [`JC:DOWN:TEST:B${i + 1}`] : [],
      prevBlockIds: i > 0 ? [`JC:DOWN:TEST:B${i - 1}`] : [],
      startProgress: i / blockCount,
      endProgress: (i + 1) / blockCount,
      startX: i * 10,
      startY: 0,
      endX: (i + 1) * 10,
      endY: 0,
    };
    blockOrder.push(id);
  }
  return {
    blocks,
    blockOrder,
    corridorBlocks: { 'JC:DOWN:TEST': [...blockOrder] },
    stationLayouts: {},
    depots: {} as TrackNetwork['depots'],
    junctionPriority: {},
    sectionKeys: [],
  };
}

describe('Signaling & ATC Evaluation', () => {
  it('defines exact ATC_NOTCHES and computes safe stopping-margin limits across distances', () => {
    expect([...ATC_NOTCHES]).toEqual([0, 15, 25, 45, 60, 75, 90]);

    // Edge / invalid cases
    expect(computeAtcLimitKmh(0, 90)).toBe(0);
    expect(computeAtcLimitKmh(-50, 90)).toBe(0);
    expect(computeAtcLimitKmh(500, 0)).toBe(0);
    expect(computeAtcLimitKmh(Number.NaN, 90)).toBe(0);
    expect(computeAtcLimitKmh(Number.POSITIVE_INFINITY, 90)).toBe(0);

    // Monotonicity and valid notch membership + stopping distance invariant
    const decel = 2.8;
    let prev = 0;
    for (const dist of [1, 10, 30, 80, 150, 250, 400, 600, 1000, 2000]) {
      const limit = computeAtcLimitKmh(dist, 90, decel);
      expect(ATC_NOTCHES).toContain(limit);
      expect(limit).toBeGreaterThanOrEqual(prev);
      prev = limit;

      // Kinematic stopping distance v^2 / (7.2 * a) must strictly fit inside dist
      const stoppingDistM = (limit * limit) / (7.2 * decel);
      expect(stoppingDistM).toBeLessThanOrEqual(dist);
    }

    // Caps at supplied maxSpeedKmh
    expect(computeAtcLimitKmh(2000, 45)).toBe(45);
    expect(computeAtcLimitKmh(2000, 25)).toBe(25);
    expect(computeAtcLimitKmh(2000, 90)).toBe(90);
  });

  it('maps all 5 ATS-P aspects to exact speed limits', () => {
    expect(aspectToSpeedLimitKmh('R', 120)).toBe(0);
    expect(aspectToSpeedLimitKmh('YY', 120)).toBe(25);
    expect(aspectToSpeedLimitKmh('Y', 120)).toBe(45);
    expect(aspectToSpeedLimitKmh('YG', 120)).toBe(75);
    expect(aspectToSpeedLimitKmh('G', 120)).toBe(120);
    expect(aspectToSpeedLimitKmh('G', 90)).toBe(90);
    expect(aspectToSpeedLimitKmh('G', Number.NaN)).toBe(0);
    expect(aspectToSpeedLimitKmh('G', -10)).toBe(0);
  });

  it('enforces canEnterBlock safety rules including degraded signalFailed caution entry', () => {
    const net = makeChainNetwork(1);
    const blk = net.blocks['JC:DOWN:TEST:B0'];

    // Free normal block allows entry
    expect(canEnterBlock(blk, 'T1', false)).toBe(true);

    // Suspended blocks always reject entry
    blk.suspended = true;
    expect(canEnterBlock(blk, 'T1', false)).toBe(false);
    blk.suspended = false;

    // Station held blocks entry
    expect(canEnterBlock(blk, 'T1', true)).toBe(false);

    // Occupied by another train rejects entry, same train allows idempotent check
    blk.occupiedByTrainIds = ['T2'];
    expect(canEnterBlock(blk, 'T1', false)).toBe(false);
    expect(canEnterBlock(blk, 'T2', false)).toBe(true);

    // Degraded signalFailed block allows unoccupied caution entry, blocks if occupied/suspended/held
    blk.occupiedByTrainIds = [];
    blk.signalFailed = true;
    expect(canEnterBlock(blk, 'T1', false)).toBe(true);
    expect(canEnterBlock(blk, 'T1', true)).toBe(false);
    blk.suspended = true;
    expect(canEnterBlock(blk, 'T1', false)).toBe(false);
    blk.suspended = false;
    blk.occupiedByTrainIds = ['T2'];
    expect(canEnterBlock(blk, 'T1', false)).toBe(false);
  });

  it('propagates 5 ATS-P aspects (R -> YY -> Y -> YG -> G) and applies TSR caps', () => {
    const net = makeChainNetwork(6, 500, 100);
    const occBlk = net.blocks['JC:DOWN:TEST:B5'];
    occBlk.occupiedByTrainIds = ['T1'];
    const t1 = makeDummyTrain({
      id: 'T1',
      lineId: 'JC',
      currentBlockId: occBlk.id,
      occupiedBlockIds: [occBlk.id],
      state: 'RUNNING',
    });

    evaluateAllBlockSignals(net, { T1: t1 }, {});

    expect(net.blocks['JC:DOWN:TEST:B5'].aspect).toBe('R');
    expect(net.blocks['JC:DOWN:TEST:B5'].atcLimitKmh).toBe(0);
    expect(net.blocks['JC:DOWN:TEST:B4'].aspect).toBe('YY');
    expect(net.blocks['JC:DOWN:TEST:B4'].atcLimitKmh).toBeLessThanOrEqual(25);
    expect(net.blocks['JC:DOWN:TEST:B3'].aspect).toBe('Y');
    expect(net.blocks['JC:DOWN:TEST:B3'].atcLimitKmh).toBeLessThanOrEqual(45);
    expect(net.blocks['JC:DOWN:TEST:B2'].aspect).toBe('YG');
    expect(net.blocks['JC:DOWN:TEST:B2'].atcLimitKmh).toBeLessThanOrEqual(75);
    expect(net.blocks['JC:DOWN:TEST:B1'].aspect).toBe('G');
    expect(net.blocks['JC:DOWN:TEST:B0'].aspect).toBe('G');

    // Apply TSR=40 on B0 and verify speed cap & aspect downgrade to Y
    net.blocks['JC:DOWN:TEST:B0'].tsrSpeedKmh = 40;
    evaluateAllBlockSignals(net, { T1: t1 }, {});
    expect(net.blocks['JC:DOWN:TEST:B0'].aspect).toBe('Y');
    expect(net.blocks['JC:DOWN:TEST:B0'].atcLimitKmh).toBeLessThanOrEqual(40);

    // Apply signalFailed on unoccupied B1 -> YY / <= 25 km/h
    net.blocks['JC:DOWN:TEST:B1'].signalFailed = true;
    evaluateAllBlockSignals(net, { T1: t1 }, {});
    expect(net.blocks['JC:DOWN:TEST:B1'].aspect).toBe('YY');
    expect(net.blocks['JC:DOWN:TEST:B1'].atcLimitKmh).toBeLessThanOrEqual(25);
  });

  it('sets stationHeld starter signals to R while allowing empty platform caution entry (YY)', () => {
    const net = buildTrackNetwork();
    const layout = net.stationLayouts['gotanda'];
    const plat = layout.platforms[0];
    const platBlk = net.blocks[plat.blockId];

    evaluateAllBlockSignals(net, {}, { gotanda: true });

    // Empty platform under station hold permits YY caution entry
    expect(platBlk.aspect).toBe('YY');
    expect(platBlk.atcLimitKmh).toBeLessThanOrEqual(25);

    // Starter signals at held station show R
    const starters = layout.signals.filter((s) => s.kind === 'STARTER');
    expect(starters.length).toBeGreaterThan(0);
    for (const sig of starters) {
      expect(sig.aspect).toBe('R');
    }

    // Releasing station hold restores normal aspect
    evaluateAllBlockSignals(net, {}, { gotanda: false });
    expect(platBlk.aspect).toBe('G');
    for (const sig of starters) {
      expect(sig.aspect).not.toBe('R');
    }
  });

  it('syncs StationSignalDef aspects with dispatcher hold and conflicting route locks', () => {
    const net = buildTrackNetwork();
    const hebikubo = net.stationLayouts['hebikubo-jn'];
    const joUpSig = hebikubo.signals.find((s) => s.id === 'SIG_H_JO_UP')!;
    const jsDnSig = hebikubo.signals.find((s) => s.id === 'SIG_H_JS_DN')!;

    // Baseline: free junction signals are not Red
    evaluateAllBlockSignals(net, {}, {});
    expect(joUpSig.aspect).not.toBe('R');
    expect(jsDnSig.aspect).not.toBe('R');

    // Lock JO_UP -> conflicting JS_DN home signal turns R
    const lockRes = requestRoute(net, 'hebikubo-jn', 'R_JO_UP', 'TRAIN_JO_1');
    expect(lockRes.ok).toBe(true);
    evaluateAllBlockSignals(net, {}, {});
    expect(jsDnSig.aspect).toBe('R');

    // Release JO_UP -> JS_DN clears again
    releaseRoute(net, 'hebikubo-jn', 'R_JO_UP', 'TRAIN_JO_1');
    evaluateAllBlockSignals(net, {}, {});
    expect(jsDnSig.aspect).not.toBe('R');

    // Manual signal hold forces aspect to R even when route is clear
    const holdRes = toggleSignalHold(net, 'hebikubo-jn', 'SIG_H_JS_DN', true);
    expect(holdRes.ok).toBe(true);
    evaluateAllBlockSignals(net, {}, {});
    expect(jsDnSig.aspect).toBe('R');

    toggleSignalHold(net, 'hebikubo-jn', 'SIG_H_JS_DN', false);
    evaluateAllBlockSignals(net, {}, {});
    expect(jsDnSig.aspect).not.toBe('R');
  });

  it('evaluates getTrainEffectiveSignal across held, faulted, TSR, caution25, and station-held starter states', () => {
    const net = buildTrackNetwork();
    const layout = net.stationLayouts['gotanda'];
    const plat = layout.platforms[0];
    const platBlk = net.blocks[plat.blockId];
    const nextSeg = getSegmentBlocks(net, 'JY', 'gotanda', 'meguro', 'CW')[0];

    const train = makeDummyTrain({
      id: 'JY_T1',
      lineId: 'JY',
      direction: 'CW',
      maxSpeedKmh: 90,
      currentBlockId: platBlk.id,
      occupiedBlockIds: [platBlk.id],
      state: 'STOPPED_STATION',
    });

    evaluateAllBlockSignals(net, { JY_T1: train }, {});

    // Normal departure clear
    let sig = getTrainEffectiveSignal(train, net, {}, nextSeg);
    expect(sig.canProceed).toBe(true);
    expect(sig.limitKmh).toBeGreaterThan(25);

    // Station hold blocks departure
    sig = getTrainEffectiveSignal(train, net, { gotanda: true }, nextSeg);
    expect(sig.canProceed).toBe(false);
    expect(sig.aspect).toBe('R');
    expect(sig.limitKmh).toBe(0);

    // Dispatcher hold blocks train immediately
    train.heldByDispatcher = true;
    sig = getTrainEffectiveSignal(train, net, {}, nextSeg);
    expect(sig.canProceed).toBe(false);
    expect(sig.aspect).toBe('R');
    train.heldByDispatcher = false;

    // Caution 25km/h caps limit to 25 and aspect to YY
    train.cautionMode25 = true;
    sig = getTrainEffectiveSignal(train, net, {}, nextSeg);
    expect(sig.canProceed).toBe(true);
    expect(sig.limitKmh).toBeLessThanOrEqual(25);
    expect(sig.aspect).toBe('YY');
    train.cautionMode25 = false;

    // TSR on next block caps speed
    nextSeg.tsrSpeedKmh = 35;
    evaluateAllBlockSignals(net, { JY_T1: train }, {});
    sig = getTrainEffectiveSignal(train, net, {}, nextSeg);
    expect(sig.canProceed).toBe(true);
    expect(sig.limitKmh).toBeLessThanOrEqual(35);
    nextSeg.tsrSpeedKmh = null;

    // FAULTED train cannot proceed
    train.state = 'FAULTED';
    sig = getTrainEffectiveSignal(train, net, {}, nextSeg);
    expect(sig.canProceed).toBe(false);
    expect(sig.aspect).toBe('R');

    // Home signal hold blocks approaching train from entering platform
    train.state = 'RUNNING';
    train.currentBlockId = nextSeg.id;
    const homeSig = layout.signals.find((s) => s.kind === 'HOME' && s.linkedPlatformId === plat.id)!;
    homeSig.heldByDispatcher = true;
    sig = getTrainEffectiveSignal(train, net, {}, platBlk);
    expect(sig.canProceed).toBe(false);
    expect(sig.aspect).toBe('R');
  });
});

describe('Electronic Interlocking & PRC', () => {
  it('enforces Hebikubo diamond crossing mutual exclusion between JO and JS', () => {
    const net = buildTrackNetwork();
    const layout = net.stationLayouts['hebikubo-jn'];

    const resJo = requestRoute(net, 'hebikubo-jn', 'R_JO_UP', 'T_JO');
    expect(resJo.ok).toBe(true);
    expect(isRouteConflicting(layout, 'R_JS_DN', 'T_JS', net)).toBe(true);

    // Requesting conflicting JS diamond route must fail with clear error
    const resJs = requestRoute(net, 'hebikubo-jn', 'R_JS_DN', 'T_JS');
    expect(resJs.ok).toBe(false);
    expect(resJs.reason).toBeDefined();
    expect(resJs.code).toBe('DIAMOND_CONFLICT');

    // Releasing JO route unlocks JS route
    releaseRoute(net, 'hebikubo-jn', 'R_JO_UP', 'T_JO');
    const resJsAfter = requestRoute(net, 'hebikubo-jn', 'R_JS_DN', 'T_JS');
    expect(resJsAfter.ok).toBe(true);

    // Reverse exclusion: JO_DN conflicts with locked JS_DN
    const resJoDn = requestRoute(net, 'hebikubo-jn', 'R_JO_DN', 'T_JO_DN');
    expect(resJoDn.ok).toBe(false);
    expect(resJoDn.code).toBe('DIAMOND_CONFLICT');
  });

  it('safely locks and releases turnouts only when no other locked route holds them', () => {
    const net = buildTrackNetwork();
    const layout = net.stationLayouts['hebikubo-jn'];
    const turnout = layout.turnouts.find((t) => t.id === 'T_JO_MERGE')!;

    expect(turnout.locked).toBe(false);

    // Lock R_JO_DN (uses T_JO_MERGE NORMAL)
    expect(requestRoute(net, 'hebikubo-jn', 'R_JO_DN', 'T_JO').ok).toBe(true);
    expect(turnout.locked).toBe(true);
    expect(turnout.position).toBe('NORMAL');

    // Also lock RS_JO_DN by same train (shares T_JO_MERGE NORMAL)
    expect(requestRoute(net, 'hebikubo-jn', 'RS_JO_DN', 'T_JO').ok).toBe(true);

    // Wrong trainId cannot release T_JO's route
    releaseRoute(net, 'hebikubo-jn', 'R_JO_DN', 'OTHER_TRAIN');
    expect(layout.routes.find((r) => r.id === 'R_JO_DN')?.locked).toBe(true);

    // Releasing R_JO_DN keeps turnout locked because RS_JO_DN still holds it
    releaseRoute(net, 'hebikubo-jn', 'R_JO_DN', 'T_JO');
    expect(turnout.locked).toBe(true);
    expect(turnout.lockedByRouteId).toBe('RS_JO_DN');

    // Releasing final route unlocks turnout cleanly
    releaseRoute(net, 'hebikubo-jn', 'RS_JO_DN', 'T_JO');
    expect(turnout.locked).toBe(false);
    expect(turnout.lockedByRouteId).toBeNull();
  });

  it('honors FIFO, JO_PRIORITY, and JS_PRIORITY in resolveHebikuboPriority', () => {
    const net = buildTrackNetwork();
    const joApproach = getSegmentBlocks(net, 'JO', 'shinagawa', 'hebikubo-jn', 'DOWN');
    const jsApproach = getSegmentBlocks(net, 'JS', 'osaki', 'hebikubo-jn', 'DOWN');

    const trainJo = makeDummyTrain({
      id: 'T_JO',
      lineId: 'JO',
      direction: 'DOWN',
      currentBlockId: joApproach[0].id,
      blockProgressM: 50,
      state: 'RUNNING',
      delaySec: 0,
    });
    const trainJs = makeDummyTrain({
      id: 'T_JS',
      lineId: 'JS',
      direction: 'DOWN',
      currentBlockId: jsApproach[jsApproach.length - 1].id,
      blockProgressM: 250,
      state: 'WAITING_SIGNAL',
      delaySec: 120,
    });

    // FIFO: JS is already waiting closer to junction
    setJunctionPriority(net, 'hebikubo-jn', 'FIFO');
    expect(resolveHebikuboPriority(net, trainJo, trainJs).id).toBe('T_JS');

    // JO_PRIORITY overrides FIFO even though JS is closer & waiting
    setJunctionPriority(net, 'hebikubo-jn', 'JO_PRIORITY');
    expect(resolveHebikuboPriority(net, trainJo, trainJs).id).toBe('T_JO');
    expect(resolveHebikuboPriority(net, trainJs, trainJo).id).toBe('T_JO');

    // JS_PRIORITY chooses JS regardless of argument order
    setJunctionPriority(net, 'hebikubo-jn', 'JS_PRIORITY');
    expect(resolveHebikuboPriority(net, trainJo, trainJs).id).toBe('T_JS');
    expect(resolveHebikuboPriority(net, trainJs, trainJo).id).toBe('T_JS');
  });

  it('falls back to a healthy alternate platform when the preferred platform is faulted', () => {
    const net = buildTrackNetwork();
    const shinjuku = net.stationLayouts['shinjuku'];
    const jcDownPlats = shinjuku.platforms.filter(
      (p) => p.lineIds.includes('JC') && p.directions.includes('DOWN'),
    );
    expect(jcDownPlats.length).toBeGreaterThanOrEqual(2);

    const primary = jcDownPlats.find((p) => p.id === 'JC_11') ?? jcDownPlats[0];
    const train = makeDummyTrain({
      id: 'JC_FB',
      lineId: 'JC',
      direction: 'DOWN',
      lengthM: 200,
      routeStations: ['yotsuya', 'shinjuku', 'nakano'],
      routeStationIndex: 0,
      currentBlockId: getSegmentBlocks(net, 'JC', 'yotsuya', 'shinjuku', 'DOWN').slice(-1)[0].id,
    });

    // Preferred healthy platform is chosen first
    const firstChoice = selectBestPlatformForTrain(net, 'shinjuku', train, primary.id);
    expect(firstChoice?.id).toBe(primary.id);

    // Fault the preferred platform -> PRC falls back to another compatible healthy platform
    primary.faulted = true;
    const fallback = selectBestPlatformForTrain(net, 'shinjuku', train, primary.id);
    expect(fallback).not.toBeNull();
    expect(fallback?.id).not.toBe(primary.id);
    expect(fallback?.lineIds).toContain('JC');
    expect(fallback?.faulted).toBe(false);

    const prcRes = autoSetStationRoutePRC(net, 'shinjuku', train, 'APPROACH', primary.id);
    expect(prcRes.ok).toBe(true);
    expect(prcRes.platformId).toBe(fallback?.id);
  });

  it('guarantees zero dual-train occupancy via occupyBlockExclusive', () => {
    const net = makeChainNetwork(1);
    const blk = net.blocks['JC:DOWN:TEST:B0'];

    expect(occupyBlockExclusive(blk, 'T1')).toBe(true);
    expect(blk.occupiedByTrainIds).toEqual(['T1']);

    // Idempotent for same train
    expect(occupyBlockExclusive(blk, 'T1')).toBe(true);
    expect(blk.occupiedByTrainIds).toEqual(['T1']);

    // Rejects any second train strictly
    expect(occupyBlockExclusive(blk, 'T2')).toBe(false);
    expect(blk.occupiedByTrainIds).toEqual(['T1']);

    // Rejects even unoccupied suspended block
    blk.occupiedByTrainIds = [];
    blk.suspended = true;
    expect(occupyBlockExclusive(blk, 'T3')).toBe(false);
    expect(blk.occupiedByTrainIds).toEqual([]);
  });
});

describe('Upgrade v4: Signal Indication Formatting & Between-Station Stop Timer', () => {
  it('formats D-ATC (JY, JK) and CS-ATC (JL) indications with notch snapping, R -> 00 停, NaN guard, and colors', () => {
    const atcLines: Array<{ lineId: LineId; system: 'D-ATC' | 'CS-ATC' }> = [
      { lineId: 'JY', system: 'D-ATC' },
      { lineId: 'JK', system: 'D-ATC' },
      { lineId: 'JL', system: 'CS-ATC' },
    ];

    for (const { lineId, system } of atcLines) {
      // R always forces 00 / 00 停 / red regardless of limit
      const red = formatSignalIndication(lineId, 'R', 90);
      expect(red).toEqual({
        system,
        isAtc: true,
        code: '00',
        shortLabel: '00 停',
        fullLabel: `${system} 00 (停止)`,
        color: '#EF4444',
        speedKmh: 0,
      });

      // Notch snapping (e.g. 74 -> 60) and boundary mapping + colors
      const cases: Array<{ limit: number; expectedNotch: number; expectedColor: string; expectedCode: string; expectedShort: string }> = [
        { limit: 74, expectedNotch: 60, expectedColor: '#A3E635', expectedCode: '60', expectedShort: '60' },
        { limit: 90, expectedNotch: 90, expectedColor: '#22C55E', expectedCode: '90', expectedShort: '90' },
        { limit: 120, expectedNotch: 90, expectedColor: '#22C55E', expectedCode: '90', expectedShort: '90' },
        { limit: 75, expectedNotch: 75, expectedColor: '#A3E635', expectedCode: '75', expectedShort: '75' },
        { limit: 59, expectedNotch: 45, expectedColor: '#FACC15', expectedCode: '45', expectedShort: '45' },
        { limit: 45, expectedNotch: 45, expectedColor: '#FACC15', expectedCode: '45', expectedShort: '45' },
        { limit: 44, expectedNotch: 25, expectedColor: '#F97316', expectedCode: '25', expectedShort: '25' },
        { limit: 24, expectedNotch: 15, expectedColor: '#F97316', expectedCode: '15', expectedShort: '15' },
        { limit: 14, expectedNotch: 0, expectedColor: '#EF4444', expectedCode: '00', expectedShort: '00 停' },
      ];
      for (const tc of cases) {
        const ind = formatSignalIndication(lineId, 'G', tc.limit);
        expect(ind.system).toBe(system);
        expect(ind.isAtc).toBe(true);
        expect(ind.speedKmh).toBe(tc.expectedNotch);
        expect(ind.code).toBe(tc.expectedCode);
        expect(ind.shortLabel).toBe(tc.expectedShort);
        expect(ind.color).toBe(tc.expectedColor);
        expect(ind.fullLabel).toBe(
          `${system} ${tc.expectedCode} (${tc.expectedNotch === 0 ? '停止' : `${tc.expectedNotch}km/h`})`,
        );
      }

      // NaN / non-finite / negative safety guards
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -30, 0]) {
        const guarded = formatSignalIndication(lineId, 'G', bad);
        expect(guarded.code).toBe('00');
        expect(guarded.shortLabel).toBe('00 停');
        expect(guarded.speedKmh).toBe(0);
        expect(guarded.color).toBe('#EF4444');
        expect(Number.isFinite(guarded.speedKmh)).toBe(true);
      }
    }
  });

  it('formats ATS-P lines (JC, JO, JT, JB, JJ, JA, JS, JE) with 5 color-light aspects, Japanese labels, and NaN guard', () => {
    const atsLines: LineId[] = ['JC', 'JO', 'JT', 'JB', 'JJ', 'JA', 'JS', 'JE'];
    const aspectExpectations = [
      { aspect: 'G' as const, label: '進行', color: '#22C55E', limit: 110, speed: 110 },
      { aspect: 'YG' as const, label: '減速', color: '#A3E635', limit: 75, speed: 75 },
      { aspect: 'Y' as const, label: '注意', color: '#FACC15', limit: 45, speed: 45 },
      { aspect: 'YY' as const, label: '警戒', color: '#F97316', limit: 25, speed: 25 },
      { aspect: 'R' as const, label: '停止', color: '#EF4444', limit: 90, speed: 0 },
    ];

    for (const lineId of atsLines) {
      for (const exp of aspectExpectations) {
        const ind = formatSignalIndication(lineId, exp.aspect, exp.limit);
        expect(ind).toEqual({
          system: 'ATS-P',
          isAtc: false,
          code: exp.aspect,
          shortLabel: exp.aspect,
          fullLabel: `ATS-P ${exp.aspect} (${exp.label})`,
          color: exp.color,
          speedKmh: exp.speed,
        });
      }

      // NaN / negative guards
      const nanInd = formatSignalIndication(lineId, 'Y', Number.NaN);
      expect(nanInd.system).toBe('ATS-P');
      expect(nanInd.isAtc).toBe(false);
      expect(nanInd.code).toBe('Y');
      expect(nanInd.color).toBe('#FACC15');
      expect(nanInd.speedKmh).toBe(0);

      const negInd = formatSignalIndication(lineId, 'YG', -15);
      expect(negInd.speedKmh).toBe(0);
    }
  });

  it('accumulates betweenStationStoppedSec while WAITING_SIGNAL/HELD between stations and resets at >= 5 km/h or platform arrival', () => {
    const net = buildTrackNetwork();
    const segBlocks = getSegmentBlocks(net, 'JY', 'osaki', 'gotanda', 'CW');
    expect(segBlocks.length).toBeGreaterThanOrEqual(1);
    const blk = segBlocks[0];
    const nextSegOrPlatId =
      segBlocks.length > 1
        ? segBlocks[1].id
        : net.stationLayouts['gotanda'].platforms.find(
            (p) => p.lineIds.includes('JY') && p.directions.includes('CW'),
          )!.blockId;
    const blockerBlk = net.blocks[nextSegOrPlatId];

    // 1) Accumulate under WAITING_SIGNAL at block end while next block is occupied
    blockerBlk.occupiedByTrainIds = ['BLOCKER'];
    const blocker = makeDummyTrain({
      id: 'BLOCKER',
      lineId: 'JY',
      direction: 'CW',
      currentBlockId: blockerBlk.id,
      occupiedBlockIds: [blockerBlk.id],
      state: 'HELD',
    });

    const train = makeDummyTrain({
      id: 'JY_WAIT',
      lineId: 'JY',
      direction: 'CW',
      maxSpeedKmh: 90,
      lengthM: 220,
      routeStations: ['osaki', 'gotanda', 'meguro'],
      routeStationIndex: 0,
      stops: [
        { stationId: 'osaki', arrivalOffsetSec: 0, departureOffsetSec: 0, dwellSec: 0 },
        { stationId: 'gotanda', arrivalOffsetSec: 90, departureOffsetSec: 115, dwellSec: 25 },
        { stationId: 'meguro', arrivalOffsetSec: 210, departureOffsetSec: 235, dwellSec: 25 },
      ],
      currentBlockId: blk.id,
      blockProgressM: blk.lengthM,
      occupiedBlockIds: [blk.id],
      speedKmh: 0,
      state: 'WAITING_SIGNAL',
      betweenStationStoppedSec: 0,
    });
    blk.occupiedByTrainIds = [train.id];
    const trains = { [train.id]: train, [blocker.id]: blocker };
    evaluateAllBlockSignals(net, trains, {});

    for (let i = 0; i < 40; i += 1) {
      stepTrainPhysics(train, 0.5, 28800 + i * 0.5, net, trains, {});
    }
    expect(train.state).toBe('WAITING_SIGNAL');
    expect(train.betweenStationStoppedSec).toBeCloseTo(20, 4);

    // 2) Accumulate further under HELD mid-block
    train.state = 'HELD';
    train.heldByDispatcher = true;
    train.blockProgressM = Math.max(0, blk.lengthM * 0.4);
    for (let i = 0; i < 10; i += 1) {
      stepTrainPhysics(train, 1.0, 28820 + i, net, trains, {});
    }
    expect(train.betweenStationStoppedSec).toBeCloseTo(30, 4);

    // 3) Clear obstruction and release hold -> accelerating to >= 5 km/h resets timer to 0
    blockerBlk.occupiedByTrainIds = [];
    delete trains[blocker.id];
    train.heldByDispatcher = false;
    train.state = 'RUNNING';
    evaluateAllBlockSignals(net, trains, {});

    for (let i = 0; i < 20 && train.speedKmh < 5; i += 1) {
      stepTrainPhysics(train, 0.5, 28830 + i * 0.5, net, trains, {});
    }
    expect(train.speedKmh).toBeGreaterThanOrEqual(5);
    expect(train.betweenStationStoppedSec).toBe(0);

    // 4) Reaching a platform resets betweenStationStoppedSec to 0
    const gotandaPlat = net.stationLayouts['gotanda'].platforms.find(
      (p) => p.lineIds.includes('JY') && p.directions.includes('CW'),
    )!;
    const platBlk = net.blocks[gotandaPlat.blockId];
    blk.occupiedByTrainIds = [];
    platBlk.occupiedByTrainIds = [train.id];
    gotandaPlat.occupiedByTrainId = train.id;
    train.currentBlockId = platBlk.id;
    train.occupiedBlockIds = [platBlk.id];
    train.blockProgressM = Math.min(platBlk.lengthM, Math.max(platBlk.lengthM * 0.65, train.lengthM));
    train.speedKmh = 2;
    train.state = 'RUNNING';
    train.betweenStationStoppedSec = 155;

    stepTrainPhysics(train, 0.5, 28850, net, trains, {});
    expect(train.state).toBe('STOPPED_STATION');
    expect(train.currentStationId).toBe('gotanda');
    expect(train.betweenStationStoppedSec).toBe(0);
  });

  it('caps ATC and ATS-P speed indications strictly by aspect ceiling including high raw limits and NaN/negative inputs', () => {
    const sampleLines: LineId[] = ['JY', 'JK', 'JL', 'JC', 'JO', 'JS'];
    for (const lineId of sampleLines) {
      expect(formatSignalIndication(lineId, 'R', 120).speedKmh).toBe(0);
      expect(formatSignalIndication(lineId, 'YY', 120).speedKmh).toBeLessThanOrEqual(25);
      expect(formatSignalIndication(lineId, 'Y', 120).speedKmh).toBeLessThanOrEqual(45);
      expect(formatSignalIndication(lineId, 'Y', Number.NaN).speedKmh).toBe(0);
      expect(formatSignalIndication(lineId, 'YG', -30).speedKmh).toBe(0);
    }
  });
});
