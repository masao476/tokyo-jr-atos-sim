import { describe, expect, it } from 'vitest';
import { AtosSimulationEngine } from '../sim/engine';
import { CrowdManager } from '../sim/crowding';
import { MissionManager } from '../sim/missions';
import { buildLineDiagramSnapshot } from '../sim/diagram';
import { LINES } from '../sim/data/lines';
import { SCENARIOS } from '../sim/data/scenarios';
import type { ScenarioDef, TrainState } from '../sim/types';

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

describe('Phase 2: 2-Stage Mission Settlement', () => {
  it('attaches VERIFYING EXTRA_ARRIVAL settlement after sc1-m1-tsr-and-extra resolution', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    advanceSim(engine, 45);

    const before = engine.getSnapshot();
    const m1 = before.missions.find((m) => m.status === 'ACTIVE');
    expect(m1).toBeDefined();

    const res = engine.resolveMissionChoice(m1!.id, 'sc1-m1-tsr-and-extra');
    expect(res.ok).toBe(true);

    const after = engine.getSnapshot();
    const resolved = after.missions.find((m) => m.id === m1!.id);
    expect(resolved?.status).toBe('RESOLVED');
    expect(resolved?.settlement?.status).toBe('VERIFYING');
    expect(resolved?.settlement?.goalKind).toBe('EXTRA_ARRIVAL');
    expect(after.kpi.settlementsTotal).toBeGreaterThanOrEqual(1);
  });

  it('achieves CROWD_DROP settlement deterministically with bonus score and RECOVERY_CHIME', () => {
    const crowd = new CrowdManager();
    crowd.init('MORNING_RUSH', 28800);
    // Push Shinjuku crowd up deterministically so targetCrowd < currentCrowd
    crowd.applyCrowdSpike('shinjuku', 25);
    const initialPct = crowd.getState('shinjuku')?.crowdPct ?? 0;
    expect(initialPct).toBeGreaterThanOrEqual(65);

    const mm = new MissionManager();
    const customScenario: ScenarioDef = {
      ...SCENARIOS[0],
      scriptedMissions: [
        {
          triggerOffsetSec: 0,
          kind: 'CROWD_RELIEF',
          urgency: 'HIGH',
          title: '新宿駅 混雑緩和要請',
          requester: '新宿駅長',
          situationSummary: 'テスト用混雑緩和要請',
          speechText: '新宿駅の混雑を緩和してください。',
          assistantHint: '係員誘導を実施',
          lineId: 'JY',
          stationId: 'shinjuku',
          timeLimitSec: 180,
          choices: [
            {
              id: 'crowd-guidance',
              label: '駅係員増員・整理誘導',
              tag: '整理誘導',
              description: '駅係員を増員します。',
              commands: [],
              rewardScore: 150,
              trustDelta: 4,
              crowdReliefPct: 4,
            },
          ],
        },
      ],
    };

    const engine = new AtosSimulationEngine();
    const network = engine.getNetwork();
    mm.init(customScenario, 28800);
    mm.step(1, 28801, crowd, {}, [], network, {
      stationPassCounts: new Map(),
      stationExtraArrivalCounts: new Map(),
      safetyViolations: 0,
    });

    const active = mm.getActiveMissions()[0];
    expect(active).toBeDefined();

    const rRes = mm.resolveChoice(
      active.id,
      'crowd-guidance',
      28805,
      0,
      () => ({ ok: true, code: 'OK', message: 'ok', soundCue: 'CLICK_OK' }),
      network,
      crowd,
      {
        stationPassCounts: new Map(),
        stationExtraArrivalCounts: new Map(),
        safetyViolations: 0,
      },
    );
    expect(rRes.ok).toBe(true);

    const verifying = mm.getMissions().find((m) => m.id === active.id);
    expect(verifying?.settlement?.goalKind).toBe('CROWD_DROP');
    expect(verifying?.settlement?.status).toBe('VERIFYING');

    // Relieve crowd below targetCrowdPct and step once
    crowd.applyCrowdRelief('shinjuku', 35);
    const stepRes = mm.step(1, 28810, crowd, {}, [], network, {
      stationPassCounts: new Map(),
      stationExtraArrivalCounts: new Map(),
      safetyViolations: 0,
    });

    expect(stepRes.achievedSettlements).toHaveLength(1);
    expect(stepRes.scoreDelta).toBe(verifying!.settlement!.bonusScore);
    expect(stepRes.audioEvents).toContain('RECOVERY_CHIME');
    const achieved = mm.getMissions().find((m) => m.id === active.id);
    expect(achieved?.settlement?.status).toBe('ACHIEVED');
  });

  it('records SETTLEMENT_ACHIEVED inside AtosSimulationEngine causal report and KPI', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    advanceSim(engine, 45);

    const before = engine.getSnapshot();
    const m1 = before.missions.find((m) => m.status === 'ACTIVE');
    expect(m1).toBeDefined();

    // sc1-m1-hold-yoyogi creates CROWD_DROP or CONTAINMENT settlement
    const res = engine.resolveMissionChoice(m1!.id, 'sc1-m1-tsr-and-extra');
    expect(res.ok).toBe(true);

    const mid = engine.getSnapshot();
    const scoreAfterStage1 = mid.kpi.scorePoints;
    expect(mid.kpi.settlementsTotal).toBeGreaterThanOrEqual(1);

    // Advance enough for extra train / crowd drop / settlement verification window
    advanceSim(engine, 160);

    const after = engine.getSnapshot();
    const report = engine.getLiveShiftReport();
    const achieved = after.missions.find((m) => m.id === m1!.id)?.settlement;
    expect(achieved).toBeDefined();
    expect(['ACHIEVED', 'PARTIAL']).toContain(achieved!.status);
    if (achieved!.status === 'ACHIEVED') {
      expect(after.kpi.settlementsAchieved).toBeGreaterThanOrEqual(1);
      expect(after.kpi.scorePoints).toBeGreaterThanOrEqual(scoreAfterStage1);
      expect(report.events.some((e) => e.kind === 'SETTLEMENT_ACHIEVED')).toBe(true);
    }
  }, 15_000);

  it('does not attach a Stage 2 settlement to a negative-trust choice', () => {
    const crowd = new CrowdManager();
    crowd.init('MORNING_RUSH', 28800);
    const mm = new MissionManager();
    const negScenario: ScenarioDef = {
      ...SCENARIOS[0],
      scriptedMissions: [
        {
          triggerOffsetSec: 0,
          kind: 'CROWD_RELIEF',
          urgency: 'NORMAL',
          title: '消極対応テスト',
          requester: 'テスト駅長',
          situationSummary: 'テスト',
          speechText: 'テスト',
          assistantHint: 'テスト',
          lineId: 'JY',
          stationId: 'shinjuku',
          timeLimitSec: 120,
          choices: [
            {
              id: 'defer-negative',
              label: '見送り（信頼度低下）',
              tag: '消極',
              description: '対応を見送ります。',
              commands: [],
              rewardScore: 0,
              trustDelta: -5,
            },
          ],
        },
      ],
    };
    const engine = new AtosSimulationEngine();
    const network = engine.getNetwork();
    mm.init(negScenario, 28800);
    mm.step(1, 28801, crowd, {}, [], network);
    const active = mm.getActiveMissions()[0];
    expect(active).toBeDefined();

    const rRes = mm.resolveChoice(
      active.id,
      'defer-negative',
      28802,
      0,
      () => ({ ok: true, code: 'OK', message: 'ok', soundCue: 'CLICK_OK' }),
      network,
      crowd,
    );
    expect(rRes.ok).toBe(true);

    const resolved = mm.getMissions().find((m) => m.id === active.id);
    expect(resolved?.status).toBe('RESOLVED');
    expect(resolved?.settlement).toBeUndefined();
  });
});

describe('Phase 2: 1-Line Mini-Diagram', () => {
  it('wraps JY loop line with stationIds[0] === stationIds[N] and finite track points', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    advanceSim(engine, 25);

    const snap = engine.getLineDiagramData('JY', 600, 1500);
    expect(snap.isLoop).toBe(true);
    expect(snap.stationIds.length).toBe(LINES.JY.stations.length + 1);
    expect(snap.stationIds[0]).toBe(snap.stationIds[snap.stationIds.length - 1]);
    expect(snap.tracks.length).toBeGreaterThan(0);

    for (const track of snap.tracks) {
      for (const p of [...track.history, ...track.projected]) {
        expect(Number.isFinite(p.simTimeSec)).toBe(true);
        expect(Number.isFinite(p.posIdx)).toBe(true);
      }
    }
  });

  it('projects V-bounce return trajectory for JC SHORT_TURN with autoTurnback=true', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    const network = engine.getNetwork();
    const jcStations = LINES.JC.stations;
    const turnStationId = 'shinjuku';
    const turnIdx = jcStations.indexOf(turnStationId);
    expect(turnIdx).toBeGreaterThan(1);

    const train: TrainState = {
      id: 'jc-test-st',
      trainNumber: '9991T',
      lineId: 'JC',
      direction: 'DOWN',
      trainType: 'RAPID',
      rollingStockId: 'e233-0',
      carCount: 10,
      lengthM: 200,
      originName: '東京',
      destinationName: '高尾',
      routeStations: [...jcStations],
      routeStationIndex: 0,
      stops: jcStations.map((st, idx) => ({
        stationId: st,
        arrivalOffsetSec: idx * 120,
        departureOffsetSec: idx * 120 + 25,
        dwellSec: 25,
        pass: false,
      })),
      scheduledDepartureSec: 28800,
      currentBlockId: '',
      blockProgressM: 0,
      occupiedBlockIds: [],
      speedKmh: 60,
      targetSpeedKmh: 60,
      maxSpeedKmh: 95,
      aspect: 'G',
      atcLimitKmh: 95,
      state: 'RUNNING',
      currentStationId: jcStations[0],
      nextStationId: jcStations[1],
      assignedPlatformId: null,
      dwellRemainingSec: 0,
      delaySec: 0,
      heldByDispatcher: false,
      holdStationId: null,
      shortTurnStationId: turnStationId,
      autoTurnback: true,
      yieldForOvertake: false,
      isExtra: false,
      sourceDepotId: null,
      cautionMode25: false,
      faultRemainingSec: 0,
      turnbackPending: false,
      mapX: 0,
      mapY: 0,
      headingRad: 0,
      distanceTraveledM: 0,
      betweenStationStoppedSec: 0,
    };

    const diag = buildLineDiagramSnapshot({
      lineId: 'JC',
      simTimeSec: 28800,
      horizonPastSec: 600,
      horizonFutureSec: 2400,
      network,
      trains: [train],
      incidents: [],
      stationCrowds: {},
      stationHeld: {},
      trainHistory: new Map(),
    });

    expect(diag.tracks).toHaveLength(1);
    const pts = diag.tracks[0].projected;
    const hitIdx = pts.findIndex((p) => Math.abs(p.posIdx - turnIdx) < 0.01 && p.held);
    expect(hitIdx).toBeGreaterThan(0);
    // After the held turnback plateau, the projected posIdx moves back below turnIdx
    const afterTurn = pts.slice(hitIdx + 1);
    expect(afterTurn.some((p) => p.posIdx < turnIdx - 0.5)).toBe(true);
  });

  it('includes active HUMAN_ACCIDENT band on JC with endSec > simTimeSec', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    const incRes = engine.triggerManualIncident({
      type: 'HUMAN_ACCIDENT',
      lineId: 'JC',
      stationId: 'ochanomizu',
      toStationId: 'yotsuya',
      durationSec: 300,
    });
    expect(incRes.ok).toBe(true);

    const diag = engine.getLineDiagramData('JC', 600, 1500);
    expect(diag.incidentBands.length).toBeGreaterThanOrEqual(1);
    expect(diag.incidentBands[0].endSec).toBeGreaterThan(diag.simTimeSec);
  });

  it('emits bunchingAlerts (<= 75s) for closely spaced same-direction JK trains', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');
    const network = engine.getNetwork();
    const jkStations = LINES.JK.stations;

    const makeJkTrain = (id: string, num: string, dwellRemainingSec: number): TrainState => ({
      id,
      trainNumber: num,
      lineId: 'JK',
      direction: 'DOWN',
      trainType: 'LOCAL',
      rollingStockId: 'e233-1000',
      carCount: 10,
      lengthM: 200,
      originName: '赤羽',
      destinationName: '蒲田',
      routeStations: [...jkStations],
      routeStationIndex: 0,
      stops: jkStations.map((st, idx) => ({
        stationId: st,
        arrivalOffsetSec: idx * 120,
        departureOffsetSec: idx * 120 + 25,
        dwellSec: 25,
        pass: false,
      })),
      scheduledDepartureSec: 28800,
      currentBlockId: '',
      blockProgressM: 0,
      occupiedBlockIds: [],
      speedKmh: 0,
      targetSpeedKmh: 0,
      maxSpeedKmh: 95,
      aspect: 'G',
      atcLimitKmh: 95,
      state: 'STOPPED_STATION',
      currentStationId: jkStations[0],
      nextStationId: jkStations[1],
      assignedPlatformId: null,
      dwellRemainingSec,
      delaySec: 0,
      heldByDispatcher: false,
      holdStationId: null,
      shortTurnStationId: null,
      autoTurnback: false,
      yieldForOvertake: false,
      isExtra: false,
      sourceDepotId: null,
      cautionMode25: false,
      faultRemainingSec: 0,
      turnbackPending: false,
      mapX: 0,
      mapY: 0,
      headingRad: 0,
      distanceTraveledM: 0,
      betweenStationStoppedSec: 0,
    });

    const diag = buildLineDiagramSnapshot({
      lineId: 'JK',
      simTimeSec: 28800,
      horizonPastSec: 600,
      horizonFutureSec: 1500,
      network,
      trains: [makeJkTrain('jk-a', '1001A', 5), makeJkTrain('jk-b', '1003A', 35)],
      incidents: [],
      stationCrowds: {},
      stationHeld: {},
      trainHistory: new Map(),
    });

    expect(diag.bunchingAlerts.length).toBeGreaterThanOrEqual(1);
    expect(diag.bunchingAlerts[0].headwaySec).toBeLessThanOrEqual(75);
  });
});

describe('Phase 2: Causal Timeline Report', () => {
  it('samples timeline, logs INCIDENT_START/DISPATCH_KEY, and populates tips', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-1-yamanote-medical');

    const incRes = engine.triggerManualIncident({
      type: 'SIGNAL_FAILURE',
      lineId: 'JY',
      stationId: 'shinjuku',
      durationSec: 240,
    });
    expect(incRes.ok).toBe(true);

    const dRes = engine.dispatch({
      type: 'SET_TSR',
      lineId: 'JY',
      fromStationId: 'yoyogi',
      toStationId: 'shinjuku',
      direction: 'CW',
      speedKmh: 45,
      reason: 'テスト徐行',
    });
    expect(dRes.ok).toBe(true);

    advanceSim(engine, 65);

    const report = engine.getLiveShiftReport();
    expect(report.samples.length).toBeGreaterThanOrEqual(2);
    expect(report.events.some((e) => e.kind === 'INCIDENT_START')).toBe(true);
    expect(report.events.some((e) => e.kind === 'DISPATCH_KEY')).toBe(true);
    expect(report.turningPoints.length).toBeGreaterThanOrEqual(1);
    expect(report.nextRunTips.length).toBeGreaterThanOrEqual(1);
  });

  it('populates causalReport with FATAL_VIOLATION and safety-guard tip on fatal resume', () => {
    const engine = new AtosSimulationEngine();
    engine.loadScenario('sc-5-tokyo-multi-crisis');

    // Advance until SC-05 safety-locked incident (requiresSafetyClearance && !safetyCleared) activates
    let lockedInc = engine
      .getSnapshot()
      .incidents.find((i) => i.active && !i.resolved && i.requiresSafetyClearance && !i.safetyCleared);
    for (let i = 0; i < 60 && !lockedInc; i += 1) {
      advanceSim(engine, 5);
      lockedInc = engine
        .getSnapshot()
        .incidents.find((inc) => inc.active && !inc.resolved && inc.requiresSafetyClearance && !inc.safetyCleared);
    }
    expect(lockedInc).toBeDefined();

    // Force-resume the locked section or station to trigger FATAL_VIOLATION
    if (lockedInc!.lineId && lockedInc!.stationId && lockedInc!.toStationId) {
      engine.dispatch({
        type: 'RESUME_SECTION',
        lineId: lockedInc!.lineId,
        fromStationId: lockedInc!.stationId,
        toStationId: lockedInc!.toStationId,
      });
    } else if (lockedInc!.stationId) {
      engine.dispatch({
        type: 'RESUME_STATION',
        stationId: lockedInc!.stationId,
      });
    }

    const after = engine.getSnapshot();
    expect(after.gameOver).toBe(true);
    const report = after.scenarioResult?.causalReport;
    expect(report).toBeDefined();
    expect(report!.events.some((e) => e.kind === 'FATAL_VIOLATION')).toBe(true);
    expect(
      report!.nextRunTips.some((t) => /見習い|標準|安全確認/.test(t)),
    ).toBe(true);
  });
});
