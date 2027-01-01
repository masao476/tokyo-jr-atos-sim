/**
 * TOKYO ATOS-23 — Japanese Railway Speech Formatter & Voice Casting
 * (src/audio/jpRailSpeech.ts)
 *
 * Pure TypeScript (zero DOM / React imports):
 * - Converts JR train numbers (104G, 1803T, etc.) into phonetic callsigns
 * - Normalizes railway units (km/h, m/s) and tricky Tokyo station kanji
 * - Scores installed TTS voices by naturalness/neural quality
 * - Casts distinct voices across DISPATCH / DRIVER / CONDUCTOR / STATION / ATOS / EMERGENCY
 */

import type { SpeechQueueItem } from '../sim/types';

export interface VoiceDescriptor {
  voiceURI: string;
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

const DIGIT_READING: Record<string, string> = {
  '0': 'まる',
  '1': 'ひと',
  '2': 'ふた',
  '3': 'さん',
  '4': 'よん',
  '5': 'ご',
  '6': 'ろく',
  '7': 'なな',
  '8': 'はち',
  '9': 'きゅう',
};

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

/** Ordered longest-first so compound station names match before shorter substrings */
const RAIL_READING_DICT: ReadonlyArray<readonly [string, string]> = [
  ['蛇窪信号場', 'へびくぼ しんごうじょう'],
  ['高輪ゲートウェイ', 'たかなわ ゲートウェイ'],
  ['葛西臨海公園', 'かさいりんかいこうえん'],
  ['西日暮里', 'にしにっぽり'],
  ['東十条', 'ひがしじゅうじょう'],
  ['浮間舟渡', 'うきまふなど'],
  ['上中里', 'かみなかざと'],
  ['浅草橋', 'あさくさばし'],
  ['馬喰町', 'ばくろちょう'],
  ['越中島', 'えっちゅうじま'],
  ['八丁堀', 'はっちょうぼり'],
  ['北千住', 'きたせんじゅ'],
  ['南千住', 'みなみせんじゅ'],
  ['三河島', 'みかわしま'],
  ['西荻窪', 'にしおぎくぼ'],
  ['御茶ノ水', 'おちゃのみず'],
  ['御徒町', 'おかちまち'],
  ['新小岩', 'しんこいわ'],
  ['錦糸町', 'きんしちょう'],
  ['飯田橋', 'いいだばし'],
  ['水道橋', 'すいどうばし'],
  ['信濃町', 'しなのまち'],
  ['千駄ケ谷', 'せんだがや'],
  ['千駄ヶ谷', 'せんだがや'],
  ['阿佐ケ谷', 'あさがや'],
  ['阿佐ヶ谷', 'あさがや'],
  ['高円寺', 'こうえんじ'],
  ['四ツ谷', 'よつや'],
  ['市ケ谷', 'いちがや'],
  ['市ヶ谷', 'いちがや'],
  ['大井町', 'おおいまち'],
  ['五反田', 'ごたんだ'],
  ['日暮里', 'にっぽり'],
  ['鶯谷', 'うぐいすだに'],
  ['荻窪', 'おぎくぼ'],
  ['大崎', 'おおさき'],
  ['神田', 'かんだ'],
  ['田端', 'たばた'],
  ['駒込', 'こまごめ'],
  ['巣鴨', 'すがも'],
  ['大森', 'おおもり'],
  ['蒲田', 'かまた'],
  ['平井', 'ひらい'],
  ['亀戸', 'かめいど'],
  ['両国', 'りょうごく'],
  ['潮見', 'しおみ'],
  ['金町', 'かなまち'],
  ['尾久', 'おく'],
  ['出発進行', 'しゅっぱつ しんこう'],
  ['場内進行', 'じょうない しんこう'],
  ['場内注意', 'じょうない ちゅうい'],
  ['防護無線', 'ぼうごむせん'],
  ['臨時特発', 'りんじ とくはつ'],
  ['折り返し', 'おりかえし'],
  ['折返し', 'おりかえし'],
  ['D-ATC', 'デジタル エーティーシー'],
  ['ATS-P', 'エーティーエス ピー'],
  ['ATOS', 'アトス'],
  ['TSR', '徐行規制'],
  ['待避', 'たいひ'],
  ['転線', 'てんせん'],
  ['抑止', 'よくし'],
  ['番線', 'ばんせん'],
  ['発車', 'はっしゃ'],
];

const NUMBER_SMALL: Record<number, string> = {
  0: 'れい',
  1: 'いち',
  2: 'に',
  3: 'さん',
  4: 'よん',
  5: 'ご',
  6: 'ろく',
  7: 'なな',
  8: 'はち',
  9: 'きゅう',
};

function readSmallIntJa(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n >= 100 || !Number.isInteger(n)) {
    return String(n);
  }
  if (n < 10) return NUMBER_SMALL[n];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  const tensStr = tens === 1 ? 'じゅう' : `${NUMBER_SMALL[tens]}じゅう`;
  return ones === 0 ? tensStr : `${tensStr}${NUMBER_SMALL[ones]}`;
}

export function formatTrainCallsignJa(digits: string, letter: string): string {
  const digitPart = digits
    .split('')
    .map((d) => DIGIT_READING[d] ?? d)
    .join('');
  const letterPart = LETTER_READING[letter.toUpperCase()] ?? letter;
  return `${digitPart}、${letterPart}`;
}

/**
 * Formats Japanese railway radio prose for natural, authentic Web Speech TTS
 * while leaving visual subtitles intact in the caller.
 */
export function formatJapaneseRailSpeech(rawText: string): string {
  let text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Clean decorative brackets / symbols
  text = text
    .replace(/【([^】]+)】/g, '$1、')
    .replace(/[「」『』]/g, '')
    .replace(/〜|～/g, 'から')
    .replace(/・/g, '、')
    .replace(/[🔒⚠⛔✓★☆▶]/g, '');

  // Convert JR speed & wind units before train-number regex
  text = text.replace(/(\d+)\s*km\/h/gi, (_m, num: string) => {
    const val = Number(num);
    return `${readSmallIntJa(val)}キロ`;
  });
  text = text.replace(/(?:風速\s*)?(\d+(?:\.\d+)?)\s*m\/s/gi, (_m, num: string) => {
    return `風速${num}メートル`;
  });

  // Convert JR train numbers (e.g., 104G, 1803T, 9001G) to phonetic digits + letter
  text = text.replace(/\b(\d{3,4})([A-Z])\b/g, (_m, digits: string, letter: string) =>
    formatTrainCallsignJa(digits, letter),
  );

  // Replace hard railway kanji / acronyms (longest entries first)
  for (const [src, reading] of RAIL_READING_DICT) {
    if (text.includes(src)) {
      text = text.split(src).join(reading);
    }
  }

  // Collapse repeated punctuation / whitespace
  return text
    .replace(/、{2,}/g, '、')
    .replace(/^\s*、+/, '')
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
 * Scores a TTS voice for Japanese radio realism. Returns 0 for non-Japanese voices.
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
  if (/natural|neural/.test(name)) score += 60;
  if (/online/.test(name)) score += 45;
  if (/google/.test(name)) score += 40;
  if (/enhanced|premium/.test(name)) score += 35;
  if (/nanami|keita|kyoko|otoya|o-ren|hattori/.test(name)) score += 25;
  if (voice.default) score += 5;
  if (voice.localService) score += 2;
  return score;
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
 * (preferring female voices for ATOS/STATION/CONDUCTOR and male voices for
 * DISPATCH/DRIVER when multiple voices are available).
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
  const fallbackUri = jaVoices[0].voice.voiceURI;
  if (jaVoices.length === 1) {
    for (const r of ALL_ROLES) cast[r] = fallbackUri;
    return cast;
  }

  const females = jaVoices.filter((v) => v.gender === 'FEMALE');
  const males = jaVoices.filter((v) => v.gender === 'MALE');

  const topFemale = females[0]?.voice.voiceURI ?? fallbackUri;
  const secondFemale = females[1]?.voice.voiceURI ?? topFemale;
  const topMale = males[0]?.voice.voiceURI ?? jaVoices[1]?.voice.voiceURI ?? fallbackUri;
  const secondMale = males[1]?.voice.voiceURI ?? topMale;

  cast.DISPATCH = topMale;
  cast.DRIVER = secondMale !== topMale ? secondMale : (jaVoices.find((v) => v.voice.voiceURI !== topMale)?.voice.voiceURI ?? topMale);
  cast.ATOS = topFemale;
  cast.STATION = secondFemale !== topFemale ? secondFemale : (jaVoices.find((v) => v.voice.voiceURI !== topMale)?.voice.voiceURI ?? topFemale);
  cast.CONDUCTOR = jaVoices[2]?.voice.voiceURI ?? secondFemale;
  cast.EMERGENCY = topFemale;

  return cast;
}
