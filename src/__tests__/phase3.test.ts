import { describe, expect, it } from 'vitest';
import { AtosSimulationEngine } from '../sim/engine';
import {
  applyShiftResultToCareer,
  createDefaultCareerProfile,
  parseCareerProfile,
  serializeCareerProfile,
} from '../sim/career';
import {
  buildDailyScenario,
  createSeededRng,
  generateRandomIncidentInput,
} from '../sim/randomIncidents';
import type { ScenarioBestRecord, ScenarioResult } from '../sim/types';

function advanceSim(engine: AtosSimulationEngine, simSeconds: number): void {
  const prevSpeed = engine.getSnapshot().speedMultiplier;
  const targetSim = engine.getSnapshot().simTimeSec + simSeconds;
  const maxIters = Math.ceil(simSeconds / 2.5) + 40;
  for (let i = 0; i < maxIters; i += 1) {
    const snap = engine.getSnapshot();
    if (snap.gameOver || snap.scenarioCompleted || snap.simTimeSec >= targetSim) break;
    engine.setSpeedMultiplier(10);
    engine.tick(0.25);
  }
  engine.setSpeedMultiplier(prevSpeed);
}

describe('Phase 3: Random Incident Generator', () => {
  it('generates MINOR incidents without track suspension or protection radio', () => {
    const rng = createSeededRng(42);
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'AUTO',
    });

    for (let i = 0; i < 12; i += 1) {
      const spec = generateRandomIncidentInput({
        config: { frequency: 'CHAOS', impact: 'MINOR', lineScope: 'ALL' },
        activeIncidents: [],
        rng,
      });
      expect(spec.suspendsTrackOverride).toBe(false);
      expect(spec.activatesProtectionRadioOverride).toBe(false);
      expect(['LOW', 'MEDIUM']).toContain(spec.severityOverride);
      expect(spec.durationSec).toBeGreaterThanOrEqual(120);
      expect(spec.durationSec).toBeLessThanOrEqual(240);
    }

    const first = generateRandomIncidentInput({
      config: { frequency: 'CHAOS', impact: 'MINOR', lineScope: 'ALL' },
      activeIncidents: [],
      rng: createSeededRng(42),
    });
    const res = engine.triggerManualIncident(first);
    expect(res.ok).toBe(true);
    const active = engine.getSnapshot().incidents.find((inc) => inc.active && !inc.resolved);
    expect(active).toBeDefined();
    expect(active!.suspendsTrack).toBe(false);
    expect(active!.protectionRadioActive).toBe(false);
  });

  it('generates SEVERE incidents with HIGH/CRITICAL severity and 300-600s duration', () => {
    const rng = createSeededRng(99);
    for (let i = 0; i < 15; i += 1) {
      const spec = generateRandomIncidentInput({
        config: { frequency: 'CHAOS', impact: 'SEVERE', lineScope: 'ALL' },
        activeIncidents: [],
        rng,
      });
      expect(['HIGH', 'CRITICAL']).toContain(spec.severityOverride);
      expect(spec.durationSec).toBeGreaterThanOrEqual(300);
      expect(spec.durationSec).toBeLessThanOrEqual(600);
    }
  });

  it('strictly constrains generated incidents to lineScope when specified', () => {
    const rng = createSeededRng(123);
    for (let i = 0; i < 20; i += 1) {
      const spec = generateRandomIncidentInput({
        config: { frequency: 'MEDIUM', impact: 'MIXED', lineScope: 'JC' },
        activeIncidents: [],
        rng,
      });
      expect(spec.lineId).toBe('JC');
    }
  });

  it('auto-triggers random incidents on CHAOS and stops skipToNextEvent', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'DAYTIME',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'AUTO',
    });
    engine.setRandomIncidentConfig({
      frequency: 'CHAOS',
      impact: 'MODERATE',
      lineScope: 'ALL',
      seed: 7,
    });

    advanceSim(engine, 110);
    const snap = engine.getSnapshot();
    expect(snap.randomIncidents?.triggeredCount).toBeGreaterThanOrEqual(1);
    expect(snap.incidents.length).toBeGreaterThanOrEqual(1);

    const engine2 = new AtosSimulationEngine();
    engine2.loadFreeMode({
      period: 'DAYTIME',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'AUTO',
    });
    engine2.setRandomIncidentConfig({
      frequency: 'CHAOS',
      impact: 'MODERATE',
      lineScope: 'ALL',
      seed: 7,
    });
    const skipped = engine2.skipToNextEvent(200);
    expect(skipped.jumpedSec).toBeGreaterThan(0);
    expect(skipped.reason).toContain('障害');
  }, 15_000);

  it('keeps auto random OFF silent and still supports triggerRandomIncidentNow()', () => {
    const engine = new AtosSimulationEngine();
    engine.loadFreeMode({
      period: 'DAYTIME',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'AUTO',
    });
    advanceSim(engine, 180);
    expect(engine.getSnapshot().randomIncidents?.triggeredCount).toBe(0);
    expect(engine.getSnapshot().incidents).toHaveLength(0);

    const res = engine.triggerRandomIncidentNow();
    expect(res.ok).toBe(true);
    const after = engine.getSnapshot();
    expect(after.randomIncidents?.triggeredCount).toBe(1);
    expect(after.incidents.length).toBe(1);
  });
});

describe('Phase 3: Daily Shift', () => {
  it('generates deterministic daily scenarios per dateKey and differs across dates', () => {
    const a1 = buildDailyScenario('2026-12-31');
    const a2 = buildDailyScenario('2026-12-31');
    const b = buildDailyScenario('2027-01-01');

    expect(a1).toEqual(a2);
    expect(a1.code).toBe('DY-1231');
    expect(a1.isDaily).toBe(true);
    expect(a1.scriptedIncidents).toHaveLength(3);
    expect(a1.scriptedMissions).toHaveLength(3);
    expect(b.code).toBe('DY-0101');
    expect(b.id).not.toBe(a1.id);
    expect(JSON.stringify(b.scriptedIncidents)).not.toBe(JSON.stringify(a1.scriptedIncidents));
  });

  it('loads daily shift cleanly and runs 60s with zero NaNs', () => {
    const engine = new AtosSimulationEngine();
    const sc = engine.loadDailyShift('2026-12-31');
    expect(sc.code).toBe('DY-1231');

    const startSnap = engine.getSnapshot();
    expect(startSnap.shiftKind).toBe('DAILY');
    expect(startSnap.trains.length).toBeGreaterThan(20);

    advanceSim(engine, 60);
    const after = engine.getSnapshot();
    expect(Number.isFinite(after.kpi.onTimeRatePct)).toBe(true);
    expect(Number.isFinite(after.kpi.trustScore)).toBe(true);
    expect(after.trains.every((t) => Number.isFinite(t.mapX) && Number.isFinite(t.mapY))).toBe(true);
  });
});

describe('Phase 3: Endless Shift', () => {
  it('escalates threat level over time, spawns random incidents, and finishes with handover report', () => {
    const engine = new AtosSimulationEngine();
    engine.loadEndlessMode({
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'AUTO',
      randomIncidents: {
        frequency: 'CHAOS',
        impact: 'MINOR',
        lineScope: 'ALL',
        seed: 11,
      },
    });

    const start = engine.getSnapshot();
    expect(start.mode).toBe('ENDLESS');
    expect(start.shiftKind).toBe('ENDLESS');
    expect(start.endless?.threatLevel).toBe(1);

    advanceSim(engine, 440);
    const mid = engine.getSnapshot();
    expect(mid.endless?.threatLevel).toBeGreaterThanOrEqual(2);
    expect(mid.randomIncidents?.triggeredCount).toBeGreaterThanOrEqual(1);

    const result = engine.finishEndlessShift();
    expect(result).not.toBeNull();
    expect(result!.shiftKind).toBe('ENDLESS');
    expect(result!.elapsedSec).toBeGreaterThanOrEqual(420);
    expect(result!.causalReport).toBeDefined();
    expect(['S+', 'S', 'A', 'B', 'C', 'D']).toContain(result!.grade);
  }, 30_000);
});

describe('Phase 3: Career Progression & Medals', () => {
  it('awards XP, promotes rank at 500 XP, unlocks medals, blocks fatal XP, and migrates legacy records', () => {
    const legacy: Record<string, ScenarioBestRecord> = {
      'sc-1-yamanote-medical': {
        scenarioId: 'sc-1-yamanote-medical',
        bestGrade: 'A',
        bestScorePoints: 640,
        bestReliability: 88,
        updatedAtIso: '2026-12-01T00:00:00.000Z',
      },
    };
    const initial = parseCareerProfile(null, legacy);
    expect(initial.scenarioBests['sc-1-yamanote-medical']?.bestGrade).toBe('A');

    // Run 1: S+ Daily Shift with random ON & 2 settlements -> promotes TRAINEE -> ASSISTANT
    const dailyRes: ScenarioResult = {
      scenarioId: 'daily-2026-12-31',
      grade: 'S+',
      score: 96,
      onTimeRatePct: 95,
      avgDelayMin: 0.8,
      completedTrains: 80,
      cancelledTrains: 0,
      safetyViolations: 0,
      incidentsResolved: 3,
      summaryText: 'test',
      failed: false,
      scorePoints: 1800,
      maxCombo: 3,
      missionsResolved: 3,
      missionsTotal: 3,
      entryRestrictionCount: 0,
      peakCrowdPct: 70,
      shiftKind: 'DAILY',
      elapsedSec: 1500,
      dailyDateKey: '2026-12-31',
      randomFrequencyUsed: 'MEDIUM',
      randomIncidentsTriggered: 2,
      causalReport: {
        samples: [],
        events: [],
        turningPoints: [],
        nextRunTips: [],
        settlementsAchieved: 2,
        settlementsTotal: 2,
      },
    };

    const r1 = applyShiftResultToCareer(initial, dailyRes, '日替わり指令 12/31', '2026-12-31T08:00:00Z');
    expect(r1.outcome.xpEarned).toBeGreaterThanOrEqual(500);
    expect(r1.outcome.promoted).toBe(true);
    expect(r1.outcome.previousRank.id).toBe('TRAINEE');
    expect(r1.outcome.newRank.id).toBe('ASSISTANT');
    expect(r1.profile.unlockedMedalIds).toContain('FIRST_SHIFT');
    expect(r1.profile.unlockedMedalIds).toContain('ZERO_VIOLATION');
    expect(r1.profile.unlockedMedalIds).toContain('GRADE_S');
    expect(r1.profile.unlockedMedalIds).toContain('GRADE_S_PLUS');
    expect(r1.profile.unlockedMedalIds).toContain('DAILY_CLEAR');
    expect(r1.profile.unlockedMedalIds).toContain('RANDOM_SURVIVOR');

    // Run 2: Endless 15m run
    const endlessRes: ScenarioResult = {
      ...dailyRes,
      scenarioId: 'endless-shift',
      shiftKind: 'ENDLESS',
      dailyDateKey: undefined,
      elapsedSec: 960,
      endlessThreatLevel: 3,
    };
    const r2 = applyShiftResultToCareer(r1.profile, endlessRes, 'エンドレスシフト', '2026-12-31T09:00:00Z');
    expect(r2.profile.unlockedMedalIds).toContain('ENDLESS_15M');
    expect(r2.profile.endlessBestSec).toBe(960);

    // Run 3: Fatal safety accident -> strictly 0 XP
    const fatalRes: ScenarioResult = {
      ...dailyRes,
      failed: true,
      grade: 'D',
      safetyViolations: 1,
      fatalViolation: {
        code: 'PREMATURE_RESUME_OBSTRUCTION',
        title: 'テスト重大事故',
        detail: '安全確認未完了',
      },
    };
    const r3 = applyShiftResultToCareer(r2.profile, fatalRes, '重大事故テスト', '2026-12-31T10:00:00Z');
    expect(r3.outcome.xpEarned).toBe(0);
    expect(r3.profile.xp).toBe(r2.profile.xp);

    // Round-trip serialization
    const serialized = serializeCareerProfile(r3.profile);
    const reloaded = parseCareerProfile(serialized);
    expect(reloaded.xp).toBe(r3.profile.xp);
    expect(reloaded.endlessBestSec).toBe(960);
    expect(reloaded.unlockedMedalIds).toEqual(r3.profile.unlockedMedalIds);

    // Default clean profile check
    expect(createDefaultCareerProfile().xp).toBe(0);
  });
});
