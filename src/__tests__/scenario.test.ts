/**
 * TOKYO ATOS-23 — Scenario, Crowding, Mission & 60-Min Stress Tests (Upgrade v2)
 *
 * Verifies:
 * - All 5 scenarios load cleanly with immediate trains, 77-station crowding, zero collisions, zero NaNs
 * - Scripted incidents trigger properly in Scenario 1 and Scenario 5 (with active mission handling)
 * - Free mode presets (4) and manual incident triggers (all 8 IncidentTypes)
 * - Upgrade v2 station crowding dynamics (BUSY -> CRITICAL -> RESTRICTED, dwell extension,
 *   extra-train bonus, trust drain, 100% -> 85% -> <82% hysteresis)
 * - Upgrade v2 timed dispatch missions (speech queue, one-click choice resolution, combo multiplier,
 *   MANUAL_TRACKING + ACTIVE manual dispatch +150 bonus, passive idle SC-01 Game Over / non-S grade)
 * - Full 60-minute (3600s) headless MORNING_RUSH stress test (>100 peak trains, 0 collisions/NaNs/violations)
 */

import { describe, expect, it } from 'vitest';
import {
  CROWD_THRESHOLDS,
  CrowdManager,
} from '../sim/crowding';
import {
  FREE_MODE_PRESETS,
  MANUAL_INCIDENT_TEMPLATES,
  SCENARIOS,
} from '../sim/data/scenarios';
import { PASSENGER_STATION_IDS } from '../sim/data/stations';
import { AtosSimulationEngine } from '../sim/engine';
import {
  MANUAL_MODE_EXTRA_TIME_SEC,
  MANUAL_RESOLUTION_BONUS_SCORE,
} from '../sim/missions';
import type { IncidentType, SimulationSnapshot } from '../sim/types';

function assertNoDualBlockOccupancy(engine: AtosSimulationEngine, label: string): void {
  const blocks = engine.getNetwork().blocks;
  for (const [bid, blk] of Object.entries(blocks)) {
    const uniqueOccupants = new Set(blk.occupiedByTrainIds);
    expect(
      uniqueOccupants.size,
      `${label}: dual occupancy on ${bid} => ${blk.occupiedByTrainIds.join(', ')}`,
    ).toBeLessThanOrEqual(1);
    expect(
      blk.occupiedByTrainIds.length,
      `${label}: duplicate occupant ID on ${bid}`,
    ).toBe(uniqueOccupants.size);
  }
}

function assertNoNaNInSnapshot(snap: SimulationSnapshot, label: string): void {
  expect(Number.isFinite(snap.simTimeSec), `${label}: simTimeSec NaN`).toBe(true);
  expect(Number.isFinite(snap.kpi.onTimeRatePct), `${label}: onTimeRatePct NaN`).toBe(true);
  expect(Number.isFinite(snap.kpi.avgDelayMin), `${label}: avgDelayMin NaN`).toBe(true);
  expect(Number.isFinite(snap.kpi.reliabilityScore), `${label}: reliabilityScore NaN`).toBe(true);
  expect(Number.isFinite(snap.kpi.trustScore), `${label}: trustScore NaN`).toBe(true);

  for (const t of snap.trains) {
    expect(Number.isFinite(t.mapX), `${label}: ${t.id} mapX NaN`).toBe(true);
    expect(Number.isFinite(t.mapY), `${label}: ${t.id} mapY NaN`).toBe(true);
    expect(Number.isFinite(t.speedKmh), `${label}: ${t.id} speedKmh NaN`).toBe(true);
    expect(Number.isFinite(t.targetSpeedKmh), `${label}: ${t.id} targetSpeedKmh NaN`).toBe(true);
    expect(Number.isFinite(t.delaySec), `${label}: ${t.id} delaySec NaN`).toBe(true);
    expect(Number.isFinite(t.blockProgressM), `${label}: ${t.id} blockProgressM NaN`).toBe(true);
    expect(Number.isFinite(t.headingRad), `${label}: ${t.id} headingRad NaN`).toBe(true);
    expect(Number.isFinite(t.distanceTraveledM), `${label}: ${t.id} distanceTraveledM NaN`).toBe(true);
  }
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Advances simulation in fixed dt=0.25s substeps (speedMultiplier=20 => 5.0s sim per call)
 * while periodically yielding to the Node event loop so Vitest RPC heartbeats never time out.
 */
async function advanceSimSeconds(
  engine: AtosSimulationEngine,
  targetSimSec: number,
  options?: { autoResolveMissions?: boolean },
): Promise<void> {
  engine.setSpeedMultiplier(20);
  const steps = Math.ceil(targetSimSec / 5);
  for (let i = 1; i <= steps; i += 1) {
    engine.tick(0.25);

    if (options?.autoResolveMissions) {
      const snap = engine.getSnapshot();
      if (snap.scenarioCompleted || snap.gameOver) break;
      for (const m of snap.missions) {
        if (m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING') {
          const nonManual = m.choices.find((c) => !c.isManualMode);
          if (nonManual) {
            engine.resolveMissionChoice(m.id, nonManual.id);
          }
        }
      }
    }

    if (i % 8 === 0) {
      await yieldEventLoop();
    }
  }
}

describe('Scenarios, Scripted Incidents & Free Mode Presets', () => {
  it('loads all 5 scenarios cleanly with active trains, 77-station crowding, zero collisions, zero NaNs, and realistic departure boards', () => {
    expect(SCENARIOS).toHaveLength(5);

    const engine = new AtosSimulationEngine();
    for (const sc of SCENARIOS) {
      engine.loadScenario(sc.id);
      const snap = engine.getSnapshot();

      expect(snap.mode).toBe('SCENARIO');
      expect(snap.scenario?.id).toBe(sc.id);
      expect(snap.trains.length, `${sc.id} should spawn trains immediately`).toBeGreaterThan(20);
      expect(snap.kpi.safetyViolations).toBe(0);
      expect(snap.gameOver).toBe(false);
      expect(Object.keys(snap.stationCrowds)).toHaveLength(77);
      expect(snap.stationCrowds['hebikubo-jn']).toBeUndefined();

      assertNoDualBlockOccupancy(engine, sc.id);
      assertNoNaNInSnapshot(snap, sc.id);

      const tokyoDeps = engine.getStationDepartures('tokyo');
      const shinjukuDeps = engine.getStationDepartures('shinjuku');
      expect(tokyoDeps.length, `${sc.id} tokyo departures empty`).toBeGreaterThan(0);
      expect(shinjukuDeps.length, `${sc.id} shinjuku departures empty`).toBeGreaterThan(0);
    }
  });

  it('triggers all scripted incidents in Scenario 1 (sc-1-yamanote-medical)', async () => {
    const sc1 = SCENARIOS[0];
    const engine = new AtosSimulationEngine();
    engine.loadScenario(sc1.id);

    // Upgrade v2 trigger offsets: 25s (medical emergency at shinjuku), 660s (trespass at shin-okubo)
    await advanceSimSeconds(engine, 35, { autoResolveMissions: true });
    let incs = engine.getSnapshot().incidents;
    expect(incs.length).toBeGreaterThanOrEqual(1);
    expect(incs[0].type).toBe('MEDICAL_EMERGENCY');
    expect(incs[0].stationId).toBe('shinjuku');
    assertNoDualBlockOccupancy(engine, 'sc-1@35s');

    await advanceSimSeconds(engine, 640, { autoResolveMissions: true });
    incs = engine.getSnapshot().incidents;
    expect(incs.length).toBe(sc1.scriptedIncidents.length);
    expect(incs.some((i) => i.type === 'TRESPASS' && i.stationId === 'shin-okubo')).toBe(true);
    expect(engine.getSnapshot().gameOver).toBe(false);
    assertNoDualBlockOccupancy(engine, 'sc-1@675s');
    assertNoNaNInSnapshot(engine.getSnapshot(), 'sc-1@675s');
  }, 180_000);

  it('triggers all 6 scripted incidents in Scenario 5 multi-crisis (sc-5-tokyo-multi-crisis)', async () => {
    const sc5 = SCENARIOS[4];
    const engine = new AtosSimulationEngine();
    engine.loadScenario(sc5.id);

    // Upgrade v2 trigger offsets: 25s (JC), 120s (JA), 240s (JT), 780s (JE), 1320s (hebikubo), 1740s (JB)
    await advanceSimSeconds(engine, 255, { autoResolveMissions: true });
    let snap = engine.getSnapshot();
    expect(snap.incidents.some((i) => i.type === 'HUMAN_ACCIDENT' && i.lineId === 'JC')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'VEHICLE_FAULT' && i.lineId === 'JA')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'OVERHEAD_WIRE' && i.lineId === 'JT')).toBe(true);
    assertNoDualBlockOccupancy(engine, 'sc-5@255s');
    assertNoNaNInSnapshot(snap, 'sc-5@255s');

    await advanceSimSeconds(engine, 1500, { autoResolveMissions: true });
    snap = engine.getSnapshot();
    const restricted = Object.values(snap.stationCrowds)
      .filter((c) => c.entryRestricted)
      .map((c) => `${c.stationId}:${c.crowdPct}%`);
    expect(
      snap.incidents,
      `SC-05 ended early (gameOver=${snap.gameOver}, trust=${snap.kpi.trustScore}, simElapsed=${Math.round(snap.simTimeSec - sc5.startTimeSec)}s, resolved=${snap.kpi.missionsResolved}, expired=${snap.kpi.missionsExpired}, restricted=[${restricted.join(', ')}])`,
    ).toHaveLength(sc5.scriptedIncidents.length);
    expect(snap.incidents.some((i) => i.type === 'HIGH_WIND' && i.lineId === 'JE')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'SIGNAL_FAILURE' && i.stationId === 'hebikubo-jn')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'HEAVY_RAIN' && i.lineId === 'JB')).toBe(true);
    expect(snap.kpi.safetyViolations).toBe(0);
    assertNoDualBlockOccupancy(engine, 'sc-5@1755s');
    assertNoNaNInSnapshot(snap, 'sc-5@1755s');
  }, 300_000);

  it('loads all 4 free mode presets and triggers all 8 manual incident types', () => {
    expect(FREE_MODE_PRESETS).toHaveLength(4);
    expect(MANUAL_INCIDENT_TEMPLATES).toHaveLength(8);

    const engine = new AtosSimulationEngine();
    for (const preset of FREE_MODE_PRESETS) {
      engine.loadFreeMode(preset.config);
      const snap = engine.getSnapshot();
      expect(snap.mode).toBe('FREE');
      expect(snap.trains.length).toBeGreaterThan(10);
      expect(Object.keys(snap.stationCrowds)).toHaveLength(77);
      assertNoDualBlockOccupancy(engine, preset.id);
    }

    const types: IncidentType[] = [
      'MEDICAL_EMERGENCY',
      'VEHICLE_FAULT',
      'SIGNAL_FAILURE',
      'TRESPASS',
      'HUMAN_ACCIDENT',
      'HIGH_WIND',
      'HEAVY_RAIN',
      'OVERHEAD_WIRE',
    ];
    for (const t of types) {
      const res = engine.triggerManualIncident({
        type: t,
        lineId: 'JY',
        stationId: 'shinjuku',
        toStationId: 'yoyogi',
        durationSec: 120,
      });
      expect(res.ok, `manual incident ${t} failed`).toBe(true);
    }
    expect(engine.getSnapshot().incidents.length).toBe(8);
  });
});

describe('Upgrade v2: Station Crowding Dynamics', () => {
  it('initializes all 77 passenger stations and excludes hebikubo-jn', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    const crowds = engine.getSnapshot().stationCrowds;
    expect(Object.keys(crowds)).toHaveLength(77);
    expect(new Set(Object.keys(crowds))).toEqual(new Set(PASSENGER_STATION_IDS));
    expect(crowds['hebikubo-jn']).toBeUndefined();

    for (const sid of PASSENGER_STATION_IDS) {
      const c = crowds[sid];
      expect(c.stationId).toBe(sid);
      expect(c.capacity).toBeGreaterThan(0);
      expect(c.crowdPct).toBeGreaterThanOrEqual(0);
      expect(c.crowdPct).toBeLessThanOrEqual(100);
      expect(c.entryRestricted).toBe(false);
    }
  });

  it('escalates held major hub (shinjuku) through BUSY -> CRITICAL -> RESTRICTED and drains trustScore', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    const initialTrust = engine.getSnapshot().kpi.trustScore;
    expect(engine.dispatch({ type: 'HOLD_STATION', stationId: 'shinjuku' }).ok).toBe(true);

    // Block all incoming platforms at Shinjuku so trains cannot drain waiting passengers while testing pure escalation
    const shinjukuLayout = engine.getNetwork().stationLayouts['shinjuku'];
    for (const plat of shinjukuLayout.platforms) {
      plat.held = true;
    }

    const seenLevels = new Set<string>([engine.getSnapshot().stationCrowds['shinjuku'].level]);
    let restrictedSeen = false;

    for (let i = 0; i < 36; i += 1) {
      await advanceSimSeconds(engine, 10);
      const snap = engine.getSnapshot();
      const cs = snap.stationCrowds['shinjuku'];
      seenLevels.add(cs.level);
      if (cs.entryRestricted) {
        restrictedSeen = true;
        expect(cs.crowdPct).toBeGreaterThanOrEqual(CROWD_THRESHOLDS.RESTRICTED_PCT);
        break;
      }
    }

    expect(seenLevels.has('BUSY') || seenLevels.has('CRITICAL')).toBe(true);
    expect(restrictedSeen).toBe(true);

    // Continue briefly under entry restriction to confirm trust drain
    await advanceSimSeconds(engine, 20);
    const afterSnap = engine.getSnapshot();
    expect(afterSnap.stationCrowds['shinjuku'].entryRestricted).toBe(true);
    expect(afterSnap.kpi.entryRestrictedStations).toBeGreaterThanOrEqual(1);
    expect(afterSnap.kpi.trustScore).toBeLessThan(initialTrust);
  }, 120_000);

  it('extends dwell and relieves passengers on arrival (>=65%) with extra-train bonusScore, and enforces hysteresis', () => {
    const mgr = new CrowdManager();
    mgr.init('MORNING_RUSH', 28800);

    // Push Shinjuku to 85% (CRITICAL, >= EXTRA_DWELL_START_PCT=65)
    const beforeInit = mgr.getState('shinjuku')!;
    mgr.applyCrowdRelief('shinjuku', 100);
    mgr.applyCrowdSpike('shinjuku', 85);
    expect(mgr.getState('shinjuku')!.crowdPct).toBe(85);
    expect(mgr.getState('shinjuku')!.level).toBe('CRITICAL');

    const regularArrive = mgr.onTrainArrive('shinjuku', 10, false, 28810);
    expect(regularArrive.extraDwellSec).toBeGreaterThan(0);
    expect(regularArrive.boardedPassengers).toBeGreaterThan(0);
    expect(regularArrive.crowdPctAfter).toBeLessThan(85);

    // Reset to 85% and test extra train arrival -> larger relief & positive bonusScore
    mgr.applyCrowdRelief('shinjuku', 100);
    mgr.applyCrowdSpike('shinjuku', 85);
    const extraArrive = mgr.onTrainArrive('shinjuku', 10, true, 28820);
    expect(extraArrive.extraDwellSec).toBeGreaterThan(0);
    expect(extraArrive.boardedPassengers).toBeGreaterThan(regularArrive.boardedPassengers);
    expect(extraArrive.bonusScore).toBeGreaterThan(0);

    // Hysteresis: 100% -> 85% stays RESTRICTED, < 82% clears RESTRICTED
    mgr.applyCrowdRelief('shinjuku', 100);
    mgr.applyCrowdSpike('shinjuku', 100);
    expect(mgr.getState('shinjuku')!.crowdPct).toBe(100);
    expect(mgr.getState('shinjuku')!.entryRestricted).toBe(true);
    expect(mgr.getState('shinjuku')!.level).toBe('RESTRICTED');

    mgr.applyCrowdRelief('shinjuku', 15);
    expect(mgr.getState('shinjuku')!.crowdPct).toBe(85);
    expect(mgr.getState('shinjuku')!.entryRestricted).toBe(true);
    expect(mgr.getState('shinjuku')!.level).toBe('RESTRICTED');

    mgr.applyCrowdRelief('shinjuku', 5);
    expect(mgr.getState('shinjuku')!.crowdPct).toBe(80);
    expect(mgr.getState('shinjuku')!.crowdPct).toBeLessThan(CROWD_THRESHOLDS.RESTRICTION_CLEAR_PCT);
    expect(mgr.getState('shinjuku')!.entryRestricted).toBe(false);
    expect(mgr.getState('shinjuku')!.level).toBe('CRITICAL');
    expect(beforeInit.capacity).toBe(mgr.getState('shinjuku')!.capacity);
  });
});

describe('Upgrade v2: Timed Dispatch Missions & Game Over', () => {
  it('fires SC-01 first mission (~28s), populates Japanese speech queue, and resolves one-click choice with combo/score/popups', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    engine.drainSpeechQueue();

    await advanceSimSeconds(engine, 35);
    const snapAtMission = engine.getSnapshot();
    const m1 = snapAtMission.missions.find((m) => m.status === 'ACTIVE');
    expect(m1).toBeDefined();
    expect(m1!.stationId).toBe('shinjuku');

    const speeches = engine.drainSpeechQueue();
    expect(speeches.length).toBeGreaterThan(0);
    const missionSpeech = speeches.find((s) => s.category === 'MISSION');
    expect(missionSpeech).toBeDefined();
    expect(missionSpeech!.text).toMatch(/[\u3040-\u30ff\u4e00-\u9faf]/);

    // Resolve first mission via one-click choice ("sc1-m1-tsr-and-extra": reward 220)
    const resolveRes = engine.resolveMissionChoice(m1!.id, 'sc1-m1-tsr-and-extra');
    expect(resolveRes.ok).toBe(true);

    const afterM1 = engine.getSnapshot();
    expect(afterM1.kpi.missionsResolved).toBe(1);
    expect(afterM1.kpi.combo).toBe(1);
    expect(afterM1.kpi.scorePoints).toBeGreaterThanOrEqual(220);
    expect(afterM1.scorePopups.length).toBeGreaterThan(0);
    expect(afterM1.missions.find((m) => m.id === m1!.id)?.status).toBe('RESOLVED');

    // Wait for SC-01 Mission 2 (triggerOffsetSec: 340); resolve any intervening dynamic crowd mission so combo stays intact
    let m2Found = undefined as ReturnType<AtosSimulationEngine['getSnapshot']>['missions'][number] | undefined;
    for (let step = 0; step < 68; step += 1) {
      await advanceSimSeconds(engine, 5, { autoResolveMissions: false });
      const cur = engine.getSnapshot();
      const target = cur.missions.find(
        (m) => m.status === 'ACTIVE' && m.choices.some((c) => c.id === 'sc1-m2-caution-resume'),
      );
      if (target) {
        m2Found = target;
        break;
      }
      for (const dyn of cur.missions) {
        if (dyn.status === 'ACTIVE') {
          const nonManual = dyn.choices.find((c) => !c.isManualMode);
          if (nonManual) engine.resolveMissionChoice(dyn.id, nonManual.id);
        }
      }
    }
    expect(m2Found).toBeDefined();
    const kpiBeforeM2 = engine.getSnapshot().kpi;
    const resM2 = engine.resolveMissionChoice(m2Found!.id, 'sc1-m2-caution-resume');
    expect(resM2.ok).toBe(true);
    const afterM2 = engine.getSnapshot();
    expect(afterM2.kpi.combo).toBe(kpiBeforeM2.combo + 1);
    expect(afterM2.kpi.combo).toBeGreaterThanOrEqual(2);
    expect(afterM2.kpi.missionsResolved).toBe(kpiBeforeM2.missionsResolved + 1);
    const expectedM2MinDelta = Math.round(170 * (1 + kpiBeforeM2.combo * 0.2));
    expect(afterM2.kpi.scorePoints - kpiBeforeM2.scorePoints).toBeGreaterThanOrEqual(expectedM2MinDelta);
  }, 120_000);

  it('awards +150 pro manual bonus for matching dispatch in both ACTIVE and MANUAL_TRACKING states', async () => {
    // 1) ACTIVE mission matched directly by manual command
    const engineA = new AtosSimulationEngine();
    engineA.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engineA, 35);
    const mActive = engineA.getSnapshot().missions.find((m) => m.status === 'ACTIVE')!;
    expect(mActive).toBeDefined();

    const directRes = engineA.dispatch({
      type: 'HOLD_STATION',
      stationId: mActive.stationId,
    });
    expect(directRes.ok).toBe(true);
    expect(directRes.code).toBe('MANUAL_MISSION_RESOLVED');
    expect(engineA.getSnapshot().kpi.scorePoints).toBe(300 + MANUAL_RESOLUTION_BONUS_SCORE);
    expect(engineA.getSnapshot().kpi.combo).toBe(1);
    expect(engineA.getSnapshot().kpi.missionsResolved).toBe(1);

    // 2) MANUAL_TRACKING mission extends remainingSec by +30s and awards +150 bonus on manual dispatch
    const engineB = new AtosSimulationEngine();
    engineB.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engineB, 35);
    const mTrack = engineB.getSnapshot().missions.find((m) => m.status === 'ACTIVE')!;
    const remBefore = mTrack.remainingSec;

    const enterManual = engineB.resolveMissionChoice(mTrack.id, 'sc1-m1-manual');
    expect(enterManual.ok).toBe(true);
    expect(enterManual.code).toBe('MANUAL_MODE_STARTED');
    const mTrackAfter = engineB.getSnapshot().missions.find((m) => m.id === mTrack.id);
    expect(mTrackAfter?.status).toBe('MANUAL_TRACKING');
    expect(mTrackAfter?.remainingSec).toBeCloseTo(remBefore + MANUAL_MODE_EXTRA_TIME_SEC, 1);

    const manualRes = engineB.dispatch({
      type: 'SET_TSR',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
      speedKmh: 45,
      reason: '手動対応テスト',
    });
    expect(manualRes.ok).toBe(true);
    expect(manualRes.code).toBe('MANUAL_MISSION_RESOLVED');
    expect(engineB.getSnapshot().kpi.scorePoints).toBe(300 + MANUAL_RESOLUTION_BONUS_SCORE);
    expect(engineB.getSnapshot().kpi.missionsResolved).toBe(1);
  }, 60_000);

  it('does NOT earn S rank when SC-01 is left idle, draining trust to 0 and triggering gameOver/failed/D', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');

    // Run passively with zero player actions until completion or Game Over (max SC-01 duration = 1500s)
    engine.setSpeedMultiplier(20);
    for (let step = 1; step <= 320; step += 1) {
      engine.tick(0.25);
      const snap = engine.getSnapshot();
      if (snap.scenarioCompleted || snap.gameOver) break;
      if (step % 8 === 0) {
        await yieldEventLoop();
      }
    }

    const endSnap = engine.getSnapshot();
    console.info(
      `[SC-01 IDLE] completed=${endSnap.scenarioCompleted}, gameOver=${endSnap.gameOver}, trust=${endSnap.kpi.trustScore}, grade=${endSnap.scenarioResult?.grade}, failed=${endSnap.scenarioResult?.failed}, expired=${endSnap.kpi.missionsExpired}, restricted=${endSnap.scenarioResult?.entryRestrictionCount}, simElapsed=${Math.round(endSnap.simTimeSec - 28800)}s`,
    );

    expect(endSnap.scenarioCompleted).toBe(true);
    expect(endSnap.scenarioResult).not.toBeNull();
    expect(endSnap.scenarioResult!.grade).not.toBe('S');
    expect(endSnap.gameOver).toBe(true);
    expect(endSnap.scenarioResult!.failed).toBe(true);
    expect(endSnap.scenarioResult!.grade).toBe('D');
    expect(endSnap.kpi.trustScore).toBe(0);
  }, 240_000);
});

describe('60-Minute Headless MORNING_RUSH Stress Test', () => {
  it(
    'runs 3600s simulated time at dt=0.25s with >100 peak concurrent trains, zero collisions, zero NaNs, and zero safety violations',
    async () => {
      const engine = new AtosSimulationEngine();
      engine.loadFreeMode({
        period: 'MORNING_RUSH',
        weather: 'CLEAR',
        windSpeedMs: 4,
        lightingOverride: 'DAY',
      });
      engine.setSpeedMultiplier(20); // tick(0.25) => 5s sim time in 20 x 0.25s fixed substeps

      let peakActiveTrains = engine.getSnapshot().kpi.activeTrains;
      let minActiveTrains = peakActiveTrains;

      // 720 calls * 5s = 3600s (60 minutes simulated)
      for (let step = 1; step <= 720; step += 1) {
        engine.tick(0.25);

        // Sample every 60s simulated time (every 12 calls) and on the final call
        if (step % 12 === 0 || step === 720) {
          const snap = engine.getSnapshot();
          peakActiveTrains = Math.max(peakActiveTrains, snap.kpi.activeTrains);
          minActiveTrains = Math.min(minActiveTrains, snap.kpi.activeTrains);
          assertNoDualBlockOccupancy(engine, `stress@${step * 5}s`);
          assertNoNaNInSnapshot(snap, `stress@${step * 5}s`);
          expect(snap.kpi.safetyViolations).toBe(0);
        }

        if (step % 8 === 0) {
          await yieldEventLoop();
        }
      }

      const finalSnap = engine.getSnapshot();
      console.info(
        `[MORNING_RUSH 60m] peakActive=${peakActiveTrains}, minActive=${minActiveTrains}, finalActive=${finalSnap.kpi.activeTrains}, completed=${finalSnap.kpi.completedTrains}, avgDelayMin=${finalSnap.kpi.avgDelayMin}, onTimePct=${finalSnap.kpi.onTimeRatePct}, safetyViolations=${finalSnap.kpi.safetyViolations}, peakCrowd=${Math.max(...Object.values(finalSnap.stationCrowds).map((c) => c.peakCrowdPct))}%`,
      );

      expect(peakActiveTrains).toBeGreaterThan(100);
      expect(finalSnap.kpi.completedTrains).toBeGreaterThan(100);
      expect(finalSnap.kpi.safetyViolations).toBe(0);
      assertNoDualBlockOccupancy(engine, 'stress@final');
      assertNoNaNInSnapshot(finalSnap, 'stress@final');
    },
    480_000,
  );
});
