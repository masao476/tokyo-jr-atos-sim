/**
 * TOKYO ATOS-23 — Scenario Loading, Scripted Incidents & 60-Min Stress Tests
 *
 * Verifies all 5 scenarios load cleanly with immediate live trains, zero dual
 * block occupancies, zero NaNs, realistic departure boards, scripted incident
 * triggering (SC-01 & SC-05 multi-crisis), manual incident triggers across all
 * 8 IncidentTypes, and a full 60-minute (3600s) headless MORNING_RUSH stress test.
 */

import { describe, expect, it } from 'vitest';
import {
  FREE_MODE_PRESETS,
  MANUAL_INCIDENT_TEMPLATES,
  SCENARIOS,
} from '../sim/data/scenarios';
import { AtosSimulationEngine } from '../sim/engine';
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

function advanceSimSeconds(engine: AtosSimulationEngine, targetSimSec: number): void {
  // speedMultiplier = 20 with tick(0.25) executes exactly 5.0s sim time per call in 20 x 0.25s substeps
  engine.setSpeedMultiplier(20);
  const steps = Math.ceil(targetSimSec / 5);
  for (let i = 0; i < steps; i += 1) {
    engine.tick(0.25);
  }
}

describe('Scenarios, Scripted Incidents & Free Mode Presets', () => {
  it('loads all 5 scenarios cleanly with active trains, zero collisions, zero NaNs, and realistic departure boards', () => {
    expect(SCENARIOS).toHaveLength(5);

    const engine = new AtosSimulationEngine();
    for (const sc of SCENARIOS) {
      engine.loadScenario(sc.id);
      const snap = engine.getSnapshot();

      expect(snap.mode).toBe('SCENARIO');
      expect(snap.scenario?.id).toBe(sc.id);
      expect(snap.trains.length, `${sc.id} should spawn trains immediately`).toBeGreaterThan(20);
      expect(snap.kpi.safetyViolations).toBe(0);

      assertNoDualBlockOccupancy(engine, sc.id);
      assertNoNaNInSnapshot(snap, sc.id);

      const tokyoDeps = engine.getStationDepartures('tokyo');
      const shinjukuDeps = engine.getStationDepartures('shinjuku');
      expect(tokyoDeps.length, `${sc.id} tokyo departures empty`).toBeGreaterThan(0);
      expect(shinjukuDeps.length, `${sc.id} shinjuku departures empty`).toBeGreaterThan(0);
    }
  });

  it('triggers all scripted incidents in Scenario 1 (sc-1-yamanote-medical)', () => {
    const sc1 = SCENARIOS[0];
    const engine = new AtosSimulationEngine();
    engine.loadScenario(sc1.id);

    // Trigger offset 1: 90s (medical emergency at shinjuku)
    advanceSimSeconds(engine, 100);
    let incs = engine.getSnapshot().incidents;
    expect(incs.length).toBeGreaterThanOrEqual(1);
    expect(incs[0].type).toBe('MEDICAL_EMERGENCY');
    expect(incs[0].stationId).toBe('shinjuku');
    assertNoDualBlockOccupancy(engine, 'sc-1@100s');

    // Trigger offset 2: 1320s (trespass at shin-okubo) -> advance 1235s more to 1335s
    advanceSimSeconds(engine, 1235);
    incs = engine.getSnapshot().incidents;
    expect(incs.length).toBe(sc1.scriptedIncidents.length);
    expect(incs.some((i) => i.type === 'TRESPASS' && i.stationId === 'shin-okubo')).toBe(true);
    assertNoDualBlockOccupancy(engine, 'sc-1@1335s');
    assertNoNaNInSnapshot(engine.getSnapshot(), 'sc-1@1335s');
  }, 240_000);

  it('triggers scripted incidents in Scenario 5 multi-crisis (sc-5-tokyo-multi-crisis)', () => {
    const sc5 = SCENARIOS[4];
    const engine = new AtosSimulationEngine();
    engine.loadScenario(sc5.id);

    // First 3 critical crises trigger at 120s, 240s, 360s
    advanceSimSeconds(engine, 375);
    let snap = engine.getSnapshot();
    expect(snap.incidents.some((i) => i.type === 'HUMAN_ACCIDENT' && i.lineId === 'JC')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'VEHICLE_FAULT' && i.lineId === 'JA')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'OVERHEAD_WIRE' && i.lineId === 'JT')).toBe(true);
    assertNoDualBlockOccupancy(engine, 'sc-5@375s');
    assertNoNaNInSnapshot(snap, 'sc-5@375s');

    // Advance past 4200s (remaining trigger offsets: 1500s JE wind, 2700s Hebikubo signal, 4200s JB heavy rain)
    advanceSimSeconds(engine, 3840);
    snap = engine.getSnapshot();
    expect(snap.incidents).toHaveLength(sc5.scriptedIncidents.length);
    expect(snap.incidents.some((i) => i.type === 'HIGH_WIND' && i.lineId === 'JE')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'SIGNAL_FAILURE' && i.stationId === 'hebikubo-jn')).toBe(true);
    expect(snap.incidents.some((i) => i.type === 'HEAVY_RAIN' && i.lineId === 'JB')).toBe(true);
    expect(snap.kpi.safetyViolations).toBe(0);
    assertNoDualBlockOccupancy(engine, 'sc-5@4215s');
    assertNoNaNInSnapshot(snap, 'sc-5@4215s');
  }, 480_000);

  it('loads all 4 free mode presets and triggers all 8 manual incident types', () => {
    expect(FREE_MODE_PRESETS).toHaveLength(4);
    expect(MANUAL_INCIDENT_TEMPLATES).toHaveLength(8);

    const engine = new AtosSimulationEngine();
    for (const preset of FREE_MODE_PRESETS) {
      engine.loadFreeMode(preset.config);
      const snap = engine.getSnapshot();
      expect(snap.mode).toBe('FREE');
      expect(snap.trains.length).toBeGreaterThan(10);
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

describe('60-Minute Headless MORNING_RUSH Stress Test', () => {
  it(
    'runs 3600s simulated time at dt=0.25s with >100 peak concurrent trains, zero collisions, zero NaNs, and zero safety violations',
    () => {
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
      }

      const finalSnap = engine.getSnapshot();
      // Print telemetry summary for QA report
      console.info(
        `[MORNING_RUSH 60m] peakActive=${peakActiveTrains}, minActive=${minActiveTrains}, finalActive=${finalSnap.kpi.activeTrains}, completed=${finalSnap.kpi.completedTrains}, avgDelayMin=${finalSnap.kpi.avgDelayMin}, onTimePct=${finalSnap.kpi.onTimeRatePct}, safetyViolations=${finalSnap.kpi.safetyViolations}`,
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
