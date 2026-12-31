/**
 * TOKYO ATOS-23 — Dispatch Commands & Interlocking Safety Rejection Tests
 *
 * Exercises ALL 16 DispatchCommand variants through AtosSimulationEngine.dispatch(...)
 * confirming both valid execution side effects and unsafe/invalid command rejections.
 */

import { describe, expect, it } from 'vitest';
import { getSegmentBlocks } from '../sim/data/tracks';
import { getValidDirectionsForDepot } from '../sim/dispatch';
import { AtosSimulationEngine } from '../sim/engine';
import { getRouteFatalBlockers } from '../sim/safety';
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

describe('Upgrade v3: Scoped Holds, Directional Restrictions & Depot 60s Cooldown', () => {
  it('scopes HOLD_STATION and RESUME_STATION by lineId + direction and clears all on whole-station RESUME_STATION', () => {
    const engine = createFreshMorningEngine();

    for (const stationId of ['yoyogi', 'shinjuku'] as const) {
      const holdRes = engine.dispatch({
        type: 'HOLD_STATION',
        stationId,
        lineId: 'JY',
        direction: 'CW',
      });
      expect(holdRes.ok).toBe(true);
      expect(holdRes.code).toBe('STATION_HELD');

      const snap = engine.getSnapshot();
      expect(snap.stationHeld[stationId]).toBeFalsy();
      expect(snap.scopedStationHolds[`${stationId}:JY:CW`]).toBe(true);
      expect(snap.scopedStationHolds[`${stationId}:JY:CCW`]).toBeUndefined();
      expect(snap.scopedStationHolds[`${stationId}:JB:UP`]).toBeUndefined();
      expect(snap.scopedStationHolds[`${stationId}:JB:DOWN`]).toBeUndefined();

      const layout = snap.stationLayouts[stationId];
      const jyCwPlats = layout.platforms.filter(
        (p) => p.lineIds.includes('JY') && p.directions.includes('CW'),
      );
      const jyCcwOnlyPlats = layout.platforms.filter(
        (p) => p.lineIds.includes('JY') && p.directions.includes('CCW') && !p.directions.includes('CW'),
      );
      const jbOtherPlats = layout.platforms.filter(
        (p) => p.lineIds.includes('JB') && !p.lineIds.includes('JY'),
      );

      expect(jyCwPlats.length).toBeGreaterThan(0);
      expect(jyCcwOnlyPlats.length).toBeGreaterThan(0);
      expect(jbOtherPlats.length).toBeGreaterThan(0);
      expect(jyCwPlats.every((p) => p.held)).toBe(true);
      expect(jyCcwOnlyPlats.every((p) => !p.held)).toBe(true);
      expect(jbOtherPlats.every((p) => !p.held)).toBe(true);
    }

    // Add a second scoped hold at shinjuku (JB UP), then selectively resume only JY CW
    expect(
      engine.dispatch({
        type: 'HOLD_STATION',
        stationId: 'shinjuku',
        lineId: 'JB',
        direction: 'UP',
      }).ok,
    ).toBe(true);
    expect(
      engine.dispatch({
        type: 'RESUME_STATION',
        stationId: 'shinjuku',
        lineId: 'JY',
        direction: 'CW',
        caution25: true,
      }).ok,
    ).toBe(true);

    const afterScopedResume = engine.getSnapshot();
    expect(afterScopedResume.scopedStationHolds['shinjuku:JY:CW']).toBeUndefined();
    expect(afterScopedResume.scopedStationHolds['shinjuku:JB:UP']).toBe(true);
    const shinjukuAfterScoped = afterScopedResume.stationLayouts['shinjuku'];
    expect(
      shinjukuAfterScoped.platforms
        .filter((p) => p.lineIds.includes('JY') && p.directions.includes('CW'))
        .every((p) => !p.held),
    ).toBe(true);
    expect(
      shinjukuAfterScoped.platforms
        .filter((p) => p.lineIds.includes('JB') && p.directions.includes('UP'))
        .every((p) => p.held),
    ).toBe(true);

    // Line-only hold at yoyogi (sets both CW and CCW), then whole-station RESUME_STATION clears all
    expect(engine.dispatch({ type: 'HOLD_STATION', stationId: 'yoyogi', lineId: 'JY' }).ok).toBe(true);
    expect(engine.getSnapshot().scopedStationHolds['yoyogi:JY:CW']).toBe(true);
    expect(engine.getSnapshot().scopedStationHolds['yoyogi:JY:CCW']).toBe(true);
    expect(engine.getSnapshot().scopedStationHolds['yoyogi:JB:UP']).toBeUndefined();

    expect(engine.dispatch({ type: 'RESUME_STATION', stationId: 'yoyogi' }).ok).toBe(true);
    expect(engine.dispatch({ type: 'RESUME_STATION', stationId: 'shinjuku' }).ok).toBe(true);

    const afterFullResume = engine.getSnapshot();
    for (const stationId of ['yoyogi', 'shinjuku'] as const) {
      expect(afterFullResume.stationHeld[stationId]).toBe(false);
      expect(
        Object.keys(afterFullResume.scopedStationHolds).filter((k) =>
          k.startsWith(`${stationId}:`),
        ),
      ).toHaveLength(0);
      expect(afterFullResume.stationLayouts[stationId].platforms.every((p) => !p.held)).toBe(true);
    }
  });

  it('applies directional SET_TSR, SUSPEND_SECTION, and RESUME_SECTION strictly to the targeted direction', () => {
    const engine = createFreshMorningEngine();
    const net = engine.getNetwork();
    const cwBlocks = getSegmentBlocks(net, 'JY', 'yoyogi', 'shinjuku', 'CW');
    const ccwBlocks = getSegmentBlocks(net, 'JY', 'shinjuku', 'yoyogi', 'CCW');
    expect(cwBlocks.length).toBeGreaterThan(0);
    expect(ccwBlocks.length).toBeGreaterThan(0);

    // Directional SET_TSR on CW only (also verify reversed endpoint order works)
    const setCwTsr = engine.dispatch({
      type: 'SET_TSR',
      lineId: 'JY',
      fromStationId: 'shinjuku',
      toStationId: 'yoyogi',
      direction: 'CW',
      speedKmh: 45,
      reason: '外回り徐行テスト',
    });
    expect(setCwTsr.ok).toBe(true);
    expect(cwBlocks.every((b) => b.tsrSpeedKmh === 45)).toBe(true);
    expect(ccwBlocks.every((b) => b.tsrSpeedKmh === null)).toBe(true);

    // Set a distinct TSR on CCW, then clear only CW
    expect(
      engine.dispatch({
        type: 'SET_TSR',
        lineId: 'JY',
        fromStationId: 'shinjuku',
        toStationId: 'yoyogi',
        direction: 'CCW',
        speedKmh: 35,
      }).ok,
    ).toBe(true);
    expect(
      engine.dispatch({
        type: 'SET_TSR',
        lineId: 'JY',
        fromStationId: 'yoyogi',
        toStationId: 'shinjuku',
        direction: 'CW',
        speedKmh: null,
      }).ok,
    ).toBe(true);
    expect(cwBlocks.every((b) => b.tsrSpeedKmh === null)).toBe(true);
    expect(ccwBlocks.every((b) => b.tsrSpeedKmh === 35)).toBe(true);

    // Directional SUSPEND_SECTION on CW only
    const suspCw = engine.dispatch({
      type: 'SUSPEND_SECTION',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
      direction: 'CW',
      reason: '外回り見合わせ',
    });
    expect(suspCw.ok).toBe(true);
    expect(cwBlocks.every((b) => b.suspended && b.aspect === 'R' && b.atcLimitKmh === 0)).toBe(true);
    expect(ccwBlocks.every((b) => !b.suspended)).toBe(true);

    // Suspend CCW as well, then resume ONLY CW and confirm CCW stays suspended
    expect(
      engine.dispatch({
        type: 'SUSPEND_SECTION',
        lineId: 'JY',
        fromStationId: 'shinjuku',
        toStationId: 'yoyogi',
        direction: 'CCW',
      }).ok,
    ).toBe(true);
    expect(
      engine.dispatch({
        type: 'RESUME_SECTION',
        lineId: 'JY',
        fromStationId: 'yoyogi',
        toStationId: 'shinjuku',
        direction: 'CW',
        caution25: true,
      }).ok,
    ).toBe(true);
    expect(cwBlocks.every((b) => !b.suspended)).toBe(true);
    expect(ccwBlocks.every((b) => b.suspended)).toBe(true);

    // Resume CCW cleanly
    expect(
      engine.dispatch({
        type: 'RESUME_SECTION',
        lineId: 'JY',
        fromStationId: 'shinjuku',
        toStationId: 'yoyogi',
        direction: 'CCW',
      }).ok,
    ).toBe(true);
    expect(ccwBlocks.every((b) => !b.suspended)).toBe(true);
  });

  it('enforces the 60s depot cooldown on consecutive DISPATCH_EXTRA requests and allows dispatch again after 60s', () => {
    const engine = createFreshMorningEngine();
    engine.setAutoSlowdownEnabled(false);
    engine.setSpeedMultiplier(20);

    const candidates: Array<{
      depotId: 'depot-kamata' | 'depot-nakano' | 'depot-osaki' | 'depot-oku';
      lineId: 'JK' | 'JC' | 'JY' | 'JT';
      direction: 'UP' | 'DOWN' | 'CW';
    }> = [
      { depotId: 'depot-kamata', lineId: 'JK', direction: 'UP' },
      { depotId: 'depot-nakano', lineId: 'JC', direction: 'UP' },
      { depotId: 'depot-osaki', lineId: 'JY', direction: 'CW' },
      { depotId: 'depot-oku', lineId: 'JT', direction: 'DOWN' },
    ];

    let chosen: (typeof candidates)[number] | null = null;
    let firstExtraId: string | null = null;
    let initialSpare = 0;

    for (const c of candidates) {
      const before = engine.getSnapshot().depots.find((d) => d.id === c.depotId)!;
      const beforeTrainIds = new Set(engine.getSnapshot().trains.map((t) => t.id));
      const res = engine.dispatch({
        type: 'DISPATCH_EXTRA',
        depotId: c.depotId,
        lineId: c.lineId,
        direction: c.direction,
      });
      if (res.ok) {
        chosen = c;
        initialSpare = before.spareCount;
        firstExtraId =
          engine.getSnapshot().trains.find((t) => !beforeTrainIds.has(t.id))?.id ?? null;
        break;
      }
    }
    expect(chosen).not.toBeNull();
    expect(firstExtraId).not.toBeNull();

    // Immediately verify cooldownRemainingSec === 60 and second dispatch is rejected
    const afterFirst = engine.getSnapshot().depots.find((d) => d.id === chosen!.depotId)!;
    expect(afterFirst.spareCount).toBe(initialSpare - 1);
    expect(afterFirst.cooldownRemainingSec).toBe(60);

    const immediateRetry = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: chosen!.depotId,
      lineId: chosen!.lineId,
      direction: chosen!.direction,
    });
    expect(immediateRetry.ok).toBe(false);
    expect(immediateRetry.code).toBe('DEPOT_COOLDOWN');
    expect(immediateRetry.soundCue).toBe('BLOCK_REJECT');

    // Cancel first extra train so its platform is guaranteed free once cooldown expires;
    // also confirms cancelling does NOT reset the depot cooldown.
    expect(engine.dispatch({ type: 'CANCEL_TRAIN', trainId: firstExtraId! }).ok).toBe(true);

    // Advance 30s -> still cooling down
    for (let i = 0; i < 6; i += 1) {
      engine.tick(0.25); // 5s sim each
    }
    const midCooldown = engine.getSnapshot().depots.find((d) => d.id === chosen!.depotId)!;
    expect(midCooldown.cooldownRemainingSec).toBeGreaterThan(0);
    expect(midCooldown.cooldownRemainingSec).toBeLessThanOrEqual(30);

    const midRetry = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: chosen!.depotId,
      lineId: chosen!.lineId,
      direction: chosen!.direction,
    });
    expect(midRetry.ok).toBe(false);
    expect(midRetry.code).toBe('DEPOT_COOLDOWN');
    expect(engine.getSnapshot().depots.find((d) => d.id === chosen!.depotId)!.spareCount).toBe(
      initialSpare - 1,
    );

    // Advance another 35s (65s total >= 60s) -> cooldown cleared and dispatch succeeds again
    for (let i = 0; i < 7; i += 1) {
      engine.tick(0.25);
    }
    const readyDepot = engine.getSnapshot().depots.find((d) => d.id === chosen!.depotId)!;
    expect(readyDepot.cooldownRemainingSec).toBe(0);

    const afterCooldownRes = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: chosen!.depotId,
      lineId: chosen!.lineId,
      direction: chosen!.direction,
    });
    expect(afterCooldownRes.ok).toBe(true);
    const afterSecond = engine.getSnapshot().depots.find((d) => d.id === chosen!.depotId)!;
    expect(afterSecond.spareCount).toBe(initialSpare - 2);
    expect(afterSecond.dispatchedCount).toBe(2);
    expect(afterSecond.cooldownRemainingSec).toBe(60);
  });
});

describe('Upgrade v4: Pattern-1 Instant Fatal Safety Violations', () => {
  function assertFatalResult(
    engine: AtosSimulationEngine,
    res: ReturnType<AtosSimulationEngine['dispatch']>,
    expectedCode:
      | 'PREMATURE_RESUME_OBSTRUCTION'
      | 'PREMATURE_DEPARTURE_MEDICAL'
      | 'PROTECTION_RADIO_VIOLATION'
      | 'HIGH_WIND_TSR_VIOLATION',
  ): void {
    expect(res.ok).toBe(false);
    expect(res.code).toBe(expectedCode);
    expect(res.soundCue).toBe('FATAL_ACCIDENT');

    const snap = engine.getSnapshot();
    expect(snap.gameOver).toBe(true);
    expect(snap.scenarioCompleted).toBe(true);
    expect(snap.scenarioResult).not.toBeNull();
    expect(snap.scenarioResult!.failed).toBe(true);
    expect(snap.scenarioResult!.grade).toBe('D');
    expect(snap.scenarioResult!.fatalViolation?.code).toBe(expectedCode);
    expect(snap.fatalViolation?.code).toBe(expectedCode);
    expect(snap.kpi.trustScore).toBe(0);
    expect(snap.kpi.safetyViolations).toBeGreaterThanOrEqual(1);
    expect(
      snap.radioLogs.some((l) => l.category === 'EMERGENCY' && l.text.includes('重大保安事故')),
    ).toBe(true);
  }

  function advanceEngineSimSec(engine: AtosSimulationEngine, sec: number): void {
    engine.setAutoSlowdownEnabled(false);
    engine.setSpeedMultiplier(20);
    const calls = Math.ceil(sec / 5);
    for (let i = 0; i < calls; i += 1) {
      engine.tick(0.25);
    }
  }

  it('triggers PREMATURE_RESUME_OBSTRUCTION on premature RESUME_SECTION / RESUME_STATION / RESUME_TRAIN for TRESPASS, HUMAN_ACCIDENT, OVERHEAD_WIRE, and VEHICLE_FAULT', () => {
    const types = ['TRESPASS', 'HUMAN_ACCIDENT', 'OVERHEAD_WIRE', 'VEHICLE_FAULT'] as const;

    for (const type of types) {
      // RESUME_SECTION violation
      const engSec = createFreshMorningEngine();
      engSec.triggerManualIncident({
        type,
        lineId: 'JY',
        stationId: 'shinjuku',
        toStationId: 'shin-okubo',
        durationSec: 300,
      });
      const secInc = engSec.getSnapshot().incidents[0];
      expect(secInc.requiresSafetyClearance).toBe(true);
      expect(secInc.safetyCleared).toBe(false);

      const secRes = engSec.dispatch({
        type: 'RESUME_SECTION',
        lineId: 'JY',
        fromStationId: 'shinjuku',
        toStationId: 'shin-okubo',
      });
      assertFatalResult(engSec, secRes, 'PREMATURE_RESUME_OBSTRUCTION');

      // RESUME_STATION violation
      const engSt = createFreshMorningEngine();
      engSt.triggerManualIncident({
        type,
        lineId: 'JY',
        stationId: 'shinjuku',
        toStationId: 'shin-okubo',
        durationSec: 300,
      });
      const stRes = engSt.dispatch({
        type: 'RESUME_STATION',
        stationId: 'shinjuku',
        lineId: 'JY',
      });
      assertFatalResult(engSt, stRes, 'PREMATURE_RESUME_OBSTRUCTION');
    }

    // RESUME_TRAIN violation on train directly affected by VEHICLE_FAULT / incident block
    const engTrain = createFreshMorningEngine();
    engTrain.triggerManualIncident({
      type: 'VEHICLE_FAULT',
      lineId: 'JY',
      stationId: 'shinjuku',
      toStationId: 'shin-okubo',
      durationSec: 300,
    });
    const inc = engTrain.getSnapshot().incidents[0];
    const targetTrain =
      (inc.trainId
        ? engTrain.getSnapshot().trains.find((t) => t.id === inc.trainId)
        : undefined) ??
      engTrain.getSnapshot().trains.find((t) => inc.blockIds.includes(t.currentBlockId));
    expect(targetTrain).toBeDefined();
    const trRes = engTrain.dispatch({ type: 'RESUME_TRAIN', trainId: targetTrain!.id });
    assertFatalResult(engTrain, trRes, 'PREMATURE_RESUME_OBSTRUCTION');
  });

  it('triggers PREMATURE_DEPARTURE_MEDICAL at SC-01 shinjuku while allowing RESUME_STATION at yoyogi or other lines', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    advanceEngineSimSec(engine, 35);

    const medInc = engine
      .getSnapshot()
      .incidents.find((i) => i.active && i.type === 'MEDICAL_EMERGENCY' && i.stationId === 'shinjuku');
    expect(medInc).toBeDefined();
    expect(medInc!.requiresSafetyClearance).toBe(true);
    expect(medInc!.safetyCleared).toBe(false);

    // Resuming yoyogi (adjacent station) must NOT trigger fatal violation
    const yoyogiRes = engine.dispatch({
      type: 'RESUME_STATION',
      stationId: 'yoyogi',
      lineId: 'JY',
      direction: 'CW',
    });
    expect(yoyogiRes.ok).toBe(true);
    expect(engine.getSnapshot().gameOver).toBe(false);
    expect(engine.getSnapshot().fatalViolation).toBeNull();

    // Resuming a different line (JC) at shinjuku must NOT trigger fatal violation
    const jcRes = engine.dispatch({
      type: 'RESUME_STATION',
      stationId: 'shinjuku',
      lineId: 'JC',
    });
    expect(jcRes.ok).toBe(true);
    expect(engine.getSnapshot().gameOver).toBe(false);

    // Resuming shinjuku JY (or whole station) during active medical emergency triggers fatal violation
    const fatalRes = engine.dispatch({
      type: 'RESUME_STATION',
      stationId: 'shinjuku',
      lineId: 'JY',
    });
    assertFatalResult(engine, fatalRes, 'PREMATURE_DEPARTURE_MEDICAL');

    // Also confirm whole-station RESUME_STATION at shinjuku triggers PREMATURE_DEPARTURE_MEDICAL
    const engineWhole = new AtosSimulationEngine();
    engineWhole.loadScenario('sc-1-yamanote-medical');
    advanceEngineSimSec(engineWhole, 35);
    const wholeRes = engineWhole.dispatch({
      type: 'RESUME_STATION',
      stationId: 'shinjuku',
    });
    assertFatalResult(engineWhole, wholeRes, 'PREMATURE_DEPARTURE_MEDICAL');
  });

  it('triggers PROTECTION_RADIO_VIOLATION on adjacent RESUME_SECTION and approaching RESUME_TRAIN while protectionRadioActive is true', () => {
    // 1) Adjacent section sharing incident endpoint station triggers rule 3 (not shadowed by rule 1)
    const engAdj = createFreshMorningEngine();
    engAdj.triggerManualIncident({
      type: 'TRESPASS',
      lineId: 'JY',
      stationId: 'shinjuku',
      toStationId: 'shin-okubo',
      durationSec: 300,
    });
    const incAdj = engAdj.getSnapshot().incidents[0];
    expect(incAdj.protectionRadioActive).toBe(true);

    const adjRes = engAdj.dispatch({
      type: 'RESUME_SECTION',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
    });
    assertFatalResult(engAdj, adjRes, 'PROTECTION_RADIO_VIOLATION');

    // 2) Approaching train on same line heading toward incident station (not directly on incident blockIds)
    const engTrain = createFreshMorningEngine();
    engTrain.triggerManualIncident({
      type: 'TRESPASS',
      lineId: 'JY',
      stationId: 'shinjuku',
      toStationId: 'shin-okubo',
      durationSec: 300,
    });
    const incTr = engTrain.getSnapshot().incidents[0];
    expect(incTr.protectionRadioActive).toBe(true);

    const trains = engTrain.getSnapshot().trains;
    const approaching =
      trains.find(
        (t) =>
          t.lineId === 'JY' &&
          t.id !== incTr.trainId &&
          t.state !== 'FAULTED' &&
          !incTr.blockIds.includes(t.currentBlockId) &&
          (t.currentStationId === 'shinjuku' || t.nextStationId === 'shinjuku'),
      ) ?? trains.find((t) => t.lineId === 'JY' && t.id !== incTr.trainId && t.state !== 'FAULTED');
    expect(approaching).toBeDefined();
    // Deterministically place heading toward shinjuku outside incTr.blockIds if needed
    if (
      incTr.blockIds.includes(approaching!.currentBlockId) ||
      (approaching!.currentStationId !== 'shinjuku' && approaching!.nextStationId !== 'shinjuku')
    ) {
      approaching!.currentStationId = 'yoyogi';
      approaching!.nextStationId = 'shinjuku';
    }
    const trainRes = engTrain.dispatch({ type: 'RESUME_TRAIN', trainId: approaching!.id });
    assertFatalResult(engTrain, trainRes, 'PROTECTION_RADIO_VIOLATION');
  });

  it('triggers HIGH_WIND_TSR_VIOLATION when clearing or raising TSR > 45 on wind-prone bridge during windSpeedMs >= 25 while permitting 25 and 45', () => {
    const setupStorm = (): AtosSimulationEngine => {
      const eng = createFreshMorningEngine();
      eng.setWeatherCondition('STORM', 28);
      const jeWindBlocks = [
        ...getSegmentBlocks(eng.getNetwork(), 'JE', 'shin-kiba', 'kasai-rinkai-koen', 'DOWN'),
        ...getSegmentBlocks(eng.getNetwork(), 'JE', 'kasai-rinkai-koen', 'shin-kiba', 'UP'),
      ];
      expect(jeWindBlocks.length).toBeGreaterThan(0);
      expect(jeWindBlocks.some((b) => b.isWindProne === true)).toBe(true);
      return eng;
    };

    // 25 km/h and 45 km/h TSR are permitted safely
    const engSafe = setupStorm();
    const res25 = engSafe.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: 25,
    });
    expect(res25.ok).toBe(true);
    expect(engSafe.getSnapshot().gameOver).toBe(false);

    const res45 = engSafe.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: 45,
    });
    expect(res45.ok).toBe(true);
    expect(engSafe.getSnapshot().gameOver).toBe(false);

    // Clearing TSR on non-wind-prone section is also safe
    const jyBlocks = getSegmentBlocks(engSafe.getNetwork(), 'JY', 'yoyogi', 'shinjuku', 'CW');
    expect(jyBlocks.every((b) => !b.isWindProne)).toBe(true);
    const jyRes = engSafe.dispatch({
      type: 'SET_TSR',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
      speedKmh: null,
    });
    expect(jyRes.ok).toBe(true);
    expect(engSafe.getSnapshot().gameOver).toBe(false);

    // Raising TSR to 60 km/h on wind-prone bridge triggers fatal violation
    const res60 = engSafe.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: 60,
    });
    assertFatalResult(engSafe, res60, 'HIGH_WIND_TSR_VIOLATION');

    // Clearing TSR (null) on wind-prone bridge triggers fatal violation
    const engNull = setupStorm();
    const resNull = engNull.dispatch({
      type: 'SET_TSR',
      lineId: 'JE',
      fromStationId: 'shin-kiba',
      toStationId: 'kasai-rinkai-koen',
      speedKmh: null,
    });
    assertFatalResult(engNull, resNull, 'HIGH_WIND_TSR_VIOLATION');
  });

  it('allows resuming cleanly without Game Over after inc.safetyCleared === true', () => {
    // 1) Natural expiration of TRESPASS sets safetyCleared === true and protectionRadioActive === false
    const engine = createFreshMorningEngine();
    engine.triggerManualIncident({
      type: 'TRESPASS',
      lineId: 'JY',
      stationId: 'shin-okubo',
      toStationId: 'takadanobaba',
      durationSec: 60,
    });
    const activeBefore = engine.getSnapshot().incidents[0];
    expect(activeBefore.safetyCleared).toBe(false);
    expect(activeBefore.protectionRadioActive).toBe(true);

    // Advance 65s so incident completes and clears safety flag
    advanceEngineSimSec(engine, 65);
    const clearedInc = engine.getSnapshot().incidents[0];
    expect(clearedInc.resolved).toBe(true);
    expect(clearedInc.safetyCleared).toBe(true);
    expect(clearedInc.protectionRadioActive).toBe(false);

    const resumeSecAfter = engine.dispatch({
      type: 'RESUME_SECTION',
      lineId: 'JY',
      fromStationId: 'shin-okubo',
      toStationId: 'takadanobaba',
      caution25: true,
    });
    expect(resumeSecAfter.ok).toBe(true);
    expect(engine.getSnapshot().gameOver).toBe(false);
    expect(engine.getSnapshot().fatalViolation).toBeNull();

    // 2) Active incident whose safetyCleared is already true & protectionRadioActive is false also permits resume
    engine.triggerManualIncident({
      type: 'HUMAN_ACCIDENT',
      lineId: 'JY',
      stationId: 'shinjuku',
      toStationId: 'yoyogi',
      durationSec: 180,
    });
    const internalInc = (
      engine as unknown as {
        incidentManager: {
          getActiveIncidents: () => Array<{ safetyCleared?: boolean; protectionRadioActive: boolean }>;
        };
      }
    ).incidentManager.getActiveIncidents()[0];
    internalInc.safetyCleared = true;
    internalInc.protectionRadioActive = false;

    const resumeStationAfter = engine.dispatch({
      type: 'RESUME_STATION',
      stationId: 'shinjuku',
      lineId: 'JY',
      caution25: true,
    });
    expect(resumeStationAfter.ok).toBe(true);
    expect(engine.getSnapshot().gameOver).toBe(false);
    expect(engine.getSnapshot().fatalViolation).toBeNull();
  });
});

describe('Audit Regression: SHORT_TURN, MANUAL_RELEASE_ROUTE & Morning JK Rapid', () => {
  it('rejects already-departed stations and non-loop origin index 0 in SHORT_TURN, and honors autoTurnback: false', () => {
    const engine = createFreshMorningEngine();
    const jcTrain = engine
      .getSnapshot()
      .trains.find((t) => t.lineId === 'JC' && t.routeStations.length >= 4)!;
    expect(jcTrain).toBeDefined();

    // Reject non-loop origin index 0 even when stopped at index 0
    jcTrain.routeStationIndex = 0;
    jcTrain.currentStationId = jcTrain.routeStations[0];
    jcTrain.state = 'STOPPED_STATION';
    const originRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jcTrain.id,
      turnStationId: jcTrain.routeStations[0],
    });
    expect(originRes.ok).toBe(false);

    // Reject station at routeStationIndex once train has already departed (currentStationId === null)
    const midIdx = 1;
    const departedSt = jcTrain.routeStations[midIdx];
    jcTrain.routeStationIndex = midIdx;
    jcTrain.currentStationId = null;
    jcTrain.nextStationId = jcTrain.routeStations[midIdx + 1];
    jcTrain.state = 'RUNNING';
    const departedRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jcTrain.id,
      turnStationId: departedSt,
    });
    expect(departedRes.ok).toBe(false);

    // Accept valid forward turnback hub and honor autoTurnback: false
    const forwardTurnHub = jcTrain.routeStations
      .slice(midIdx + 1)
      .find((stId) => ['shinjuku', 'nakano', 'ochanomizu', 'tokyo'].includes(stId));
    if (forwardTurnHub) {
      const okRes = engine.dispatch({
        type: 'SHORT_TURN',
        trainId: jcTrain.id,
        turnStationId: forwardTurnHub,
        autoTurnback: false,
      });
      expect(okRes.ok).toBe(true);
      expect(jcTrain.autoTurnback).toBe(false);
    }
  });

  it('locks and releases a station route cleanly via MANUAL_SET_ROUTE and MANUAL_RELEASE_ROUTE', () => {
    const engine = createFreshMorningEngine();
    const layout = engine.getNetwork().stationLayouts['shinjuku'];
    const unlockedRoute = layout.routes.find((r) => !r.lockedByTrainId && !r.isDiamondCrossing);
    expect(unlockedRoute).toBeDefined();

    const lockRes = engine.dispatch({
      type: 'MANUAL_SET_ROUTE',
      stationId: 'shinjuku',
      routeId: unlockedRoute!.id,
    });
    expect(lockRes.ok).toBe(true);
    expect(unlockedRoute!.lockedByTrainId).not.toBeNull();

    const releaseRes = engine.dispatch({
      type: 'MANUAL_RELEASE_ROUTE',
      stationId: 'shinjuku',
      routeId: unlockedRoute!.id,
    });
    expect(releaseRes.ok).toBe(true);
    expect(unlockedRoute!.lockedByTrainId).toBeNull();
  });

  it('does not convert MORNING_RUSH JK local trains into RAPID when KEIHIN_RAPID_SUSPEND is set to false', () => {
    const engine = createFreshMorningEngine();
    const jkLocalsBefore = engine
      .getSnapshot()
      .trains.filter((t) => t.lineId === 'JK' && t.trainType === 'LOCAL');
    expect(jkLocalsBefore.length).toBeGreaterThan(0);

    const res = engine.dispatch({
      type: 'SET_THROUGH_SERVICE',
      key: 'KEIHIN_RAPID_SUSPEND',
      active: false,
    });
    expect(res.ok).toBe(true);
    const convertedToRapid = jkLocalsBefore.filter((t) => t.trainType === 'RAPID');
    expect(convertedToRapid).toHaveLength(0);
  });
});

describe('Phase 1 Regression: Route Safety, Spare Return, Proactive Bonus & Recovery Feedback', () => {
  it('detects PREMATURE_RESUME_OBSTRUCTION and PROTECTION_RADIO_VIOLATION via getRouteFatalBlockers', () => {
    const engine = createFreshMorningEngine();
    const network = engine.getNetwork();
    const layout = network.stationLayouts['shinjuku'];
    const jyRoute = layout.routes.find((r) => !r.locked && r.lineIds.includes('JY'));
    expect(jyRoute).toBeDefined();

    engine.triggerManualIncident({
      type: 'HUMAN_ACCIDENT',
      lineId: 'JY',
      stationId: 'shinjuku',
      durationSec: 180,
    });

    const snap = engine.getSnapshot();
    const trainsById = Object.fromEntries(snap.trains.map((t) => [t.id, t]));
    const blockers = getRouteFatalBlockers('shinjuku', jyRoute!.id, {
      network,
      trainsById,
      incidents: snap.incidents,
      weather: snap.weather,
    });
    expect(blockers.length).toBeGreaterThan(0);
    expect(['PREMATURE_RESUME_OBSTRUCTION', 'PROTECTION_RADIO_VIOLATION']).toContain(
      blockers[0].code,
    );

    // Clear protectionRadioActive only -> should report PREMATURE_RESUME_OBSTRUCTION
    const internalInc = (
      engine as unknown as {
        incidentManager: {
          getActiveIncidents: () => Array<{
            safetyCleared?: boolean;
            protectionRadioActive: boolean;
          }>;
        };
      }
    ).incidentManager.getActiveIncidents()[0];
    internalInc.protectionRadioActive = false;

    const snap2 = engine.getSnapshot();
    const blockers2 = getRouteFatalBlockers('shinjuku', jyRoute!.id, {
      network,
      trainsById: Object.fromEntries(snap2.trains.map((t) => [t.id, t])),
      incidents: snap2.incidents,
      weather: snap2.weather,
    });
    expect(blockers2.length).toBeGreaterThan(0);
    expect(blockers2[0].code).toBe('PREMATURE_RESUME_OBSTRUCTION');
  });

  it('cycles spare trains back into the depot 120s after CANCEL_TRAIN', () => {
    const engine = createFreshMorningEngine();
    engine.setAutoSlowdownEnabled(false);
    engine.setSpeedMultiplier(1);

    const beforeDepots = engine.getSnapshot().depots;
    const targetDepot = beforeDepots.find((d) => d.spareCount > 0)!;
    expect(targetDepot).toBeDefined();
    const initialSpare = targetDepot.spareCount;
    const lineId = targetDepot.supportedLines[0];
    const dir = getValidDirectionsForDepot(targetDepot.id, targetDepot.stationId, lineId)[0];

    const dispRes = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: targetDepot.id,
      lineId,
      direction: dir,
    });
    expect(dispRes.ok).toBe(true);

    const afterDisp = engine.getSnapshot();
    const depotAfterDisp = afterDisp.depots.find((d) => d.id === targetDepot.id)!;
    expect(depotAfterDisp.spareCount).toBe(initialSpare - 1);

    const extraTrain = afterDisp.trains.find((t) => t.sourceDepotId === targetDepot.id);
    expect(extraTrain).toBeDefined();

    const cancelRes = engine.dispatch({
      type: 'CANCEL_TRAIN',
      trainId: extraTrain!.id,
      reason: 'テスト帰庫',
    });
    expect(cancelRes.ok).toBe(true);

    const afterCancel = engine.getSnapshot().depots.find((d) => d.id === targetDepot.id)!;
    expect(afterCancel.returningCount ?? 0).toBeGreaterThanOrEqual(1);
    expect(afterCancel.nextSpareReturnSec).toBeGreaterThan(0);

    // Advance 125s simulated time (25 * 5s)
    engine.setSpeedMultiplier(20);
    for (let i = 0; i < 25; i += 1) {
      engine.tick(0.25);
    }

    const afterReturn = engine.getSnapshot().depots.find((d) => d.id === targetDepot.id)!;
    expect(afterReturn.spareCount).toBe(initialSpare);
    expect(afterReturn.returningCount ?? 0).toBe(0);
  });

  it('awards +80pt proactive SHORT_TURN bonus ahead of a suspended line and emits recovery waves + audio', () => {
    const engine = createFreshMorningEngine();
    engine.setAutoSlowdownEnabled(false);

    const jcTrain = engine
      .getSnapshot()
      .trains.find(
        (t) =>
          t.lineId === 'JC' &&
          t.routeStations
            .slice(t.routeStationIndex + 1)
            .some((stId) => ['shinjuku', 'nakano', 'ochanomizu', 'tokyo'].includes(stId)),
      );
    expect(jcTrain).toBeDefined();

    // Suspend a JC segment
    const jcSeg = getSegmentBlocks(engine.getNetwork(), 'JC', 'tokyo', 'kanda', 'DOWN')[0];
    expect(jcSeg).toBeDefined();
    engine.dispatch({
      type: 'SUSPEND_SECTION',
      lineId: 'JC',
      fromStationId: jcSeg.fromStationId,
      toStationId: jcSeg.toStationId,
      reason: 'テスト見合わせ',
    });

    const scoreBefore = engine.getSnapshot().kpi.scorePoints;
    const forwardTurnHub = jcTrain!.routeStations
      .slice(jcTrain!.routeStationIndex + 1)
      .find((stId) => ['shinjuku', 'nakano', 'ochanomizu', 'tokyo'].includes(stId));
    expect(forwardTurnHub).toBeDefined();

    const turnRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: jcTrain!.id,
      turnStationId: forwardTurnHub!,
      autoTurnback: true,
    });
    expect(turnRes.ok).toBe(true);
    expect(engine.getSnapshot().kpi.scorePoints).toBeGreaterThanOrEqual(scoreBefore + 80);

    // Resume section -> emits RECOVERY_CHIME and recoveryWaves on live frame
    engine.drainAudioEvents();
    const resRes = engine.dispatch({
      type: 'RESUME_SECTION',
      lineId: 'JC',
      fromStationId: jcSeg.fromStationId,
      toStationId: jcSeg.toStationId,
      caution25: true,
    });
    expect(resRes.ok).toBe(true);
    const cues = engine.drainAudioEvents();
    expect(cues).toContain('RECOVERY_CHIME');
    expect((engine.getLiveRenderFrame().recoveryWaves ?? []).length).toBeGreaterThan(0);

    // Trigger incident then resolve via tick -> emits ALL_CLEAR_JINGLE
    engine.triggerManualIncident({
      type: 'TRESPASS',
      lineId: 'JY',
      stationId: 'shinjuku',
      durationSec: 2,
    });
    // triggerManualIncident clamps durationSec to >= 60s -> advance 14 * 5s = 70s
    engine.setSpeedMultiplier(20);
    const allCues: string[] = [];
    for (let i = 0; i < 14; i += 1) {
      engine.tick(0.25);
      allCues.push(...engine.drainAudioEvents());
    }
    expect(allCues).toContain('ALL_CLEAR_JINGLE');
  });
});
