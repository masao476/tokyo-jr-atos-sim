/**
 * TOKYO ATOS-23 — Scenario, Crowding, Mission, Upgrade v3 & 60-Min Stress Tests
 *
 * Verifies:
 * - All 5 scenarios load cleanly with immediate trains, 77-station crowding, zero collisions, zero NaNs
 * - Scripted incidents trigger properly in Scenario 1 and Scenario 5 (with active mission handling)
 * - Free mode presets (4) and manual incident triggers (all 8 IncidentTypes)
 * - Upgrade v2 station crowding dynamics (BUSY -> CRITICAL -> RESTRICTED, dwell extension,
 *   extra-train bonus, trust drain, 100% -> 85% -> <82% hysteresis)
 * - Upgrade v2/v3 timed dispatch missions (speech queue, choice resolution, combo multiplier,
 *   multi-step manualSteps checklists, loophole closure, depot hard constraints, passive idle SC-01 Game Over)
 * - Upgrade v3 immutability (radioLogs, stationLayouts), assistantAdvice priority, partial turnback delay,
 *   skipToNextEvent & autoSlowdown, all 19 mission tradeoff/safety invariants, and S+ grading + C cap
 * - Full 60-minute (3600s) headless MORNING_RUSH stress test (>100 peak trains, 0 collisions/NaNs/violations/entry restrictions)
 */

import { describe, expect, it } from 'vitest';
import {
  CROWD_THRESHOLDS,
  CrowdManager,
} from '../sim/crowding';
import { LINES } from '../sim/data/lines';
import {
  FREE_MODE_PRESETS,
  MANUAL_INCIDENT_TEMPLATES,
  SCENARIOS,
} from '../sim/data/scenarios';
import { DEPOTS, PASSENGER_STATION_IDS, STATIONS } from '../sim/data/stations';
import { getSegmentBlocks } from '../sim/data/tracks';
import { AtosSimulationEngine } from '../sim/engine';
import {
  CROWD_GUIDANCE_COOLDOWN_SEC,
  MANUAL_MODE_EXTRA_TIME_SEC,
  MANUAL_RESOLUTION_BONUS_SCORE,
  MANUAL_STEP_PROGRESS_SCORE,
  MAX_CROWD_GUIDANCE_PER_SHIFT,
  MissionManager,
} from '../sim/missions';
import type {
  DispatchCommand,
  IncidentType,
  MissionChoice,
  ScenarioResult,
  SimulationSnapshot,
} from '../sim/types';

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
  // Disable v3 auto-slowdown inside headless fast-forward helper so 20x stays 20x.
  engine.setAutoSlowdownEnabled(false);
  engine.setSpeedMultiplier(20);
  const steps = Math.ceil(targetSimSec / 5);
  for (let i = 1; i <= steps; i += 1) {
    engine.tick(0.25);

    if (options?.autoResolveMissions) {
      const snap = engine.getSnapshot();
      if (snap.scenarioCompleted || snap.gameOver) break;
      for (const m of snap.missions) {
        if (m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING') {
          const nonManualChoices = m.choices.filter((c) => !c.isManualMode);
          for (const choice of nonManualChoices) {
            const res = engine.resolveMissionChoice(m.id, choice.id);
            if (res.ok) break;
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
        expect(cs.peakCrowdPct).toBeGreaterThanOrEqual(CROWD_THRESHOLDS.RESTRICTED_PCT);
        expect(cs.crowdPct).toBeGreaterThanOrEqual(CROWD_THRESHOLDS.RESTRICTION_CLEAR_PCT);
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
    const expectedM2MinDelta = Math.round(230 * (1 + kpiBeforeM2.combo * 0.2));
    expect(afterM2.kpi.scorePoints - kpiBeforeM2.scorePoints).toBeGreaterThanOrEqual(expectedM2MinDelta);
  }, 120_000);

  it('requires all manualSteps in both ACTIVE and MANUAL_TRACKING states before awarding +150 bonus', async () => {
    // 1) ACTIVE mission: Step 1 yields +40 progress (stays ACTIVE); Step 2 completes with +150 bonus
    const engineA = new AtosSimulationEngine();
    engineA.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engineA, 35);
    const mActive = engineA.getSnapshot().missions.find((m) => m.status === 'ACTIVE')!;
    expect(mActive).toBeDefined();
    expect(mActive.manualSteps?.length).toBe(2);

    const step1Res = engineA.dispatch({
      type: 'HOLD_STATION',
      stationId: 'yoyogi',
      lineId: 'JY',
      direction: 'CW',
    });
    expect(step1Res.ok).toBe(true);
    expect(step1Res.message).toContain('手動手順 1/2 達成');
    expect(engineA.getSnapshot().kpi.scorePoints).toBe(MANUAL_STEP_PROGRESS_SCORE);
    expect(engineA.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(engineA.getSnapshot().missions.find((m) => m.id === mActive.id)?.status).toBe('ACTIVE');

    const step2Res = engineA.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: 'depot-osaki',
      lineId: 'JY',
      direction: 'CW',
    });
    expect(step2Res.ok).toBe(true);
    expect(step2Res.code).toBe('MANUAL_MISSION_RESOLVED');
    expect(engineA.getSnapshot().kpi.scorePoints).toBe(
      MANUAL_STEP_PROGRESS_SCORE + 300 + MANUAL_RESOLUTION_BONUS_SCORE,
    );
    expect(engineA.getSnapshot().kpi.combo).toBe(1);
    expect(engineA.getSnapshot().kpi.missionsResolved).toBe(1);

    // 2) MANUAL_TRACKING mission extends remainingSec by +30s and tracks multi-step checklist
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

    const tsrStep = engineB.dispatch({
      type: 'SET_TSR',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
      direction: 'CW',
      speedKmh: 45,
      reason: '手動対応テスト',
    });
    expect(tsrStep.ok).toBe(true);
    expect(tsrStep.message).toContain('手動手順 1/2 達成');
    expect(engineB.getSnapshot().kpi.scorePoints).toBe(MANUAL_STEP_PROGRESS_SCORE);
    expect(engineB.getSnapshot().missions.find((m) => m.id === mTrack.id)?.status).toBe(
      'MANUAL_TRACKING',
    );

    const extraStep = engineB.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: 'depot-osaki',
      lineId: 'JY',
      direction: 'CW',
    });
    expect(extraStep.ok).toBe(true);
    expect(extraStep.code).toBe('MANUAL_MISSION_RESOLVED');
    expect(engineB.getSnapshot().kpi.scorePoints).toBe(
      MANUAL_STEP_PROGRESS_SCORE + 300 + MANUAL_RESOLUTION_BONUS_SCORE,
    );
    expect(engineB.getSnapshot().kpi.missionsResolved).toBe(1);
  }, 60_000);

  it('does NOT earn S rank when SC-01 is left idle, draining trust to 0 and triggering gameOver/failed/D', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    engine.setAutoSlowdownEnabled(false);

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
    expect(endSnap.scenarioResult!.grade).not.toBe('S+');
    expect(endSnap.gameOver).toBe(true);
    expect(endSnap.scenarioResult!.failed).toBe(true);
    expect(endSnap.scenarioResult!.grade).toBe('D');
    expect(endSnap.kpi.trustScore).toBe(0);
  }, 240_000);
});

describe('Upgrade v3 (P0+P1): Immutability, Advice, Multi-Step Checklists, Constraints, Tempo & S+ Grading', () => {
  it('returns immutable fresh radioLogs array on new log entries (P0-1)', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    const snap1 = engine.getSnapshot();
    const logs1Ref = snap1.radioLogs;
    const len1 = logs1Ref.length;

    expect(engine.dispatch({ type: 'HOLD_STATION', stationId: 'shinjuku' }).ok).toBe(true);
    const snap2 = engine.getSnapshot();

    expect(snap2.radioLogs).not.toBe(logs1Ref);
    expect(logs1Ref).toHaveLength(len1);
    expect(snap2.radioLogs.length).toBe(len1 + 1);
  });

  it('returns fresh cloned stationLayouts on getSnapshot() (P0-4)', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    const snap1 = engine.getSnapshot();
    const shinjuku1 = snap1.stationLayouts['shinjuku'];
    const heldStatesBefore = shinjuku1.platforms.map((p) => p.held);

    // Mutating returned snapshot must NOT affect engine internal state or subsequent snapshots
    shinjuku1.platforms[0].held = true;
    const snapAfterExternalMut = engine.getSnapshot();
    expect(snapAfterExternalMut.stationLayouts['shinjuku'].platforms[0].held).toBe(
      heldStatesBefore[0],
    );
    shinjuku1.platforms[0].held = heldStatesBefore[0];

    // Real engine dispatch mutation must NOT retroactively alter previous snapshot
    expect(
      engine.dispatch({
        type: 'HOLD_STATION',
        stationId: 'shinjuku',
        lineId: 'JY',
        direction: 'CW',
      }).ok,
    ).toBe(true);

    const snap2 = engine.getSnapshot();
    const shinjuku2 = snap2.stationLayouts['shinjuku'];

    expect(snap2.stationLayouts).not.toBe(snap1.stationLayouts);
    expect(shinjuku2).not.toBe(shinjuku1);
    expect(shinjuku2.platforms).not.toBe(shinjuku1.platforms);
    expect(shinjuku2.platforms[0]).not.toBe(shinjuku1.platforms[0]);
    expect(shinjuku2.turnouts[0]).not.toBe(shinjuku1.turnouts[0]);
    expect(shinjuku2.signals[0]).not.toBe(shinjuku1.signals[0]);
    expect(shinjuku2.routes[0]).not.toBe(shinjuku1.routes[0]);
    expect(shinjuku1.platforms.map((p) => p.held)).toEqual(heldStatesBefore);
    expect(shinjuku2.platforms.some((p) => p.held)).toBe(true);
  });

  it('computeAssistantAdvice shows HIGH/NORMAL active missions and MANUAL_TRACKING unchecked step labels (P0-2)', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engine, 35);

    const snapHigh = engine.getSnapshot();
    const m1 = snapHigh.missions.find((m) => m.status === 'ACTIVE')!;
    expect(m1).toBeDefined();
    expect(m1.urgency).toBe('HIGH');
    expect(snapHigh.assistantAdvice).toContain(m1.title);
    expect(snapHigh.assistantAdvice).not.toContain('運行順調');

    // Switch to MANUAL_TRACKING -> shows unchecked step 1 label
    expect(engine.resolveMissionChoice(m1.id, 'sc1-m1-manual').ok).toBe(true);
    const snapManual1 = engine.getSnapshot();
    expect(snapManual1.assistantAdvice).toContain('残2手順');
    expect(snapManual1.assistantAdvice).toContain(m1.manualSteps![0].label);
    expect(snapManual1.assistantAdvice).not.toContain('運行順調');

    // Complete step 1 -> shows unchecked step 2 label
    expect(
      engine.dispatch({
        type: 'HOLD_STATION',
        stationId: 'yoyogi',
        lineId: 'JY',
        direction: 'CW',
      }).ok,
    ).toBe(true);
    const snapManual2 = engine.getSnapshot();
    expect(snapManual2.assistantAdvice).toContain('残1手順');
    expect(snapManual2.assistantAdvice).toContain(m1.manualSteps![1].label);
    expect(snapManual2.assistantAdvice).not.toContain('運行順調');

    // Direct MissionManager check for NORMAL urgency mission with perfect KPI
    const mgr = new MissionManager();
    const crowdMgr = new CrowdManager();
    crowdMgr.init('MORNING_RUSH', 28800);
    mgr.init(
      {
        ...SCENARIOS[0],
        scriptedMissions: [
          {
            ...SCENARIOS[0].scriptedMissions![1],
            triggerOffsetSec: 0,
            urgency: 'NORMAL',
          },
        ],
      },
      28800,
    );
    mgr.step(1, 28801, crowdMgr, {}, []);
    const normalAdvice = mgr.computeAssistantAdvice(crowdMgr, [], {
      onTimeRatePct: 100,
      avgDelayMin: 0,
      trustScore: 100,
    });
    expect(normalAdvice).toContain(SCENARIOS[0].scriptedMissions![1].title);
    expect(normalAdvice).not.toContain('運行順調');
  });

  it('closes single-step and blank-train manual resolution loopholes', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engine, 35);
    const m1 = engine.getSnapshot().missions.find((m) => m.status === 'ACTIVE')!;
    expect(m1).toBeDefined();

    // Unrelated DISPATCH_EXTRA (JK from depot-kamata) must NOT complete or progress SC-01 M1
    const unrelatedExtra = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: 'depot-kamata',
      lineId: 'JK',
      direction: 'UP',
    });
    expect(unrelatedExtra.ok).toBe(true);
    expect(engine.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(engine.getSnapshot().kpi.scorePoints).toBe(0);

    // Unrelated train HOLD_TRAIN must NOT match or complete SC-01 M1
    const jkTrain = engine.getSnapshot().trains.find((t) => t.lineId === 'JK');
    expect(jkTrain).toBeDefined();
    expect(engine.dispatch({ type: 'HOLD_TRAIN', trainId: jkTrain!.id }).ok).toBe(true);
    expect(engine.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(engine.getSnapshot().kpi.scorePoints).toBe(0);

    // Even a matching JY DISPATCH_EXTRA alone only fulfills Step 2 (progress +40pt, NOT resolved!)
    const extraOnly = engine.dispatch({
      type: 'DISPATCH_EXTRA',
      depotId: 'depot-osaki',
      lineId: 'JY',
      direction: 'CW',
    });
    expect(extraOnly.ok).toBe(true);
    expect(extraOnly.message).toContain('手動手順 1/2 達成');
    expect(engine.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(engine.getSnapshot().kpi.scorePoints).toBe(MANUAL_STEP_PROGRESS_SCORE);
    const m1AfterExtra = engine.getSnapshot().missions.find((m) => m.id === m1.id)!;
    expect(m1AfterExtra.status).toBe('ACTIVE');
    expect(m1AfterExtra.manualSteps![0].completed).toBe(false);
    expect(m1AfterExtra.manualSteps![1].completed).toBe(true);

    // Direct MissionManager check: blank/missing train map fails legacy single-command match too
    const mgr = new MissionManager();
    const crowdMgr = new CrowdManager();
    crowdMgr.init('MORNING_RUSH', 28800);
    mgr.init(
      {
        ...SCENARIOS[0],
        scriptedMissions: [
          {
            ...SCENARIOS[0].scriptedMissions![0],
            triggerOffsetSec: 0,
            manualSteps: undefined,
            manualMatchCommands: ['HOLD_TRAIN'],
          },
        ],
      },
      28800,
    );
    mgr.step(1, 28801, crowdMgr, {}, []);
    const dummyOk = { ok: true, code: 'TRAIN_HELD', message: 'ok', soundCue: 'CLICK_OK' as const };
    expect(
      mgr.onManualDispatch({ type: 'HOLD_TRAIN', trainId: '' }, dummyOk, 28802, 0, {}),
    ).toBeNull();
    expect(
      mgr.onManualDispatch({ type: 'HOLD_TRAIN', trainId: jkTrain!.id }, dummyOk, 28802, 0, {
        [jkTrain!.id]: jkTrain!,
      }),
    ).toBeNull();
    expect(mgr.getStats().resolved).toBe(0);
  });

  it('rejects resolveChoice with DEPOT_UNAVAILABLE when depot is cooling down or depleted without executing prior commands', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engine, 35);
    const m1 = engine.getSnapshot().missions.find((m) => m.status === 'ACTIVE')!;
    expect(m1).toBeDefined();
    const yoyogiCwBlocks = getSegmentBlocks(engine.getNetwork(), 'JY', 'yoyogi', 'shinjuku', 'CW');
    const osakiDepot = engine.getNetwork().depots['depot-osaki'];

    // Case 1: cooldown active
    osakiDepot.cooldownRemainingSec = 45;
    const coolRes = engine.resolveMissionChoice(m1.id, 'sc1-m1-tsr-and-extra');
    expect(coolRes.ok).toBe(false);
    expect(coolRes.code).toBe('DEPOT_UNAVAILABLE');
    expect(coolRes.soundCue).toBe('BLOCK_REJECT');
    expect(engine.getSnapshot().missions.find((m) => m.id === m1.id)?.status).toBe('ACTIVE');
    expect(engine.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(engine.getSnapshot().kpi.scorePoints).toBe(0);
    expect(yoyogiCwBlocks.every((b) => b.tsrSpeedKmh === null)).toBe(true);

    // Case 2: spareCount === 0
    osakiDepot.cooldownRemainingSec = 0;
    osakiDepot.spareCount = 0;
    const emptyRes = engine.resolveMissionChoice(m1.id, 'sc1-m1-tsr-and-extra');
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.code).toBe('DEPOT_UNAVAILABLE');
    expect(emptyRes.soundCue).toBe('BLOCK_REJECT');
    expect(engine.getSnapshot().missions.find((m) => m.id === m1.id)?.status).toBe('ACTIVE');
    expect(engine.getSnapshot().kpi.missionsResolved).toBe(0);
    expect(yoyogiCwBlocks.every((b) => b.tsrSpeedKmh === null)).toBe(true);
  });

  it('carries realistic partial delay (> 0) in executeTurnback instead of resetting to 0', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    const candidate = engine
      .getSnapshot()
      .trains.find(
        (t) =>
          t.lineId === 'JY' &&
          t.currentStationId !== null &&
          ['osaki', 'shinjuku', 'ikebukuro', 'tabata', 'ueno', 'tamachi', 'shinagawa'].includes(
            t.currentStationId,
          ),
      );
    expect(candidate).toBeDefined();

    const prevDir = candidate!.direction;
    candidate!.delaySec = 240;
    candidate!.state = 'TURNBACK';
    const turnRes = engine.dispatch({
      type: 'SHORT_TURN',
      trainId: candidate!.id,
      turnStationId: candidate!.currentStationId!,
    });
    expect(turnRes.ok).toBe(true);
    expect(candidate!.direction).not.toBe(prevDir);
    expect(candidate!.delaySec).toBe(120);
    expect(candidate!.delaySec).toBeGreaterThan(0);
    expect(candidate!.delaySec).toBeLessThan(240);
  });

  it('skipToNextEvent jumps forward cleanly and autoSlowdown drops 10x/20x to 1x on urgent events', () => {
    // 1) skipToNextEvent stops at first incident (25s), then first mission (28s)
    const engineSkip = new AtosSimulationEngine();
    engineSkip.loadScenario('sc-1-yamanote-medical');
    engineSkip.setSpeedMultiplier(10);

    const jump1 = engineSkip.skipToNextEvent();
    expect(jump1.jumpedSec).toBeGreaterThanOrEqual(20);
    expect(jump1.jumpedSec).toBeLessThanOrEqual(30);
    expect(jump1.reason).toContain('新規障害発生');
    expect(engineSkip.getSnapshot().speedMultiplier).toBe(1);

    engineSkip.setSpeedMultiplier(10);
    const jump2 = engineSkip.skipToNextEvent();
    expect(jump2.jumpedSec).toBeGreaterThanOrEqual(1);
    expect(jump2.jumpedSec).toBeLessThanOrEqual(10);
    expect(jump2.reason).toContain('新規指令要請');
    expect(engineSkip.getSnapshot().speedMultiplier).toBe(1);

    // 2) autoSlowdown drops 10x and 20x to 1x on urgent event
    for (const mult of [10, 20] as const) {
      const eng = new AtosSimulationEngine();
      eng.loadScenario('sc-1-yamanote-medical');
      expect(eng.isAutoSlowdownEnabled()).toBe(true);
      eng.setSpeedMultiplier(mult);
      for (let i = 0; i < 20; i += 1) {
        eng.tick(0.25);
        if (eng.getSnapshot().speedMultiplier === 1) break;
      }
      expect(eng.getSnapshot().speedMultiplier).toBe(1);
      const reason = eng.drainAutoSlowdownEvent();
      expect(reason).not.toBeNull();
      expect(eng.drainAutoSlowdownEvent()).toBeNull();
    }

    // 3) When autoSlowdown is disabled, speedMultiplier stays at 10x across the incident
    const engNoSlow = new AtosSimulationEngine();
    engNoSlow.loadScenario('sc-1-yamanote-medical');
    engNoSlow.setAutoSlowdownEnabled(false);
    engNoSlow.setSpeedMultiplier(10);
    for (let i = 0; i < 15; i += 1) {
      engNoSlow.tick(0.25); // 2.5s each -> 37.5s total
    }
    expect(engNoSlow.getSnapshot().incidents.length).toBeGreaterThanOrEqual(1);
    expect(engNoSlow.getSnapshot().speedMultiplier).toBe(10);
    expect(engNoSlow.drainAutoSlowdownEvent()).toBeNull();
  });

  it('validates all 19 scripted missions: zero dominated pairs, zero caution25 inversions, and valid manualSteps', () => {
    const allMissions = SCENARIOS.flatMap((sc) =>
      (sc.scriptedMissions ?? []).map((m) => ({ scCode: sc.code, mission: m })),
    );
    expect(allMissions).toHaveLength(19);

    const hasCautionFlag = (choice: MissionChoice, expected: boolean): boolean =>
      choice.commands.some(
        (cmd) =>
          (cmd.type === 'RESUME_STATION' ||
            cmd.type === 'RESUME_SECTION' ||
            cmd.type === 'RESUME_TRAIN') &&
          cmd.caution25 === expected,
      );

    for (const { scCode, mission } of allMissions) {
      const ctx = `${scCode} ${mission.title}`;
      const nonManual = mission.choices.filter((c) => !c.isManualMode);
      expect(nonManual.length, `${ctx}: expected >=2 non-manual choices`).toBeGreaterThanOrEqual(2);

      // 1) Zero strictly dominated choice pairs across (rewardScore, trustDelta, crowdReliefPct)
      for (let i = 0; i < nonManual.length; i += 1) {
        for (let j = 0; j < nonManual.length; j += 1) {
          if (i === j) continue;
          const a = nonManual[i];
          const b = nonManual[j];
          const ar = a.crowdReliefPct ?? 0;
          const br = b.crowdReliefPct ?? 0;
          const aDominatesB =
            a.rewardScore >= b.rewardScore &&
            a.trustDelta >= b.trustDelta &&
            ar >= br &&
            (a.rewardScore > b.rewardScore || a.trustDelta > b.trustDelta || ar > br);
          expect(aDominatesB, `${ctx}: ${a.id} strictly dominates ${b.id}`).toBe(false);
        }
      }

      // 2) Zero caution25 safety inversions
      for (const safe of nonManual.filter((c) => hasCautionFlag(c, true))) {
        for (const unsafe of nonManual.filter((c) => hasCautionFlag(c, false))) {
          expect(
            safe.trustDelta,
            `${ctx}: caution25=true (${safe.id}) trustDelta must exceed caution25=false (${unsafe.id})`,
          ).toBeGreaterThan(unsafe.trustDelta);
          expect(
            safe.rewardScore,
            `${ctx}: caution25=true (${safe.id}) rewardScore must be >= caution25=false (${unsafe.id})`,
          ).toBeGreaterThanOrEqual(unsafe.rewardScore);
        }
      }

      // 3) Valid manualSteps definitions & canonical references
      expect(mission.manualSteps?.length ?? 0, `${ctx}: missing manualSteps`).toBeGreaterThanOrEqual(1);
      for (const step of mission.manualSteps!) {
        expect(step.id.length).toBeGreaterThan(0);
        expect(step.label.length).toBeGreaterThan(0);
        expect(step.commandTypes.length).toBeGreaterThan(0);
        expect(step.completed).toBe(false);
        if (step.targetStationId) {
          expect(STATIONS[step.targetStationId], `${ctx} ${step.id}: invalid targetStationId`).toBeDefined();
        }
        if (step.focusStationId) {
          expect(STATIONS[step.focusStationId], `${ctx} ${step.id}: invalid focusStationId`).toBeDefined();
        }
        if (step.targetLineId) {
          expect(LINES[step.targetLineId], `${ctx} ${step.id}: invalid targetLineId`).toBeDefined();
        }
        if (step.targetLineId && step.targetDirection) {
          expect(
            LINES[step.targetLineId].directions,
            `${ctx} ${step.id}: invalid targetDirection`,
          ).toContain(step.targetDirection);
        }
      }

      // 4) Validate choice command references
      for (const choice of nonManual) {
        for (const cmd of choice.commands as DispatchCommand[]) {
          if ('depotId' in cmd) {
            expect(DEPOTS[cmd.depotId], `${ctx} ${choice.id}: invalid depot ${cmd.depotId}`).toBeDefined();
          }
          if ('stationId' in cmd) {
            expect(STATIONS[cmd.stationId], `${ctx} ${choice.id}: invalid station ${cmd.stationId}`).toBeDefined();
          }
          if ('lineId' in cmd && cmd.lineId) {
            expect(LINES[cmd.lineId], `${ctx} ${choice.id}: invalid line ${cmd.lineId}`).toBeDefined();
          }
        }
      }
    }
  });

  it('defines S+ thresholds on all 5 scenarios and enforces S+ criteria and C cap on safety violation', () => {
    for (const sc of SCENARIOS) {
      const sp = sc.gradeThresholds['S+'];
      const s = sc.gradeThresholds.S;
      expect(sp, `${sc.code}: missing S+ threshold`).toBeDefined();
      expect(sp.minScore).toBeGreaterThan(s.minScore);
      expect(sp.minScorePoints).toBeGreaterThan(0);
      expect(sp.maxPeakCrowdPct).toBeGreaterThan(0);
      expect(sp.maxExpiredMissions).toBeDefined();
      expect(sp.maxEntryRestrictions).toBeDefined();
    }

    type EngineInternal = {
      buildScenarioResult: (failed: boolean) => ScenarioResult;
      trustScore: number;
      scorePoints: number;
      safetyViolations: number;
      completedTrains: number;
      completedOnTimeTrains: number;
      completedDelaySumSec: number;
      crowdManager: {
        getPeakCrowdPct: () => number;
        getEntryRestrictionCount: () => number;
      };
      missionManager: {
        getStats: () => { resolved: number; expired: number; totalTriggered: number };
      };
    };

    const createIdealSc1Engine = () => {
      const engine = new AtosSimulationEngine();
      engine.loadScenario('sc-1-yamanote-medical');
      const internal = engine as unknown as EngineInternal;
      internal.trustScore = 100;
      internal.scorePoints = 1600;
      internal.safetyViolations = 0;
      internal.completedTrains = 50;
      internal.completedOnTimeTrains = 50;
      internal.completedDelaySumSec = 0;
      internal.crowdManager.getPeakCrowdPct = () => 60;
      internal.crowdManager.getEntryRestrictionCount = () => 0;
      internal.missionManager.getStats = () => ({ resolved: 4, expired: 0, totalTriggered: 4 });
      return internal;
    };

    // Meets every S+ requirement
    expect(createIdealSc1Engine().buildScenarioResult(false).grade).toBe('S+');

    // Missing minScorePoints -> drops to S
    const lowPts = createIdealSc1Engine();
    lowPts.scorePoints = 500;
    expect(lowPts.buildScenarioResult(false).grade).toBe('S');

    // Exceeding maxPeakCrowdPct -> drops to S
    const highCrowd = createIdealSc1Engine();
    highCrowd.crowdManager.getPeakCrowdPct = () => 95;
    expect(highCrowd.buildScenarioResult(false).grade).toBe('S');

    // Exceeding maxExpiredMissions -> drops to S (rawScore = 100 - 8 + 6 = 98 >= 92)
    const withExpired = createIdealSc1Engine();
    withExpired.missionManager.getStats = () => ({ resolved: 3, expired: 1, totalTriggered: 4 });
    expect(withExpired.buildScenarioResult(false).grade).toBe('S');

    // Exceeding maxEntryRestrictions -> drops to S
    const withRestriction = createIdealSc1Engine();
    withRestriction.crowdManager.getEntryRestrictionCount = () => 1;
    expect(withRestriction.buildScenarioResult(false).grade).toBe('S');

    // Safety violation caps grade at C
    const violated = createIdealSc1Engine();
    violated.safetyViolations = 1;
    const violatedResult = violated.buildScenarioResult(false);
    expect(violatedResult.grade).toBe('C');
    expect(violatedResult.safetyViolations).toBe(1);

    // Failed scenario always yields D
    const failedRes = createIdealSc1Engine().buildScenarioResult(true);
    expect(failedRes.failed).toBe(true);
    expect(failedRes.grade).toBe('D');
  });
});

describe('Upgrade v4: Conductor Alerts, Clearance Log & Urgent Mission Pulse', () => {
  it('triggers CONDUCTOR door-reopen delay, radio log, popup, and kpi.doorReopenCount >= 1 when crowd >= 80%', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    // Spike Shinjuku crowd to 95% via CrowdManager so arriving trains immediately experience >= 80% crowding
    const crowdMgr = (
      engine as unknown as {
        crowdManager: { applyCrowdSpike: (stationId: string, pct: number) => void };
      }
    ).crowdManager;
    crowdMgr.applyCrowdSpike('shinjuku', 100);
    expect(engine.getSnapshot().stationCrowds['shinjuku'].crowdPct).toBeGreaterThanOrEqual(80);

    // Advance until at least one train arrives at Shinjuku and triggers door reopen
    let reopened = false;
    for (let step = 0; step < 30; step += 1) {
      await advanceSimSeconds(engine, 5);
      // Keep Shinjuku >= 90% in case earlier arrival drained slightly before check (idempotent spike)
      const snap = engine.getSnapshot();
      if ((snap.kpi.doorReopenCount ?? 0) >= 1) {
        reopened = true;
        break;
      }
      if ((snap.stationCrowds['shinjuku']?.crowdPct ?? 0) < 85) {
        crowdMgr.applyCrowdSpike('shinjuku', 30);
      }
    }

    const finalSnap = engine.getSnapshot();
    expect(reopened).toBe(true);
    expect(finalSnap.kpi.doorReopenCount ?? 0).toBeGreaterThanOrEqual(1);

    const conductorLog = finalSnap.radioLogs.find(
      (l) =>
        l.category === 'CONDUCTOR' &&
        l.stationId === 'shinjuku' &&
        l.text.includes('駆け込み・ドア挟まり発生') &&
        l.text.includes('再開閉'),
    );
    expect(conductorLog).toBeDefined();
    const delayMatch = conductorLog!.text.match(/約(\d+)秒遅れます/);
    expect(delayMatch).not.toBeNull();
    const extraSec = Number(delayMatch![1]);
    expect(extraSec).toBeGreaterThanOrEqual(15);
    expect(extraSec).toBeLessThanOrEqual(35);
  }, 60_000);

  it('triggers CONDUCTOR between-station stranded radio log and -2 trust penalty at betweenStationStoppedSec >= 180', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });

    // Pick a train currently between stations (non-platform block)
    let interTrain = engine
      .getSnapshot()
      .trains.find((t) => !t.currentBlockId.startsWith('PLAT:'));
    if (!interTrain) {
      await advanceSimSeconds(engine, 25);
      interTrain = engine
        .getSnapshot()
        .trains.find((t) => !t.currentBlockId.startsWith('PLAT:'));
    }
    expect(interTrain).toBeDefined();

    // Hold the train between stations and record baseline trust
    const holdRes = engine.dispatch({ type: 'HOLD_TRAIN', trainId: interTrain!.id });
    expect(holdRes.ok).toBe(true);

    engine.setAutoSlowdownEnabled(false);
    engine.setSpeedMultiplier(1); // 0.25s sim per tick(0.25) so we capture exact crossing tick

    let trustBeforeAlert = engine.getSnapshot().kpi.trustScore;
    let alertLogFound = false;
    let trustAfterAlert = trustBeforeAlert;

    // Max ~220s sim (880 ticks of 0.25s) — allow deceleration to <1 km/h plus 180s stopped
    for (let i = 0; i < 920; i += 1) {
      const before = engine.getSnapshot();
      const prevTrust = before.kpi.trustScore;
      engine.tick(0.25);
      const after = engine.getSnapshot();
      const strandedLog = after.radioLogs.find(
        (l) =>
          l.category === 'CONDUCTOR' &&
          l.trainNumber === interTrain!.trainNumber &&
          l.text.includes('駅間停車が3分を超えました'),
      );
      if (strandedLog) {
        trustBeforeAlert = prevTrust;
        trustAfterAlert = after.kpi.trustScore;
        alertLogFound = true;
        break;
      }
      if (i % 64 === 0) {
        await yieldEventLoop();
      }
    }

    expect(alertLogFound).toBe(true);
    expect(trustBeforeAlert - trustAfterAlert).toBe(2);
    expect(
      engine
        .getSnapshot()
        .radioLogs.some(
          (l) =>
            l.category === 'CONDUCTOR' &&
            l.trainNumber === interTrain!.trainNumber &&
            l.text.includes('駅間停車が3分を超えました'),
        ),
    ).toBe(true);
  }, 120_000);

  it('emits SC-01 safety clearance radio log after Shinjuku medical emergency finishes (safetyCleared === true)', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');

    // Trigger medical emergency at +25s
    await advanceSimSeconds(engine, 35, { autoResolveMissions: true });
    const activeMed = engine
      .getSnapshot()
      .incidents.find((i) => i.type === 'MEDICAL_EMERGENCY' && i.stationId === 'shinjuku');
    expect(activeMed).toBeDefined();
    expect(activeMed!.active).toBe(true);
    expect(activeMed!.requiresSafetyClearance).toBe(true);
    expect(activeMed!.safetyCleared).toBe(false);

    // Advance past 25s + 300s = 325s so medical emergency completes naturally
    await advanceSimSeconds(engine, 310, { autoResolveMissions: true });
    const snap = engine.getSnapshot();
    const finishedMed = snap.incidents.find((i) => i.id === activeMed!.id)!;
    expect(finishedMed.resolved).toBe(true);
    expect(finishedMed.safetyCleared).toBe(true);

    const clearanceLog = snap.radioLogs.find(
      (l) =>
        l.category === 'STATION' &&
        l.stationId === 'shinjuku' &&
        l.text.includes('【安全確認完了】') &&
        l.text.includes('25km/h安全確認運転で再開可能です'),
    );
    expect(clearanceLog).toBeDefined();
    expect(
      snap.radioLogs.some(
        (l) => l.category === 'ATOS' && l.stationId === 'shinjuku' && l.text.includes('【復旧通知】'),
      ),
    ).toBe(true);
  }, 120_000);

  it('emits MISSION_URGENT_PULSE audio cue approximately every 3s real time when an active mission has <= 30s remaining', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    await advanceSimSeconds(engine, 35);

    const missionMgr = (
      engine as unknown as {
        missionManager: { getActiveMissionRefs: () => Array<{ remainingSec: number }> };
      }
    ).missionManager;
    const active = missionMgr.getActiveMissionRefs();
    expect(active.length).toBeGreaterThanOrEqual(1);
    active[0].remainingSec = 20;

    engine.drainAudioEvents();
    engine.setSpeedMultiplier(0.5); // 12 * 0.25 * 0.5 = 1.5s sim, 3.0s real

    const emitted: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      engine.tick(0.25);
      emitted.push(...engine.drainAudioEvents());
    }
    expect(emitted).toContain('MISSION_URGENT_PULSE');
  });
});

describe('60-Minute Headless MORNING_RUSH Stress Test', () => {
  it(
    'runs 3600s simulated time at dt=0.25s with >100 peak concurrent trains, zero collisions, zero NaNs, zero safety violations, and zero entry restrictions',
    async () => {
      const engine = new AtosSimulationEngine();
      engine.loadFreeMode({
        period: 'MORNING_RUSH',
        weather: 'CLEAR',
        windSpeedMs: 4,
        lightingOverride: 'DAY',
      });
      engine.setAutoSlowdownEnabled(false);
      engine.setSpeedMultiplier(20); // tick(0.25) => 5s sim time in 20 x 0.25s fixed substeps

      let peakActiveTrains = engine.getSnapshot().kpi.activeTrains;
      let minActiveTrains = peakActiveTrains;
      let maxEntryRestricted = 0;

      // 720 calls * 5s = 3600s (60 minutes simulated)
      for (let step = 1; step <= 720; step += 1) {
        engine.tick(0.25);

        // Sample every 60s simulated time (every 12 calls) and on the final call
        if (step % 12 === 0 || step === 720) {
          const snap = engine.getSnapshot();
          peakActiveTrains = Math.max(peakActiveTrains, snap.kpi.activeTrains);
          minActiveTrains = Math.min(minActiveTrains, snap.kpi.activeTrains);
          maxEntryRestricted = Math.max(maxEntryRestricted, snap.kpi.entryRestrictedStations);
          assertNoDualBlockOccupancy(engine, `stress@${step * 5}s`);
          assertNoNaNInSnapshot(snap, `stress@${step * 5}s`);
          expect(snap.kpi.safetyViolations).toBe(0);
        }

        if (step % 8 === 0) {
          await yieldEventLoop();
        }
      }

      const finalSnap = engine.getSnapshot();
      const peakCrowd = Math.max(...Object.values(finalSnap.stationCrowds).map((c) => c.peakCrowdPct));
      console.info(
        `[MORNING_RUSH 60m] peakActive=${peakActiveTrains}, minActive=${minActiveTrains}, finalActive=${finalSnap.kpi.activeTrains}, completed=${finalSnap.kpi.completedTrains}, avgDelayMin=${finalSnap.kpi.avgDelayMin}, onTimePct=${finalSnap.kpi.onTimeRatePct}, safetyViolations=${finalSnap.kpi.safetyViolations}, entryRestrictions=${maxEntryRestricted}, peakCrowd=${peakCrowd}%`,
      );

      expect(peakActiveTrains).toBeGreaterThan(100);
      expect(finalSnap.kpi.completedTrains).toBeGreaterThan(100);
      expect(finalSnap.kpi.safetyViolations).toBe(0);
      expect(maxEntryRestricted).toBe(0);
      expect(finalSnap.kpi.entryRestrictedStations).toBe(0);
      assertNoDualBlockOccupancy(engine, 'stress@final');
      assertNoNaNInSnapshot(finalSnap, 'stress@final');
    },
    480_000,
  );
});

describe('Audit Regression: SC-05 Ochanomizu & SC-03 Wind Restoration', () => {
  it('spawns SC-05 1803T on JC_1, keeps JB moving, rejects departed ochanomizu SHORT_TURN, and avoids catch-22 trust drain', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-5-tokyo-multi-crisis');

    const initSnap = engine.getSnapshot();
    const t1803Init = initSnap.trains.find((t) => t.trainNumber === '1803T');
    expect(t1803Init).toBeDefined();
    expect(t1803Init!.assignedPlatformId).toBe('JC_1');
    expect(t1803Init!.currentBlockId).toBe('PLAT:ochanomizu:JC_1');

    const jbInitPos = new Map<string, string>();
    for (const t of initSnap.trains.filter((x) => x.lineId === 'JB')) {
      jbInitPos.set(t.id, `${t.routeStationIndex}:${t.currentBlockId}`);
    }

    let departRejected = false;
    for (let i = 0; i < 80; i += 1) {
      await advanceSimSeconds(engine, 5, { autoResolveMissions: false });
      const snap = engine.getSnapshot();
      const t1803 = snap.trains.find((t) => t.trainNumber === '1803T');
      if (t1803 && !departRejected && t1803.currentStationId === null) {
        const ocIdx = t1803.routeStations.indexOf('ochanomizu');
        if (ocIdx >= 0 && t1803.routeStationIndex >= ocIdx) {
          const r = engine.dispatch({
            type: 'SHORT_TURN',
            trainId: t1803.id,
            turnStationId: 'ochanomizu',
          });
          expect(r.ok).toBe(false);
          departRejected = true;
        }
      }
    }

    const finalSnap = engine.getSnapshot();
    let jbMoved = 0;
    for (const t of finalSnap.trains.filter((x) => x.lineId === 'JB')) {
      if (jbInitPos.get(t.id) !== `${t.routeStationIndex}:${t.currentBlockId}`) jbMoved += 1;
    }
    expect(jbMoved).toBeGreaterThanOrEqual(10);
    expect(departRejected).toBe(true);

    const lockedPenaltyLogs = finalSnap.radioLogs.filter(
      (l) =>
        l.category === 'CONDUCTOR' &&
        (l.trainNumber === '1803T' || l.trainNumber === '1808H' || l.trainNumber === '1806H') &&
        l.text.includes('駅間停車が3分を超えました'),
    );
    expect(lockedPenaltyLogs).toHaveLength(0);

    const waitInfoLogs = finalSnap.radioLogs.filter(
      (l) =>
        l.category === 'CONDUCTOR' &&
        (l.trainNumber === '1803T' || l.trainNumber === '1808H' || l.trainNumber === '1806H') &&
        l.text.includes('停止待機'),
    );
    expect(waitInfoLogs.length).toBeGreaterThan(0);
  }, 120_000);

  it('restores wind below 25m/s in SC-03 and allows M4 Choice 2 TSR clear without fatal violation', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-3-arakawa-storm');

    let m4Checked = false;
    for (let i = 0; i < 360; i += 1) {
      await advanceSimSeconds(engine, 5, { autoResolveMissions: false });
      const snap = engine.getSnapshot();
      for (const m of snap.missions) {
        if (m.status !== 'ACTIVE') continue;
        if (m.title.includes('強風帯通過')) {
          const windIncs = snap.incidents.filter((inc) => inc.type === 'HIGH_WIND');
          expect(windIncs.length).toBe(3);
          expect(windIncs.every((inc) => inc.resolved)).toBe(true);
          expect(snap.weather.windSpeedMs).toBeLessThan(25);

          const res = engine.resolveMissionChoice(m.id, m.choices[1].id);
          expect(res.ok).toBe(true);
          const after = engine.getSnapshot();
          expect(after.gameOver).toBe(false);
          expect(after.fatalViolation).toBeNull();
          m4Checked = true;
          break;
        }
        engine.resolveMissionChoice(m.id, m.choices[0].id);
      }
      if (m4Checked) break;
    }

    expect(m4Checked).toBe(true);
  }, 180_000);
});

describe('Phase 1 Regression: Crowd Guidance Budget, Dwell Cost & Combo Reset', () => {
  it('enforces MAX_CROWD_GUIDANCE_PER_SHIFT, 180s cooldown, +8s dwell cost, and resets combo on negative trustDelta', async () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    });
    engine.setAutoSlowdownEnabled(false);

    // Access internal managers cleanly for deterministic mission injection
    const mm = (engine as unknown as { missionManager: MissionManager }).missionManager;
    const cm = (engine as unknown as { crowdManager: CrowdManager }).crowdManager;

    // Force shinjuku crowd to BUSY/CRITICAL so dynamic guidance mission can be exercised
    const stCrowd = cm.getState('shinjuku');
    expect(stCrowd).toBeDefined();
    stCrowd!.crowdPct = 78;

    // Ensure there is a train stopped at shinjuku so we can verify +8s dwell cost
    const shinjukuTrain = engine.getSnapshot().trains.find((t) => t.currentStationId === 'shinjuku' && t.state === 'STOPPED_STATION');
    const dwellBefore = shinjukuTrain ? shinjukuTrain.dwellRemainingSec : null;

    // Helper to inject a dynamic crowd mission at shinjuku
    const mmInternal = mm as unknown as {
      missions: Array<{ id: string; choices: MissionChoice[] }>;
      createDynamicCrowdMission: (
        stationId: string,
        crowdPct: number,
        simTimeSec: number,
        trainsById: Record<string, unknown>,
        activeIncidents: unknown[],
        network?: unknown,
      ) => { id: string; choices: MissionChoice[] };
    };
    const pushCrowdMission = (simSec: number) => {
      const snap = engine.getSnapshot();
      const trainsById = Object.fromEntries(snap.trains.map((t) => [t.id, t]));
      const m = mmInternal.createDynamicCrowdMission(
        'shinjuku',
        78,
        simSec,
        trainsById,
        snap.incidents,
        engine.getNetwork(),
      );
      expect(m).toBeDefined();
      mmInternal.missions.push(m);
      return m;
    };

    // Use budget MAX_CROWD_GUIDANCE_PER_SHIFT times, spacing by CROWD_GUIDANCE_COOLDOWN_SEC
    for (let i = 0; i < MAX_CROWD_GUIDANCE_PER_SHIFT; i += 1) {
      const simTime = engine.getSnapshot().simTimeSec;
      const m = pushCrowdMission(simTime);
      const guideChoice = m.choices.find((c) => c.id === 'crowd-guidance');
      expect(guideChoice).toBeDefined();

      const res = engine.resolveMissionChoice(m.id, guideChoice!.id);
      expect(res.ok).toBe(true);

      if (i === 0 && shinjukuTrain && dwellBefore !== null) {
        const afterTrain = engine.getSnapshot().trains.find((t) => t.id === shinjukuTrain.id);
        expect(afterTrain!.dwellRemainingSec).toBeGreaterThanOrEqual(dwellBefore + 7.5);
      }

      if (i < MAX_CROWD_GUIDANCE_PER_SHIFT - 1) {
        // Immediately after use, budget cooldown should block a second crowd-guidance
        const mCool = pushCrowdMission(engine.getSnapshot().simTimeSec);
        const coolChoice = mCool.choices.find((c) => c.id === 'crowd-guidance')!;
        const coolRes = engine.resolveMissionChoice(mCool.id, coolChoice.id);
        expect(coolRes.ok).toBe(false);
        expect(coolRes.code).toBe('GUIDANCE_UNAVAILABLE');

        // Advance past cooldown (in exact simulated seconds)
        expect(engine.getSnapshot().crowdGuidanceCooldownSec).toBeGreaterThan(0);
        await advanceSimSeconds(engine, CROWD_GUIDANCE_COOLDOWN_SEC + 5, {
          autoResolveMissions: false,
        });
      }
    }

    // After exhausting MAX_CROWD_GUIDANCE_PER_SHIFT, remaining should be 0 even after cooldown
    await advanceSimSeconds(engine, CROWD_GUIDANCE_COOLDOWN_SEC + 5, {
      autoResolveMissions: false,
    });
    expect(engine.getSnapshot().crowdGuidanceRemaining).toBe(0);
    const mExhausted = pushCrowdMission(engine.getSnapshot().simTimeSec);
    const exhaustedChoice = mExhausted.choices.find((c) => c.id === 'crowd-guidance')!;
    const exhRes = engine.resolveMissionChoice(mExhausted.id, exhaustedChoice.id);
    expect(exhRes.ok).toBe(false);
    expect(exhRes.code).toBe('GUIDANCE_UNAVAILABLE');

    // Negative trustDelta choice resets combo to 0
    expect(engine.getSnapshot().kpi.combo).toBeGreaterThan(0);
    const negChoice: MissionChoice = {
      id: 'neg-test',
      label: 'テスト消極選択',
      tag: '消極',
      description: '信頼低下テスト',
      commands: [],
      rewardScore: 0,
      trustDelta: -5,
      crowdReliefPct: 0,
    };
    const mNeg = pushCrowdMission(engine.getSnapshot().simTimeSec);
    mNeg.choices.push(negChoice);
    const negRes = engine.resolveMissionChoice(mNeg.id, 'neg-test');
    expect(negRes.ok).toBe(true);
    expect(engine.getSnapshot().kpi.combo).toBe(0);
  }, 30_000);
});
