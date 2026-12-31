/**
 * TOKYO ATOS-23 — Career Progression, Ranks & Commendation Medals
 * (src/sim/career.ts)
 *
 * Pure TypeScript (zero DOM / React / window imports):
 * - 6-tier JR East inspired dispatch career rank ladder
 * - 10 commendation medals
 * - Transparent XP calculation & fatal violation safety enforcement
 * - Safe JSON parse/serialize with legacy bestRecords migration
 */

import type {
  CareerHistoryEntry,
  CareerMedalDef,
  CareerProfile,
  CareerRankDef,
  CareerRankId,
  CareerShiftOutcome,
  RandomIncidentFrequency,
  ScenarioBestRecord,
  ScenarioGrade,
  ScenarioResult,
  ShiftKind,
} from './types';

export const CAREER_STORAGE_KEY = 'tokyo-atos-23-career-v1';

const MAX_HISTORY_ENTRIES = 15;

const CORE_SCENARIO_IDS = [
  'sc-1-yamanote-medical',
  'sc-2-shinagawa-hebikubo',
  'sc-3-arakawa-storm',
  'sc-4-ueno-signal-fault',
  'sc-5-tokyo-multi-crisis',
] as const;

const GRADE_RANK: Record<ScenarioGrade, number> = {
  'S+': 6,
  S: 5,
  A: 4,
  B: 3,
  C: 2,
  D: 1,
};

const GRADE_XP_BONUS: Record<ScenarioGrade, number> = {
  'S+': 260,
  S: 180,
  A: 110,
  B: 60,
  C: 25,
  D: 0,
};

const RANDOM_FREQ_XP_BONUS: Record<RandomIncidentFrequency, number> = {
  OFF: 0,
  LOW: 20,
  MEDIUM: 40,
  HIGH: 70,
  CHAOS: 110,
};

export const CAREER_RANKS: readonly CareerRankDef[] = [
  {
    id: 'TRAINEE',
    titleJa: '見習い指令員',
    shortLabel: '見習い',
    minXp: 0,
    description: 'まずは基本操作と安全確認手順を習得します。',
    badgeColor: '#64748B',
  },
  {
    id: 'ASSISTANT',
    titleJa: '輸送指令補',
    shortLabel: '指令補',
    minXp: 500,
    description: '単一路線の抑止・折返し・臨時増発を適切に調整できます。',
    badgeColor: '#0EA5E9',
  },
  {
    id: 'DISPATCHER',
    titleJa: '輸送指令員',
    shortLabel: '指令員',
    minXp: 1400,
    description: '天候規制や複数系統の遅延波及を安定して統制できます。',
    badgeColor: '#10B981',
  },
  {
    id: 'SENIOR',
    titleJa: '主任輸送指令',
    shortLabel: '主任',
    minXp: 2800,
    description: '高負荷時の連動盤操作と2段階決着を的確にこなします。',
    badgeColor: '#F59E0B',
  },
  {
    id: 'CHIEF',
    titleJa: '総括輸送指令',
    shortLabel: '総括',
    minXp: 4800,
    description: '首都圏複合障害の同時指揮を任せられる中核指令長。',
    badgeColor: '#F97316',
  },
  {
    id: 'DIRECTOR',
    titleJa: '東京圏指令長',
    shortLabel: '指令長',
    minXp: 7500,
    description: '全11路線を統括する最高位の運行管理責任者。',
    badgeColor: '#FACC15',
  },
] as const;

export const SCENARIO_RECOMMENDED_RANKS: Record<string, CareerRankId> = {
  'sc-1-yamanote-medical': 'TRAINEE',
  'sc-2-shinagawa-hebikubo': 'ASSISTANT',
  'sc-3-arakawa-storm': 'DISPATCHER',
  'sc-4-ueno-signal-fault': 'SENIOR',
  'sc-5-tokyo-multi-crisis': 'CHIEF',
};

export const CAREER_MEDALS: readonly CareerMedalDef[] = [
  {
    id: 'FIRST_SHIFT',
    titleJa: '初勤務完遂',
    shortLabel: '初完遂',
    description: 'いずれかのシフトを最後まで完走する',
    tone: 'sky',
  },
  {
    id: 'ZERO_VIOLATION',
    titleJa: '無事故・無違反',
    shortLabel: '無違反',
    description: '保安違反ゼロでシフトを完走する',
    tone: 'emerald',
  },
  {
    id: 'GRADE_S',
    titleJa: '模範指令 (S評価)',
    shortLabel: 'S評価',
    description: 'いずれかのシフトで S 評価以上を獲得する',
    tone: 'amber',
  },
  {
    id: 'GRADE_S_PLUS',
    titleJa: '伝説の指令長 (S+)',
    shortLabel: 'S+評価',
    description: 'いずれかのシフトで S+ 評価を獲得する',
    tone: 'amber',
  },
  {
    id: 'SETTLEMENT_MASTER',
    titleJa: '現場検証マスター',
    shortLabel: '検証5回',
    description: '2段階決着の現場効果検証を累計5回達成する',
    tone: 'emerald',
  },
  {
    id: 'ALL_SCENARIOS',
    titleJa: '全5業務制覇',
    shortLabel: '全制覇',
    description: 'SC-01〜SC-05 の全シナリオを完走する',
    tone: 'amber',
  },
  {
    id: 'DAILY_CLEAR',
    titleJa: '日替わり業務完遂',
    shortLabel: 'デイリー',
    description: 'デイリーシフトを完走する',
    tone: 'sky',
  },
  {
    id: 'ENDLESS_15M',
    titleJa: '耐久15分維持',
    shortLabel: '耐久15分',
    description: 'エンドレスシフトで15分以上勤務を継続する',
    tone: 'sky',
  },
  {
    id: 'ENDLESS_30M',
    titleJa: '耐久30分維持',
    shortLabel: '耐久30分',
    description: 'エンドレスシフトで30分以上勤務を継続する',
    tone: 'amber',
  },
  {
    id: 'RANDOM_SURVIVOR',
    titleJa: '突発障害対応達人',
    shortLabel: '突発対応',
    description: 'ランダム障害ONで3件以上の障害を解消して終了する',
    tone: 'emerald',
  },
] as const;

export function getRankById(rankId: CareerRankId): CareerRankDef {
  return CAREER_RANKS.find((r) => r.id === rankId) ?? CAREER_RANKS[0];
}

export function getRankForXp(xp: number): CareerRankDef {
  const safeXp = Math.max(0, Math.floor(Number.isFinite(xp) ? xp : 0));
  let matched = CAREER_RANKS[0];
  for (const r of CAREER_RANKS) {
    if (safeXp >= r.minXp) matched = r;
  }
  return matched;
}

export function getCareerRankProgress(xp: number): {
  currentRank: CareerRankDef;
  nextRank: CareerRankDef | null;
  progressPct: number;
  xpToNext: number;
} {
  const safeXp = Math.max(0, Math.floor(Number.isFinite(xp) ? xp : 0));
  const currentRank = getRankForXp(safeXp);
  const idx = CAREER_RANKS.findIndex((r) => r.id === currentRank.id);
  const nextRank = idx >= 0 && idx < CAREER_RANKS.length - 1 ? CAREER_RANKS[idx + 1] : null;
  if (!nextRank) {
    return {
      currentRank,
      nextRank: null,
      progressPct: 100,
      xpToNext: 0,
    };
  }
  const span = Math.max(1, nextRank.minXp - currentRank.minXp);
  const done = Math.max(0, safeXp - currentRank.minXp);
  return {
    currentRank,
    nextRank,
    progressPct: Math.min(100, Math.round((done / span) * 100)),
    xpToNext: Math.max(0, nextRank.minXp - safeXp),
  };
}

export function createDefaultCareerProfile(): CareerProfile {
  return {
    version: 1,
    xp: 0,
    totalShifts: 0,
    totalCompleted: 0,
    totalScorePoints: 0,
    totalIncidentsResolved: 0,
    totalSettlementsAchieved: 0,
    scenarioBests: {},
    dailyBests: {},
    endlessBestSec: 0,
    endlessBestScore: 0,
    endlessBestThreatLevel: 0,
    unlockedMedalIds: [],
    recentHistory: [],
  };
}

function isBetterBestRecord(
  candidate: ScenarioBestRecord,
  existing: ScenarioBestRecord | undefined,
): boolean {
  if (!existing) return true;
  if (GRADE_RANK[candidate.bestGrade] !== GRADE_RANK[existing.bestGrade]) {
    return GRADE_RANK[candidate.bestGrade] > GRADE_RANK[existing.bestGrade];
  }
  if (candidate.bestScorePoints !== existing.bestScorePoints) {
    return candidate.bestScorePoints > existing.bestScorePoints;
  }
  return candidate.bestReliability > existing.bestReliability;
}

function sanitizeBestMap(raw: unknown): Record<string, ScenarioBestRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ScenarioBestRecord> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const rec = val as Partial<ScenarioBestRecord>;
    if (
      typeof rec.scenarioId === 'string' &&
      typeof rec.bestGrade === 'string' &&
      rec.bestGrade in GRADE_RANK &&
      typeof rec.bestScorePoints === 'number' &&
      typeof rec.bestReliability === 'number'
    ) {
      out[key] = {
        scenarioId: rec.scenarioId,
        bestGrade: rec.bestGrade as ScenarioGrade,
        bestScorePoints: rec.bestScorePoints,
        bestReliability: rec.bestReliability,
        updatedAtIso: typeof rec.updatedAtIso === 'string' ? rec.updatedAtIso : '',
      };
    }
  }
  return out;
}

export function parseCareerProfile(
  raw: string | null | undefined,
  legacyBestRecords?: Record<string, ScenarioBestRecord>,
): CareerProfile {
  const base = createDefaultCareerProfile();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<CareerProfile>;
      if (parsed && typeof parsed === 'object') {
        base.xp = Math.max(0, Math.floor(Number(parsed.xp) || 0));
        base.totalShifts = Math.max(0, Math.floor(Number(parsed.totalShifts) || 0));
        base.totalCompleted = Math.max(0, Math.floor(Number(parsed.totalCompleted) || 0));
        base.totalScorePoints = Math.max(0, Math.floor(Number(parsed.totalScorePoints) || 0));
        base.totalIncidentsResolved = Math.max(0, Math.floor(Number(parsed.totalIncidentsResolved) || 0));
        base.totalSettlementsAchieved = Math.max(0, Math.floor(Number(parsed.totalSettlementsAchieved) || 0));
        base.scenarioBests = sanitizeBestMap(parsed.scenarioBests);
        base.dailyBests = sanitizeBestMap(parsed.dailyBests);
        base.endlessBestSec = Math.max(0, Math.floor(Number(parsed.endlessBestSec) || 0));
        base.endlessBestScore = Math.max(0, Math.floor(Number(parsed.endlessBestScore) || 0));
        base.endlessBestThreatLevel = Math.max(0, Math.floor(Number(parsed.endlessBestThreatLevel) || 0));
        if (Array.isArray(parsed.unlockedMedalIds)) {
          const validIds = new Set(CAREER_MEDALS.map((m) => m.id));
          base.unlockedMedalIds = parsed.unlockedMedalIds.filter(
            (id): id is string => typeof id === 'string' && validIds.has(id),
          );
        }
        if (Array.isArray(parsed.recentHistory)) {
          base.recentHistory = parsed.recentHistory
            .filter((h): h is CareerHistoryEntry => Boolean(h && typeof h === 'object' && typeof h.id === 'string'))
            .slice(0, MAX_HISTORY_ENTRIES);
        }
      }
    } catch {
      // Fall back to default profile
    }
  }

  // Merge legacy scenario best records if present
  if (legacyBestRecords) {
    for (const [id, rec] of Object.entries(legacyBestRecords)) {
      if (isBetterBestRecord(rec, base.scenarioBests[id])) {
        base.scenarioBests[id] = { ...rec };
      }
    }
  }
  return base;
}

export function serializeCareerProfile(profile: CareerProfile): string {
  return JSON.stringify(profile);
}

export function applyShiftResultToCareer(
  profile: CareerProfile,
  result: ScenarioResult,
  title: string,
  nowIso: string = new Date().toISOString(),
): { profile: CareerProfile; outcome: CareerShiftOutcome } {
  const shiftKind: ShiftKind = result.shiftKind ?? 'SCENARIO';
  const elapsedSec = Math.max(0, Math.round(result.elapsedSec ?? 0));
  const settlementsAchieved = result.causalReport?.settlementsAchieved ?? 0;
  const previousXp = profile.xp;
  const previousRank = getRankForXp(previousXp);

  const xpBreakdown: Array<{ label: string; xp: number }> = [];
  let xpEarned = 0;
  const addXp = (label: string, amount: number) => {
    if (amount <= 0 && xpBreakdown.length > 0) return;
    xpBreakdown.push({ label, xp: amount });
    xpEarned += amount;
  };

  if (result.fatalViolation) {
    xpBreakdown.push({ label: '重大保安事故（XP対象外）', xp: 0 });
  } else if (result.failed) {
    addXp('業務参加XP', 40);
  } else {
    addXp('完走基本XP', 140);
    const gradeBonus = GRADE_XP_BONUS[result.grade] ?? 0;
    if (gradeBonus > 0) {
      addXp(`評価ボーナス (${result.grade})`, gradeBonus);
    }
    const scoreBonus = Math.min(250, Math.floor(Math.max(0, result.scorePoints) / 20));
    if (scoreBonus > 0) {
      addXp('スコア換算', scoreBonus);
    }
    if (settlementsAchieved > 0) {
      addXp(`現場効果検証 (${settlementsAchieved}件)`, settlementsAchieved * 35);
    }
    if (result.safetyViolations === 0 && result.entryRestrictionCount === 0) {
      addXp('無違反・無規制ボーナス', 80);
    }
    if (shiftKind === 'DAILY' && result.dailyDateKey) {
      const alreadyCleared = Boolean(profile.dailyBests[result.dailyDateKey]);
      if (!alreadyCleared) {
        addXp('デイリー初回クリア', 150);
      }
    }
    if (shiftKind === 'ENDLESS') {
      const survivalBonus = Math.floor(elapsedSec / 60) * 18 + result.incidentsResolved * 25;
      if (survivalBonus > 0) {
        addXp('エンドレス耐久・復旧', survivalBonus);
      }
    }
    if (
      result.randomFrequencyUsed &&
      result.randomFrequencyUsed !== 'OFF' &&
      (result.randomIncidentsTriggered ?? 0) >= 1
    ) {
      addXp(
        `ランダム障害負荷 (${result.randomFrequencyUsed})`,
        RANDOM_FREQ_XP_BONUS[result.randomFrequencyUsed] ?? 0,
      );
    }
  }

  const next: CareerProfile = {
    ...profile,
    xp: previousXp + xpEarned,
    totalShifts: profile.totalShifts + 1,
    totalCompleted: profile.totalCompleted + (result.failed ? 0 : 1),
    totalScorePoints: profile.totalScorePoints + Math.max(0, result.scorePoints),
    totalIncidentsResolved: profile.totalIncidentsResolved + Math.max(0, result.incidentsResolved),
    totalSettlementsAchieved: profile.totalSettlementsAchieved + Math.max(0, settlementsAchieved),
    scenarioBests: { ...profile.scenarioBests },
    dailyBests: { ...profile.dailyBests },
    unlockedMedalIds: [...profile.unlockedMedalIds],
    recentHistory: [...profile.recentHistory],
  };

  let isNewBest = false;
  const record: ScenarioBestRecord = {
    scenarioId: result.scenarioId,
    bestGrade: result.grade,
    bestScorePoints: result.scorePoints,
    bestReliability: result.score,
    updatedAtIso: nowIso,
  };

  if (
    !result.failed &&
    shiftKind === 'SCENARIO' &&
    CORE_SCENARIO_IDS.includes(result.scenarioId as (typeof CORE_SCENARIO_IDS)[number])
  ) {
    if (isBetterBestRecord(record, next.scenarioBests[result.scenarioId])) {
      next.scenarioBests[result.scenarioId] = record;
      isNewBest = true;
    }
  } else if (!result.failed && shiftKind === 'DAILY' && result.dailyDateKey) {
    if (isBetterBestRecord(record, next.dailyBests[result.dailyDateKey])) {
      next.dailyBests[result.dailyDateKey] = record;
      isNewBest = true;
    }
  } else if (shiftKind === 'ENDLESS') {
    if (elapsedSec > next.endlessBestSec) {
      next.endlessBestSec = elapsedSec;
      isNewBest = true;
    }
    if (result.scorePoints > next.endlessBestScore) {
      next.endlessBestScore = result.scorePoints;
      isNewBest = true;
    }
    if ((result.endlessThreatLevel ?? 1) > next.endlessBestThreatLevel) {
      next.endlessBestThreatLevel = result.endlessThreatLevel ?? 1;
    }
  }

  // Evaluate Commendation Medals
  const unlockedSet = new Set(next.unlockedMedalIds);
  const newlyUnlockedMedals: CareerMedalDef[] = [];
  const tryUnlock = (id: string) => {
    if (unlockedSet.has(id)) return;
    const def = CAREER_MEDALS.find((m) => m.id === id);
    if (!def) return;
    unlockedSet.add(id);
    next.unlockedMedalIds.push(id);
    newlyUnlockedMedals.push(def);
  };

  if (!result.failed) {
    tryUnlock('FIRST_SHIFT');
    if (result.safetyViolations === 0) tryUnlock('ZERO_VIOLATION');
    if (result.grade === 'S' || result.grade === 'S+') tryUnlock('GRADE_S');
    if (result.grade === 'S+') tryUnlock('GRADE_S_PLUS');
    if (shiftKind === 'DAILY') tryUnlock('DAILY_CLEAR');
  }
  if (next.totalSettlementsAchieved >= 5) {
    tryUnlock('SETTLEMENT_MASTER');
  }
  if (CORE_SCENARIO_IDS.every((id) => Boolean(next.scenarioBests[id]))) {
    tryUnlock('ALL_SCENARIOS');
  }
  if (shiftKind === 'ENDLESS' && elapsedSec >= 900) {
    tryUnlock('ENDLESS_15M');
  }
  if (shiftKind === 'ENDLESS' && elapsedSec >= 1800) {
    tryUnlock('ENDLESS_30M');
  }
  if (
    result.randomFrequencyUsed &&
    result.randomFrequencyUsed !== 'OFF' &&
    result.incidentsResolved >= 3
  ) {
    tryUnlock('RANDOM_SURVIVOR');
  }

  const historyEntry: CareerHistoryEntry = {
    id: `hist-${Date.now()}-${next.totalShifts}`,
    playedAtIso: nowIso,
    shiftKind,
    scenarioId: result.scenarioId,
    title,
    grade: result.grade,
    scorePoints: result.scorePoints,
    xpEarned,
    failed: result.failed,
    elapsedSec,
    ...(shiftKind === 'ENDLESS' ? { threatLevel: result.endlessThreatLevel ?? 1 } : {}),
    ...(result.randomFrequencyUsed && result.randomFrequencyUsed !== 'OFF'
      ? { randomFrequency: result.randomFrequencyUsed }
      : {}),
  };
  next.recentHistory = [historyEntry, ...next.recentHistory].slice(0, MAX_HISTORY_ENTRIES);

  const newRank = getRankForXp(next.xp);
  return {
    profile: next,
    outcome: {
      xpEarned,
      xpBreakdown,
      previousXp,
      newXp: next.xp,
      previousRank,
      newRank,
      promoted: newRank.minXp > previousRank.minXp,
      newlyUnlockedMedals,
      isNewBest,
    },
  };
}
