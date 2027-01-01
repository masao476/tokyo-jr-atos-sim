/**
 * TOKYO ATOS LITE & Japanese Radio TTS Unit/Integration Tests
 * (src/__tests__/lite.test.ts)
 */

import { describe, expect, it } from 'vitest';
import {
  castVoicesByRole,
  classifyVoiceQualityTier,
  formatJapaneseRailSpeech,
  formatTrainCallsignJa,
  scoreJapaneseVoiceQuality,
  type VoiceDescriptor,
} from '../audio/jpRailSpeech';
import { LiteController } from '../lite/liteController';
import { LITE_STAGES, buildLiteCustomRandomStage } from '../lite/liteStages';

function advanceLiteSim(
  ctrl: LiteController,
  targetSimSec: number,
  options?: { keepAlive?: boolean },
): void {
  const startElapsed = ctrl.getSnapshot().elapsedSec;
  ctrl.setSpeedMultiplier(8);
  for (let i = 0; i < Math.ceil(targetSimSec / 2) + 20; i += 1) {
    const snap = ctrl.getSnapshot();
    if (snap.status !== 'RUNNING') break;
    if (snap.elapsedSec - startElapsed >= targetSimSec) break;
    if (options?.keepAlive) {
      for (const s of snap.strips) {
        if (s.stressPct >= 55 && s.phase !== 'SAFETY_WAIT') {
          const act = s.actions.find(
            (a) =>
              a.kind === 'EXTEND_HOLD' ||
              a.kind === 'CLEAR_APPROACH' ||
              a.kind === 'PRECLEAR_DEPART',
          );
          if (act) ctrl.executeAction(act);
        }
      }
    }
    ctrl.tick(0.25);
  }
}

describe('jpRailSpeech — Natural Japanese Railway TTS Formatter & Voice Tier Gating', () => {
  it('formats JR train callsigns with native digits and preserves natural kanji pitch accent', () => {
    expect(formatTrainCallsignJa('104', 'G')).toBe('104ジー');
    expect(formatTrainCallsignJa('1803', 'T')).toBe('1803ティー');
    expect(formatTrainCallsignJa('1220', 'G')).toBe('1220ジー');

    const speech = formatJapaneseRailSpeech('104G、新宿14番線、出発進行！発車よろしいです。');
    expect(speech).toBe('104ジー、新宿14番線、出発進行。発車よろしいです。');
    expect(formatJapaneseRailSpeech('104G了解、出発進行。')).toBe('104ジー、了解、出発進行。');
    expect(formatJapaneseRailSpeech('104G車掌了解')).toBe('104ジー、車掌了解');
  });

  it('overrides only rare station kanji/acronyms with zero internal ASCII spaces and preserves common kanji', () => {
    const preserved = formatJapaneseRailSpeech('御茶ノ水駅・防護無線発報、D-ATC作動、ATS-P確認');
    expect(preserved).toContain('御茶ノ水駅');
    expect(preserved).toContain('防護無線');
    expect(preserved).toContain('デジタルエーティーシー');
    expect(preserved).toContain('エーティーエスピー');
    expect(preserved).not.toMatch(/[\u3040-\u9FFF]\s+[\u3040-\u9FFF]/);

    const rare = formatJapaneseRailSpeech('蛇窪信号場、鶯谷、尾久で折返し');
    expect(rare).toBe('へびくぼ信号場、うぐいすだに、おくで折り返し');
    expect(rare).not.toContain(' ');
  });

  it('strips UI parentheticals, normalizes X〜Y間 ranges, alert brackets, and wind/speed units', () => {
    expect(
      formatJapaneseRailSpeech('1220G、新宿14番線 (山手 内回り)、発車よろしいです。'),
    ).toBe('1220ジー、新宿14番線、発車よろしいです。');

    expect(formatJapaneseRailSpeech('【風速警報】新宿〜中野間で規制速度 25km/h、瞬間風速 21.8m/s')).toBe(
      '風速警報。新宿から中野の間で規制速度25キロ、瞬間風速21.8メートル',
    );
    expect(formatJapaneseRailSpeech('風速 22m/s')).toBe('風速22メートル');
  });

  it('ranks Neural/Google voices above legacy SAPI5 voices and classifies tiers accurately', () => {
    const enVoice: VoiceDescriptor = {
      voiceURI: 'en-1',
      name: 'Google US English Natural',
      lang: 'en-US',
    };
    const haruka: VoiceDescriptor = {
      voiceURI: 'haruka',
      name: 'Microsoft Haruka - Japanese (Japan)',
      lang: 'ja-JP',
      localService: true,
    };
    const googleJa: VoiceDescriptor = {
      voiceURI: 'ja-google',
      name: 'Google 日本語',
      lang: 'ja-JP',
    };
    const naturalJa: VoiceDescriptor = {
      voiceURI: 'ja-natural',
      name: 'Microsoft Nanami Online (Natural) - Japanese (Japan)',
      lang: 'ja-JP',
    };

    expect(scoreJapaneseVoiceQuality(enVoice)).toBe(0);
    expect(scoreJapaneseVoiceQuality(naturalJa)).toBeGreaterThan(scoreJapaneseVoiceQuality(googleJa));
    expect(scoreJapaneseVoiceQuality(googleJa)).toBeGreaterThan(scoreJapaneseVoiceQuality(haruka));
    expect(classifyVoiceQualityTier(naturalJa)).toBe('NEURAL');
    expect(classifyVoiceQualityTier(googleJa)).toBe('HIGH');
    expect(classifyVoiceQualityTier(haruka)).toBe('STANDARD');
  });

  it('enforces strict quality-tier gating in castVoicesByRole', () => {
    // Windows Chrome: Google 日本語 + legacy Haruka/Ichiro -> MUST use Google 日本語 for ALL roles
    const chromeVoices: VoiceDescriptor[] = [
      { voiceURI: 'google-ja', name: 'Google 日本語', lang: 'ja-JP' },
      { voiceURI: 'haruka', name: 'Microsoft Haruka - Japanese (Japan)', lang: 'ja-JP' },
      { voiceURI: 'ichiro', name: 'Microsoft Ichiro - Japanese (Japan)', lang: 'ja-JP' },
    ];
    const chromeCast = castVoicesByRole(chromeVoices);
    expect(Object.values(chromeCast).every((uri) => uri === 'google-ja')).toBe(true);

    // Windows Edge: Nanami + Keita (Natural) + legacy Haruka/Ichiro -> MUST use ONLY Nanami & Keita
    const edgeVoices: VoiceDescriptor[] = [
      { voiceURI: 'nanami', name: 'Microsoft Nanami Online (Natural)', lang: 'ja-JP' },
      { voiceURI: 'keita', name: 'Microsoft Keita Online (Natural)', lang: 'ja-JP' },
      { voiceURI: 'haruka', name: 'Microsoft Haruka - Japanese (Japan)', lang: 'ja-JP' },
      { voiceURI: 'ichiro', name: 'Microsoft Ichiro - Japanese (Japan)', lang: 'ja-JP' },
    ];
    const edgeCast = castVoicesByRole(edgeVoices);
    expect(edgeCast.ATOS).toBe('nanami');
    expect(edgeCast.DISPATCH).toBe('keita');
    expect(Object.values(edgeCast).every((uri) => uri === 'nanami' || uri === 'keita')).toBe(true);

    // Multi-neural voices: casts 4 distinct neural voices across roles
    const multiNeuralVoices: VoiceDescriptor[] = [
      { voiceURI: 'nanami', name: 'Microsoft Nanami Online (Natural)', lang: 'ja-JP' },
      { voiceURI: 'shiori', name: 'Microsoft Shiori Online (Natural)', lang: 'ja-JP' },
      { voiceURI: 'keita', name: 'Microsoft Keita Online (Natural)', lang: 'ja-JP' },
      { voiceURI: 'daichi', name: 'Microsoft Daichi Online (Natural)', lang: 'ja-JP' },
    ];
    const multiCast = castVoicesByRole(multiNeuralVoices);
    expect(multiCast.ATOS).toBe('nanami');
    expect(multiCast.STATION).toBe('shiori');
    expect(multiCast.DISPATCH).toBe('keita');
    expect(multiCast.DRIVER).toBe('daichi');
  });
});

describe('LiteController — Beginner ATC-Style Gameplay Loop', () => {
  it('supports live HYBRID vs FULL_MANUAL control scope switching on Stage 1', () => {
    const stage1 = LITE_STAGES[0];
    const ctrl = new LiteController(stage1, 'HYBRID');
    advanceLiteSim(ctrl, 64);

    const hybridSnap = ctrl.getSnapshot();
    expect(hybridSnap.controlScope).toBe('HYBRID');
    expect(hybridSnap.strips.length).toBeGreaterThan(0);
    expect(hybridSnap.strips.every((s) => stage1.focusLineIds.includes(s.lineId))).toBe(true);

    const assertNoRawPlatformOrJyOvertake = (snap: ReturnType<LiteController['getSnapshot']>) => {
      for (const s of snap.strips) {
        expect(s.assignedPlatformLabel).not.toMatch(/[A-Z]{2}_\d+/);
        for (const a of s.actions) {
          expect(a.label).not.toMatch(/[A-Z]{2}_\d+/);
          if (s.lineId === 'JY') {
            expect(a.kind).not.toBe('YIELD_OVERTAKE');
          }
        }
      }
    };
    assertNoRawPlatformOrJyOvertake(hybridSnap);

    ctrl.setControlScope('FULL_MANUAL');
    const manualSnap = ctrl.getSnapshot();
    expect(manualSnap.controlScope).toBe('FULL_MANUAL');
    expect(manualSnap.strips.length).toBeGreaterThanOrEqual(hybridSnap.strips.length);
    assertNoRawPlatformOrJyOvertake(manualSnap);
  }, 15_000);

  it('executes approach/preclear/depart actions, increments counters, and queues 2-turn call & response', () => {
    const stage1 = LITE_STAGES[0];
    const ctrl = new LiteController(stage1, 'FULL_MANUAL');
    ctrl.drainDialogues(); // clear opening ATOS greeting

    let foundAction = false;
    let sawDepartDialogue = false;
    let sawApproachOrPreclear = false;

    for (let i = 0; i < 45; i += 1) {
      ctrl.tick(0.5);
      const snap = ctrl.getSnapshot();
      for (const strip of snap.strips) {
        const departAction = strip.actions.find((a) => a.kind === 'CLEAR_DEPART');
        if (departAction) {
          const beforeScore = ctrl.getSnapshot().score;
          const beforeDisp = ctrl.getSnapshot().dispatchedCount;
          const res = ctrl.executeAction(departAction);
          if (res.ok) {
            foundAction = true;
            expect(ctrl.getSnapshot().dispatchedCount).toBe(beforeDisp + 1);
            expect(ctrl.getSnapshot().score).toBeGreaterThan(beforeScore);
            const dialogues = ctrl.drainDialogues();
            const twoWay = dialogues.find((d) => d.length >= 2);
            if (twoWay && twoWay[0].speakerRole === 'DISPATCH' && twoWay[1].speakerRole === 'DRIVER') {
              sawDepartDialogue = true;
            }
          }
          continue;
        }
        const earlyAction = strip.actions.find(
          (a) => a.kind === 'CLEAR_APPROACH' || a.kind === 'PRECLEAR_DEPART',
        );
        if (earlyAction) {
          const res = ctrl.executeAction(earlyAction);
          if (res.ok) {
            foundAction = true;
            const dialogues = ctrl.drainDialogues();
            const twoWay = dialogues.find((d) => d.length >= 2);
            if (twoWay && twoWay[0].speakerRole === 'DISPATCH') {
              sawApproachOrPreclear = true;
            }
          }
        }
      }
      if (sawDepartDialogue && sawApproachOrPreclear) break;
    }

    expect(foundAction).toBe(true);
    expect(sawApproachOrPreclear || sawDepartDialogue).toBe(true);
  }, 15_000);

  it('politely blocks CLEAR_DEPART during a safety-locked incident without instant Game Over', () => {
    const stage5 = LITE_STAGES[4]; // TRESPASS with protection radio fires at t=140s
    const ctrl = new LiteController(stage5, 'FULL_MANUAL');
    advanceLiteSim(ctrl, 152, { keepAlive: true });

    const snap = ctrl.getSnapshot();
    expect(snap.status).toBe('RUNNING');
    expect(snap.activeIncidentTitle).not.toBeNull();
    expect(snap.activeIncidentSafetyLocked).toBe(true);

    const lockedStrip = snap.strips.find((s) => s.phase === 'SAFETY_WAIT');
    if (lockedStrip) {
      const waitAction = lockedStrip.actions.find((a) => a.kind === 'WAIT_SAFETY');
      expect(waitAction).toBeDefined();
      const forcedDepart = ctrl.executeAction({
        id: 'force-depart-test',
        kind: 'CLEAR_DEPART',
        trainId: lockedStrip.trainId,
        label: '発車許可',
        tone: 'emerald',
      });
      expect(forcedDepart.ok).toBe(false);
      expect(forcedDepart.message).toContain('発車できません');
      expect(ctrl.getSnapshot().status).toBe('RUNNING');
    } else {
      // Even if no managed train happens to be dwelling at exact tick, confirm non-fatal state
      const anyStrip = snap.strips[0];
      expect(anyStrip).toBeDefined();
      const forcedDepart = ctrl.executeAction({
        id: 'force-depart-test',
        kind: 'CLEAR_DEPART',
        trainId: anyStrip.trainId,
        label: '発車許可',
        tone: 'emerald',
      });
      expect(forcedDepart.ok).toBe(false);
      expect(ctrl.getSnapshot().status).toBe('RUNNING');
    }
  }, 20_000);

  it('loads all 5 LITE_STAGES and buildLiteCustomRandomStage and advances 60 sim seconds with zero NaNs', () => {
    const custom = buildLiteCustomRandomStage({
      stationId: 'ikebukuro',
      period: 'EVENING_RUSH',
      weather: 'RAIN',
      windSpeedMs: 10,
      randomIncidents: {
        frequency: 'HIGH',
        impact: 'MIXED',
        lineScope: 'ALL',
      },
    });
    const allStages = [...LITE_STAGES, custom];
    for (const stage of allStages) {
      const ctrl = new LiteController(stage, 'HYBRID');
      advanceLiteSim(ctrl, 60);
      const snap = ctrl.getSnapshot();
      expect(Number.isFinite(snap.simTimeSec)).toBe(true);
      expect(Number.isFinite(snap.safetyMeter)).toBe(true);
      expect(Number.isFinite(snap.score)).toBe(true);
      expect(Number.isFinite(snap.focusStationCrowdPct)).toBe(true);
      expect(snap.strips.every((s) => Number.isFinite(s.stressPct) && Number.isFinite(s.progressRatio))).toBe(true);
    }
  }, 30_000);

  it('counts PRECLEAR_DEPART trains exactly once when they leave focusStationId', () => {
    const stage1 = LITE_STAGES[0];
    const ctrl = new LiteController(stage1, 'FULL_MANUAL');
    ctrl.setSpeedMultiplier(2);

    let preclearedTrainId: string | null = null;
    let dispAtPreclear = 0;

    // Wait up to 90 sim seconds for a boarding train offering PRECLEAR_DEPART
    for (let i = 0; i < 180; i += 1) {
      ctrl.tick(0.25);
      const snap = ctrl.getSnapshot();
      for (const s of snap.strips) {
        const preclear = s.actions.find((a) => a.kind === 'PRECLEAR_DEPART');
        if (preclear) {
          dispAtPreclear = snap.dispatchedCount;
          const res = ctrl.executeAction(preclear);
          expect(res.ok).toBe(true);
          preclearedTrainId = s.trainId;
          break;
        }
      }
      if (preclearedTrainId) break;
    }

    expect(preclearedTrainId).not.toBeNull();
    // Should not increment immediately upon pre-clearing while still boarding
    expect(ctrl.getSnapshot().dispatchedCount).toBe(dispAtPreclear);

    // Advance up to 120 sim seconds until the pre-cleared train departs focusSt
    // (avoiding clicking CLEAR_DEPART on other trains so we isolate this train's count)
    ctrl.setSpeedMultiplier(4);
    for (let i = 0; i < 120; i += 1) {
      ctrl.tick(0.25);
      if (ctrl.getSnapshot().dispatchedCount >= dispAtPreclear + 1) break;
    }
    expect(ctrl.getSnapshot().dispatchedCount).toBe(dispAtPreclear + 1);

    // Advance further to confirm it is never double-counted
    for (let i = 0; i < 30; i += 1) {
      ctrl.tick(0.25);
    }
    expect(ctrl.getSnapshot().dispatchedCount).toBe(dispAtPreclear + 1);
  }, 20_000);
});
