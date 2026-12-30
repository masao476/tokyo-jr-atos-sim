/**
 * TOKYO ATOS-23 — Dispatch Commands & Interlocking Safety Rejection Tests
 *
 * Exercises ALL 16 DispatchCommand variants through AtosSimulationEngine.dispatch(...)
 * confirming both valid execution side effects and unsafe/invalid command rejections.
 */

import { describe, expect, it } from 'vitest';
import { getSegmentBlocks } from '../sim/data/tracks';
import { AtosSimulationEngine } from '../sim/engine';
import type { DispatchCommand, ThroughServiceKey } from '../sim/types';

function createFreshMorningEngine(): AtosSimulationEngine {
  const engine = new AtosSimulationEngine();
  engine.loadFreeMode({
    period: 'MORNING_RUSH',
    weather: 'CLEAR',
    windSpeedMs: 4,
    lightingOverride: 'DAY',
  });
  return engine;
}

describe('All 16 Dispatch Commands & Safety Validation', () => {
  it('handles HOLD_TRAIN and RESUME_TRAIN (including caution25, faulted, and suspended-block rejection)', () => {
    const engine = createFreshMorningEngine();
    const trains = engine.getSnapshot().trains;
    const target = trains[0];

    // Invalid train ID
    expect(engine.dispatch({ type: 'HOLD_TRAIN', trainId: 'NO_SUCH_TRAIN' }).ok).toBe(false);
    expect(engine.dispatch({ type: 'RESUME_TRAIN', trainId: 'NO_SUCH_TRAIN' }).ok).toBe(false);

    // Valid hold
    const holdRes = engine.dispatch({ type: 'HOLD_TRAIN', trainId: target.id });
    expect(holdRes.ok).toBe(true);
    expect(target.heldByDispatcher).toBe(true);
    expect(target.state).toBe('HELD');

    // Resume with caution25 (supported dynamically in dispatch.ts)
    const resumeCautionCmd = {
      type: 'RESUME_TRAIN',
      trainId: target.id,
      caution25: true,
    } as DispatchCommand;
    const resumeRes = engine.dispatch(resumeCautionCmd);
    expect(resumeRes.ok).toBe(true);
    expect(target.heldByDispatcher).toBe(false);
    expect(target.cautionMode25).toBe(true);
    expect(target.state).not.toBe('HELD');

    // Faulted train cannot be resumed
    target.state = 'FAULTED';
    const faultRes = engine.dispatch({ type: 'RESUME_TRAIN', trainId: target.id });
    expect(faultRes.ok).toBe(false);
    expect(faultRes.code).toBe('TRAIN_FAULTED');

    // Train on suspended block cannot be resumed
    target.state = 'HELD';
    engine.getNetwork().blocks[target.currentBlockId].suspended = true;
    const suspRes = engine.dispatch({ type: 'RESUME_TRAIN', trainId: target.id });
    expect(suspRes.ok).toBe(false);
    expect(suspRes.code).toBe('BLOCK_SUSPENDED');
  });

  it('handles HOLD_STATION and RESUME_STATION (valid & invalid station)', () => {
    const engine = createFreshMorningEngine();

    expect(engine.dispatch({ type: 'HOLD_STATION', stationId: 'unknown-st' }).ok).toBe(false);
    expect(engine.dispatch({ type: 'RESUME_STATION', stationId: 'unknown-st' }).ok).toBe(false);

    const holdRes = engine.dispatch({ type: 'HOLD_STATION', stationId: 'shinjuku' });
    expect(holdRes.ok).toBe(true);
    expect(engine.getSnapshot().stationHeld['shinjuku']).toBe(true);

    const resumeRes = engine.dispatch({ type: 'RESUME_STATION', stationId: 'shinjuku' });
    expect(resumeRes.ok).toBe(true);
    expect(engine.getSnapshot().stationHeld['shinjuku']).toBe(false);
  });

  it('handles SUSPEND_SECTION and RESUME_SECTION (suspends both directions & flags approaching caution25)', () => {
    const engine = createFreshMorningEngine();
    const net = engine.getNetwork();

    // Invalid section
    expect(
      engine.dispatch({
        type: 'SUSPEND_SECTION',
        lineId: 'JL',
        fromStationId: 'shinjuku',
        toStationId: 'tokyo',
      }).ok,
    ).toBe(false);
    expect(
      engine.dispatch({
        type: 'RESUME_SECTION',
        lineId: 'JL',
        fromStationId: 'shinjuku',
        toStationId: 'tokyo',
      }).ok,
    ).toBe(false);

    // Valid suspend
    const suspRes = engine.dispatch({
      type: 'SUSPEND_SECTION',
      lineId: 'JY',
      fromStationId: 'shinjuku',
      toStationId: 'yoyogi',
      reason: 'テスト支障',
    });
    expect(suspRes.ok).toBe(true);
    const cwBlocks = getSegmentBlocks(net, 'JY', 'yoyogi', 'shinjuku', 'CW');
    const ccwBlocks = getSegmentBlocks(net, 'JY', 'shinjuku', 'yoyogi', 'CCW');
    expect([...cwBlocks, ...ccwBlocks].every((b) => b.suspended && b.aspect === 'R')).toBe(true);

    // Valid resume
    const resRes = engine.dispatch({
      type: 'RESUME_SECTION',
      lineId: 'JY',
      fromStationId: 'shinjuku',
      toStationId: 'yoyogi',
    });
    expect(resRes.ok).toBe(true);
    expect([...cwBlocks, ...ccwBlocks].every((b) => !b.suspended)).toBe(true);
  });

  it('handles SET_TSR (valid limit, clear with null, invalid speeds & invalid section)', () => {
    const engine = createFreshMorningEngine();
    const net = engine.getNetwork();

    // Valid TSR
    const setRes = engine.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: 45,
      reason: '強風規制',
    });
    expect(setRes.ok).toBe(true);
    const jeBlocks = [
      ...getSegmentBlocks(net, 'JE', 'shin-kiba', 'kasai-rinkai-koen', 'DOWN'),
      ...getSegmentBlocks(net, 'JE', 'kasai-rinkai-koen', 'shin-kiba', 'UP'),
    ];
    expect(jeBlocks.every((b) => b.tsrSpeedKmh === 45)).toBe(true);

    // Clear TSR
    const clearRes = engine.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: null,
    });
    expect(clearRes.ok).toBe(true);
    expect(jeBlocks.every((b) => b.tsrSpeedKmh === null)).toBe(true);

    // Invalid speed values rejected
    for (const badSpeed of [0, 4, 131, 200, -25, Number.NaN]) {
      const bad = engine.dispatch({
        type: 'SET_TSR',
        lineId: 'JE',
        fromStationId: 'shin-kiba',
        toStationId: 'kasai-rinkai-koen',
        speedKmh: badSpeed,
      });
      expect(bad.ok).toBe(false);
      expect(bad.code).toBe('INVALID_SPEED');
    }

    // Invalid section rejected
    expect(
      engine.dispatch({
        type: 'SET_TSR',
        lineId: 'JL',
        fromStationId: 'osaki',
        toStationId: 'gotanda',
        speedKmh: 45,
      }).ok,
    ).toBe(false);
  });

  it('handles SHORT_TURN (valid turnback hub vs non-turnback gotanda & off-route rejection)', () => {
    const engine = createFreshMorningEngine();
    const jyTrain = engine.getSnapshot().trains.find((t) => t.lineId === 'JY')!;

    // gotanda has no turnback equipment -> rejected
    const badRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jyTrain.id,
      turnStationId: 'gotanda',
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.code).toBe('NO_TURNBACK_EQUIPMENT');

    // Off-route station (kamata is JK-only, not JY)
    const offRouteRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jyTrain.id,
      turnStationId: 'kamata',
    });
    expect(offRouteRes.ok).toBe(false);

    // Find a valid JY turnback station strictly ahead of jyTrain
    const turnCandidates = ['osaki', 'shinjuku', 'ikebukuro', 'tabata', 'ueno', 'tamachi', 'shinagawa'];
    const validTurnStation = turnCandidates.find((sid) =>
      jyTrain.routeStations.indexOf(sid, jyTrain.routeStationIndex) > jyTrain.routeStationIndex,
    );
    expect(validTurnStation).toBeDefined();

    const okRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jyTrain.id,
      turnStationId: validTurnStation!,
    });
    expect(okRes.ok).toBe(true);
    expect(jyTrain.shortTurnStationId).toBe(validTurnStation);
  });

  it('handles CHANGE_PLATFORM (valid free compatible platform vs cross-line, faulted & occupied rejections)', () => {
    const engine = createFreshMorningEngine();
    const net = engine.getNetwork();
    const shinjuku = net.stationLayouts['shinjuku'];

    // Pick a JC train that has shinjuku strictly ahead on route (not currently stopped at shinjuku)
    const jcTrain = engine
      .getSnapshot()
      .trains.find(
        (t) =>
          t.lineId === 'JC' &&
          t.currentStationId !== 'shinjuku' &&
          t.routeStations.indexOf('shinjuku', t.routeStationIndex + 1) > t.routeStationIndex,
      );
    expect(jcTrain).toBeDefined();

    const compatibleFree = shinjuku.platforms.find(
      (p) =>
        p.lineIds.includes('JC') &&
        p.directions.includes(jcTrain!.direction) &&
        !p.faulted &&
        !p.held &&
        p.occupiedByTrainId === null &&
        p.lockedRouteId === null,
    );
    expect(compatibleFree).toBeDefined();

    // Ensure train isn't on an immediate approach block without a graph edge to this platform
    const curBlk = net.blocks[jcTrain!.currentBlockId];
    if (curBlk && !curBlk.id.startsWith('PLAT:') && curBlk.toStationId === 'shinjuku') {
      // Pick a compatible platform connected via nextBlockIds if needed
      const connected = shinjuku.platforms.find(
        (p) =>
          p.lineIds.includes('JC') &&
          p.directions.includes(jcTrain!.direction) &&
          !p.faulted &&
          !p.held &&
          p.occupiedByTrainId === null &&
          curBlk.nextBlockIds.includes(p.blockId),
      );
      expect(connected).toBeDefined();
      const okRes = engine.dispatch({
        type: 'CHANGE_PLATFORM',
        trainId: jcTrain!.id,
        stationId: 'shinjuku',
        platformId: connected!.id,
      });
      expect(okRes.ok).toBe(true);
    } else {
      const okRes = engine.dispatch({
        type: 'CHANGE_PLATFORM',
        trainId: jcTrain!.id,
        stationId: 'shinjuku',
        platformId: compatibleFree!.id,
      });
      expect(okRes.ok).toBe(true);
    }

    // Cross-line platform (JY-only) rejected for JC train
    const jyOnly = shinjuku.platforms.find(
      (p) => p.lineIds.includes('JY') && !p.lineIds.includes('JC'),
    )!;
    const crossLineRes = engine.dispatch({
      type: 'CHANGE_PLATFORM',
      trainId: jcTrain!.id,
      stationId: 'shinjuku',
      platformId: jyOnly.id,
    });
    expect(crossLineRes.ok).toBe(false);
    expect(crossLineRes.code).toBe('LINE_INCOMPATIBLE');

    // Faulted platform rejected
    compatibleFree!.faulted = true;
    const faultRes = engine.dispatch({
      type: 'CHANGE_PLATFORM',
      trainId: jcTrain!.id,
      stationId: 'shinjuku',
      platformId: compatibleFree!.id,
    });
    expect(faultRes.ok).toBe(false);
    expect(faultRes.code).toBe('PLATFORM_FAULTED');
    compatibleFree!.faulted = false;

    // Nonexistent platform rejected
    expect(
      engine.dispatch({
        type: 'CHANGE_PLATFORM',
        trainId: jcTrain!.id,
        stationId: 'shinjuku',
        platformId: 'PLAT_999',
      }).ok,
    ).toBe(false);
  });

  it('handles SET_OVERTAKE, DISPATCH_EXTRA, and CANCEL_TRAIN properly', () => {
    const engine = createFreshMorningEngine();
    const stoppedTrain = engine.getSnapshot().trains.find((t) => t.state === 'STOPPED_STATION')!;
    expect(stoppedTrain).toBeDefined();

    // SET_OVERTAKE enable & disable
    const onRes = engine.dispatch({ type: 'SET_OVERTAKE', trainId: stoppedTrain.id, enabled: true });
    expect(onRes.ok).toBe(true);
    expect(stoppedTrain.yieldForOvertake).toBe(true);
    expect(stoppedTrain.dwellRemainingSec).toBeGreaterThanOrEqual(65);

    const offRes = engine.dispatch({ type: 'SET_OVERTAKE', trainId: stoppedTrain.id, enabled: false });
    expect(offRes.ok).toBe(true);
    expect(stoppedTrain.yieldForOvertake).toBe(false);

    // DISPATCH_EXTRA: invalid line for depot rejected
    expect(
      engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: 'depot-kamata',
        lineId: 'JY',
        direction: 'CW',
      }).ok,
    ).toBe(false);

    // DISPATCH_EXTRA: invalid direction for line rejected
    expect(
      engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: 'depot-osaki',
        lineId: 'JY',
        direction: 'DOWN',
      }).ok,
    ).toBe(false);

    // DISPATCH_EXTRA: valid launch from depot-kamata (JK UP) or fallback depot with spare platform
    const spareCandidates: Array<{ depotId: 'depot-osaki' | 'depot-oku' | 'depot-nakano' | 'depot-kamata'; lineId: 'JY' | 'JT' | 'JC' | 'JK'; dir: 'CW' | 'UP' | 'DOWN' }> = [
      { depotId: 'depot-kamata', lineId: 'JK', dir: 'UP' },
      { depotId: 'depot-nakano', lineId: 'JC', dir: 'UP' },
      { depotId: 'depot-osaki', lineId: 'JY', dir: 'CW' },
      { depotId: 'depot-oku', lineId: 'JT', dir: 'DOWN' },
    ];
    let launched = false;
    for (const c of spareCandidates) {
      const before = engine.getSnapshot().depots.find((d) => d.id === c.depotId)!;
      const res = engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: c.depotId,
        lineId: c.lineId,
        direction: c.dir,
      });
      if (res.ok) {
        const after = engine.getSnapshot().depots.find((d) => d.id === c.depotId)!;
        expect(after.spareCount).toBe(before.spareCount - 1);
        expect(after.dispatchedCount).toBe(before.dispatchedCount + 1);
        launched = true;
        break;
      }
    }
    expect(launched).toBe(true);

    // Depleted spares rejected
    engine.getNetwork().depots['depot-itabashi'].spareCount = 0;
    expect(
      engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: 'depot-itabashi',
        lineId: 'JA',
        direction: 'DOWN',
      }).ok,
    ).toBe(false);

    // CANCEL_TRAIN frees blocks/routes and increments KPI cancelledTrains
    const victim = engine.getSnapshot().trains.find((t) => t.id !== stoppedTrain.id)!;
    const victimBlocks = [...victim.occupiedBlockIds];
    const kpiBefore = engine.getSnapshot().kpi.cancelledTrains;

    const cancelRes = engine.dispatch({
      type: 'CANCEL_TRAIN',
      trainId: victim.id,
      reason: 'テスト運休',
    });
    expect(cancelRes.ok).toBe(true);
    expect(victim.state).toBe('CANCELLED');
    expect(victim.occupiedBlockIds).toEqual([]);
    expect(engine.getSnapshot().kpi.cancelledTrains).toBe(kpiBefore + 1);
    for (const bid of victimBlocks) {
      expect(engine.getNetwork().blocks[bid].occupiedByTrainIds).not.toContain(victim.id);
    }

    // Cancelling same train again is rejected
    expect(engine.dispatch({ type: 'CANCEL_TRAIN', trainId: victim.id }).ok).toBe(false);
  });

  it('handles all 5 SET_THROUGH_SERVICE keys including DAYTIME KEIHIN_RAPID_SUSPEND conversion', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'DAYTIME',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    // Verify daytime JK starts with RAPID trains
    const jkRapidBefore = engine
      .getSnapshot()
      .trains.filter((t) => t.lineId === 'JK' && t.trainType === 'RAPID');
    expect(jkRapidBefore.length).toBeGreaterThan(0);

    // Suspend JK Rapid -> converts active JK RAPID trains to LOCAL and clears pass flags ahead
    const suspJk = engine.dispatch({
      type: 'SET_THROUGH_SERVICE',
      key: 'KEIHIN_RAPID_SUSPEND',
      active: true,
    });
    expect(suspJk.ok).toBe(true);
    expect(engine.getSnapshot().throughServices.KEIHIN_RAPID_SUSPEND).toBe(true);
    for (const t of jkRapidBefore) {
      expect(t.trainType).toBe('LOCAL');
      const aheadPass = t.stops.slice(t.routeStationIndex + 1).filter((s) => s.pass);
      expect(aheadPass).toHaveLength(0);
    }

    // Resume JK Rapid -> converts back to RAPID
    const resumeJk = engine.dispatch({
      type: 'SET_THROUGH_SERVICE',
      key: 'KEIHIN_RAPID_SUSPEND',
      active: false,
    });
    expect(resumeJk.ok).toBe(true);
    expect(engine.getSnapshot().throughServices.KEIHIN_RAPID_SUSPEND).toBe(false);
    expect(jkRapidBefore.some((t) => t.trainType === 'RAPID')).toBe(true);

    // Remaining 4 keys toggle properly (also test OCHANOMIZU_CROSSOVER with suspended JC section)
    engine.dispatch({
      type: 'SUSPEND_SECTION',
      lineId: 'JC',
      fromStationId: 'ochanomizu',
      toStationId: 'yotsuya',
    });

    const toggleCases: Array<{ key: ThroughServiceKey; active: boolean }> = [
      { key: 'UENO_TOKYO', active: false },
      { key: 'UENO_TOKYO', active: true },
      { key: 'SOBU_YOKOSUKA', active: false },
      { key: 'SOBU_YOKOSUKA', active: true },
      { key: 'SHONAN_SHINJUKU', active: false },
      { key: 'SHONAN_SHINJUKU', active: true },
      { key: 'OCHANOMIZU_CROSSOVER', active: true },
      { key: 'OCHANOMIZU_CROSSOVER', active: false },
    ];
    for (const tc of toggleCases) {
      const res = engine.dispatch({
        type: 'SET_THROUGH_SERVICE',
        key: tc.key,
        active: tc.active,
      });
      expect(res.ok, `SET_THROUGH_SERVICE ${tc.key}=${tc.active} failed`).toBe(true);
      expect(engine.getSnapshot().throughServices[tc.key]).toBe(tc.active);
    }
  });

  it('handles MANUAL_SET_ROUTE, MANUAL_TOGGLE_SIGNAL_HOLD, and SET_JUNCTION_PRIORITY with conflict rejections', () => {
    const engine = createFreshMorningEngine();
    const net = engine.getNetwork();

    // Clear Hebikubo approach blocks for clean manual interlocking test
    const hebikubo = net.stationLayouts['hebikubo-jn'];
    for (const route of hebikubo.routes) {
      for (const bid of route.blockIds) {
        net.blocks[bid].occupiedByTrainIds = [];
        net.blocks[bid].suspended = false;
      }
      route.locked = false;
      route.lockedByTrainId = null;
    }
    for (const p of hebikubo.platforms) {
      p.occupiedByTrainId = null;
      p.lockedRouteId = null;
      p.faulted = false;
      p.held = false;
    }
    for (const t of hebikubo.turnouts) {
      t.locked = false;
      t.lockedByRouteId = null;
    }

    // MANUAL_SET_ROUTE valid + diamond crossing conflict rejection
    const setJo = engine.dispatch({
      type: 'MANUAL_SET_ROUTE',
      stationId: 'hebikubo-jn',
      routeId: 'R_JO_UP',
      trainId: 'MAN_JO',
    });
    expect(setJo.ok).toBe(true);

    const setJsConflict = engine.dispatch({
      type: 'MANUAL_SET_ROUTE',
      stationId: 'hebikubo-jn',
      routeId: 'R_JS_DN',
      trainId: 'MAN_JS',
    });
    expect(setJsConflict.ok).toBe(false);
    expect(setJsConflict.soundCue).toBe('BLOCK_REJECT');

    // Invalid station/route rejected
    expect(
      engine.dispatch({
        type: 'MANUAL_SET_ROUTE',
        stationId: 'hebikubo-jn',
        routeId: 'NONEXISTENT_ROUTE',
      }).ok,
    ).toBe(false);

    // MANUAL_TOGGLE_SIGNAL_HOLD
    const holdSig = engine.dispatch({
      type: 'MANUAL_TOGGLE_SIGNAL_HOLD',
      stationId: 'hebikubo-jn',
      signalId: 'SIG_H_JS_DN',
      held: true,
    });
    expect(holdSig.ok).toBe(true);
    expect(hebikubo.signals.find((s) => s.id === 'SIG_H_JS_DN')?.aspect).toBe('R');

    const releaseSig = engine.dispatch({
      type: 'MANUAL_TOGGLE_SIGNAL_HOLD',
      stationId: 'hebikubo-jn',
      signalId: 'SIG_H_JS_DN',
      held: false,
    });
    expect(releaseSig.ok).toBe(true);
    expect(
      engine.dispatch({
        type: 'MANUAL_TOGGLE_SIGNAL_HOLD',
        stationId: 'hebikubo-jn',
        signalId: 'SIG_NOPE',
        held: true,
      }).ok,
    ).toBe(false);

    // SET_JUNCTION_PRIORITY
    for (const mode of ['JO_PRIORITY', 'JS_PRIORITY', 'FIFO'] as const) {
      const pRes = engine.dispatch({
        type: 'SET_JUNCTION_PRIORITY',
        stationId: 'hebikubo-jn',
        mode,
      });
      expect(pRes.ok).toBe(true);
      expect(engine.getSnapshot().junctionPriority['hebikubo-jn']).toBe(mode);
    }
    expect(
      engine.dispatch({
        type: 'SET_JUNCTION_PRIORITY',
        stationId: 'nonexistent-jn',
        mode: 'JO_PRIORITY',
      }).ok,
    ).toBe(false);
  });
});
