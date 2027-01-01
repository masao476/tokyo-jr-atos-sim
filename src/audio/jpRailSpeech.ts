/**
 * TOKYO ATOS-23 — Japanese Railway Speech Formatter & Voice Casting
 * (src/audio/jpRailSpeech.ts)
 *
 * Pure TypeScript (zero DOM / React imports):
 * - Preserves normal kanji so Japanese TTS morphological analyzers compute natural pitch accent
 * - Overrides ONLY rare/frequently misread Tokyo station names, canonical okurigana, and acronyms
 * - Formats JR train numbers (104G -> 104ジー) with native numeral accent (never mashed hiragana)
 * - Strips UI-only route parentheticals and stray ASCII spaces that cause choppy pitch resets
 * - Ranks installed voices by naturalness tier (NEURAL / HIGH / STANDARD) and enforces tier gating
 */

import type { SpeechQueueItem } from '../sim/types';

export interface VoiceDescriptor {
  voiceURI: string;
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

export type VoiceQualityTier = 'NEURAL' | 'HIGH' | 'STANDARD';

const LETTER_READING: Record<string, string> = {
  A: 'エー',
  B: 'ビー',
  C: 'シー',
  D: 'ディー',
  E: 'イー',
  F: 'エフ',
  G: 'ジー',
  H: 'エイチ',
  I: 'アイ',
  J: 'ジェー',
  K: 'ケー',
  L: 'エル',
  M: 'エム',
  N: 'エヌ',
  O: 'オー',
  P: 'ピー',
  Q: 'キュー',
  R: 'アール',
  S: 'エス',
  T: 'ティー',
  U: 'ユー',
  V: 'ブイ',
  W: 'ダブリュー',
  X: 'エックス',
  Y: 'ワイ',
  Z: 'ゼット',
};

/**
 * Surgical dictionary ordered longest-first.
 * ONLY includes rare/frequently misread Tokyo JR station names, canonical okurigana,
 * and English railway acronyms — with ZERO ASCII spaces inside Japanese compounds.
 * Normal kanji (出発進行, 番線, 発車, 防護無線, 御茶ノ水, 新宿, 東京, etc.) are intentionally
 * preserved so neural/OS Japanese TTS morphological analyzers predict natural pitch accent.
 */
const RAIL_READING_DICT: ReadonlyArray<readonly [string, string]> = [
  ['蛇窪信号場', 'へびくぼ信号場'],
  ['浮間舟渡', 'うきまふなど'],
  ['上中里', 'かみなかざと'],
  ['馬喰町', 'ばくろちょう'],
  ['越中島', 'えっちゅうじま'],
  ['三河島', 'みかわしま'],
  ['御徒町', 'おかちまち'],
  ['鶯谷', 'うぐいすだに'],
  ['尾久', 'おく'],
  ['折返し', '折り返し'],
  ['D-ATC', 'デジタルエーティーシー'],
  ['ATS-P', 'エーティーエスピー'],
  ['ATOS', 'アトス'],
  ['TSR', '徐行規制'],
];

const CALLSIGN_LETTER_PATTERN =
  '(エー|ビー|シー|ディー|イー|エフ|ジー|エイチ|アイ|ジェー|ケー|エル|エム|エヌ|オー|ピー|キュー|アール|エス|ティー|ユー|ブイ|ダブリュー|エックス|ワイ|ゼット)';
const CALLSIGN_FOLLOW_RE = new RegExp(`(\\d+${CALLSIGN_LETTER_PATTERN})(了解|車掌|運転士)`, 'g');

/**
 * Formats a JR train number using native Arabic digits + phonetic Japanese letter
 * so TTS engines apply natural numeral pitch accent (e.g. 104G -> 104ジー, 1803T -> 1803ティー)
 * without misreading G/T as units ("グラム"/"トン").
 */
export function formatTrainCallsignJa(digits: string, letter: string): string {
  const letterPart = LETTER_READING[letter.toUpperCase()] ?? letter;
  return `${digits}${letterPart}`;
}

/**
 * Formats Japanese railway radio prose for natural intonation while leaving
 * visual subtitles intact in the caller.
 */
export function formatJapaneseRailSpeech(rawText: string): string {
  let text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Remove decorative icons & quotes
  text = text
    .replace(/[🔒⚠⛔✓★☆▶]/g, '')
    .replace(/[「」『』]/g, '');

  // Strip UI-only route/direction parentheticals such as (山手 内回り) / （中央快速 下り）
  text = text.replace(/\s*[（(][^）)]*(?:回り|方面|線[^）)]*)[）)]/g, '');

  // Convert alert header brackets into falling sentence boundaries instead of run-on commas
  text = text.replace(/【([^】]+)】/g, '$1。');

  // Convert station-range expressions naturally before general tilde replacement
  text = text.replace(
    /([一-龥ぁ-んァ-ヶー]+)[〜～]([一-龥ぁ-んァ-ヶー]+)間/g,
    '$1から$2の間',
  );
  text = text.replace(/〜|～/g, 'から');

  // Convert middots to Japanese pause commas
  text = text.replace(/・/g, '、');

  // Replace mid-sentence exclamation marks with periods so Web Speech doesn't glitch pitch
  text = text.replace(/！(?!$)/g, '。');

  // Convert railway units using native Arabic digits (preserving natural TTS numeral accent)
  text = text.replace(/(\d+)\s*km\/h/gi, '$1キロ');
  text = text.replace(
    /(?:(瞬間)?風速\s*)?(\d+(?:\.\d+)?)\s*m\/s/gi,
    (_m, shunkan: string | undefined, num: string) => `${shunkan ?? ''}風速${num}メートル`,
  );

  // Convert JR train numbers (e.g., 104G, 1803T) to natural callsigns
  text = text.replace(/\b(\d{3,4})([A-Z])\b/g, (_m, digits: string, letter: string) =>
    formatTrainCallsignJa(digits, letter),
  );

  // Insert clean breathing comma when callsign runs directly into 了解 / 車掌 / 運転士
  text = text.replace(CALLSIGN_FOLLOW_RE, '$1、$3');

  // Apply surgical reading overrides (rare stations, okurigana, acronyms)
  for (const [src, reading] of RAIL_READING_DICT) {
    if (text.includes(src)) {
      text = text.split(src).join(reading);
    }
  }

  // Collapse stray ASCII spaces between Japanese characters to prevent choppy pitch resets
  text = text.replace(
    /([\u3040-\u30FF\u4E00-\u9FFF\u3001\u3002])\s+([\u3040-\u30FF\u4E00-\u9FFF0-9])/g,
    '$1$2',
  );

  // Collapse repeated punctuation / whitespace
  return text
    .replace(/、{2,}/g, '、')
    .replace(/。{2,}/g, '。')
    .replace(/。、/g, '。')
    .replace(/^\s*[、。]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLang(lang: string): string {
  return (lang || '').toLowerCase().replace(/_/g, '-');
}

function detectVoiceGenderHint(name: string): 'FEMALE' | 'MALE' | 'UNKNOWN' {
  const lower = name.toLowerCase();
  if (/nanami|kyoko|o-ren|ayumi|haruka|mayu|shiori|aoi|sayaka|female|woman/.test(lower)) {
    return 'FEMALE';
  }
  if (/keita|otoya|hattori|ichiro|daichi|naoki|takumi|kenji|male|man/.test(lower)) {
    return 'MALE';
  }
  return 'UNKNOWN';
}

/**
 * Scores a TTS voice for Japanese radio naturalness. Returns 0 for non-Japanese voices.
 * Penalizes legacy robotic Windows SAPI5 voices so Neural/Online/Google/Enhanced voices win.
 */
export function scoreJapaneseVoiceQuality(voice: VoiceDescriptor): number {
  const lang = normalizeLang(voice.lang);
  let score = 0;
  if (lang === 'ja-jp') {
    score = 100;
  } else if (lang.startsWith('ja')) {
    score = 50;
  } else {
    return 0;
  }

  const name = (voice.name || '').toLowerCase();
  const isModernOnline = /online|natural|neural/.test(name);

  if (/natural|neural/.test(name)) score += 70;
  if (/online/.test(name)) score += 50;
  if (/google/.test(name)) score += 45;
  if (/siri/.test(name)) score += 45;
  if (/enhanced|premium/.test(name)) score += 40;
  if (/nanami|keita|shiori|daichi|mayu|naoki|aoi/.test(name)) score += 25;
  if (/kyoko|otoya|o-ren|hattori/.test(name)) score += 15;

  // Penalize legacy robotic Windows SAPI5 Japanese voices unless they are Online/Natural
  if (/ayumi|haruka|ichiro|sayaka/.test(name) && !isModernOnline) {
    score = Math.max(1, score - 20);
  }

  if (voice.default) score += 3;
  if (voice.localService) score += 1;
  return score;
}

/**
 * Classifies a Japanese voice into a human-friendly naturalness tier.
 */
export function classifyVoiceQualityTier(voice: VoiceDescriptor): VoiceQualityTier {
  const score = scoreJapaneseVoiceQuality(voice);
  if (score >= 180) return 'NEURAL';
  if (score >= 135) return 'HIGH';
  return 'STANDARD';
}

const ALL_ROLES: readonly SpeechQueueItem['speakerRole'][] = [
  'DISPATCH',
  'DRIVER',
  'CONDUCTOR',
  'STATION',
  'ATOS',
  'EMERGENCY',
];

/**
 * Assigns distinct installed Japanese voices across railway speaker roles
 * with strict quality-tier gating: never falls back to legacy robotic voices
 * when a Neural/Online/Google/Enhanced voice is available.
 */
export function castVoicesByRole(
  voices: readonly VoiceDescriptor[],
): Record<SpeechQueueItem['speakerRole'], string | null> {
  const jaVoices = voices
    .map((v) => ({
      voice: v,
      score: scoreJapaneseVoiceQuality(v),
      gender: detectVoiceGenderHint(v.name),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const cast: Record<SpeechQueueItem['speakerRole'], string | null> = {
    DISPATCH: null,
    DRIVER: null,
    CONDUCTOR: null,
    STATION: null,
    ATOS: null,
    EMERGENCY: null,
  };

  if (jaVoices.length === 0) return cast;

  const topScore = jaVoices[0].score;
  const pool = jaVoices.filter((v) => v.score >= topScore - 35);
  const fallbackUri = pool[0].voice.voiceURI;

  if (pool.length === 1) {
    for (const r of ALL_ROLES) cast[r] = fallbackUri;
    return cast;
  }

  const females = pool.filter((v) => v.gender === 'FEMALE');
  const males = pool.filter((v) => v.gender === 'MALE');

  const topFemale = females[0]?.voice.voiceURI ?? fallbackUri;
  const secondFemale = females[1]?.voice.voiceURI ?? topFemale;
  const topMale =
    males[0]?.voice.voiceURI ??
    pool.find((v) => v.voice.voiceURI !== topFemale)?.voice.voiceURI ??
    fallbackUri;
  const secondMale =
    males[1]?.voice.voiceURI ??
    pool.find((v) => v.voice.voiceURI !== topMale && v.voice.voiceURI !== topFemale)?.voice.voiceURI ??
    topMale;

  cast.DISPATCH = topMale;
  cast.DRIVER =
    secondMale !== topMale
      ? secondMale
      : (pool.find((v) => v.voice.voiceURI !== topMale)?.voice.voiceURI ?? topMale);
  cast.ATOS = topFemale;
  cast.STATION =
    secondFemale !== topFemale
      ? secondFemale
      : (pool.find((v) => v.voice.voiceURI !== topMale)?.voice.voiceURI ?? topFemale);
  cast.CONDUCTOR = pool[2]?.voice.voiceURI ?? secondFemale;
  cast.EMERGENCY = topFemale;

  return cast;
}
