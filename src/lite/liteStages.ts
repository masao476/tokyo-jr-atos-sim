/**
 * TOKYO ATOS LITE — Beginner ATC-Style Stage Definitions
 * (src/lite/liteStages.ts)
 *
 * Pure TypeScript (zero DOM / React imports):
 * 5 curated 6-8 minute stations/stages inspired by accessible ATC games
 * ("ぼくは航空管制官"), plus a customizable Random Incident challenge builder.
 */

import { STATIONS } from '../sim/data/stations';
import type {
  IncidentType,
  LightingOverride,
  LineId,
  RandomIncidentConfig,
  TimePeriod,
  WeatherCondition,
} from '../sim/types';

export type LiteControlScope = 'HYBRID' | 'FULL_MANUAL';

export interface LiteScriptedEvent {
  triggerOffsetSec: number;
  type: IncidentType;
  lineId: LineId;
  stationId: string;
  toStationId?: string;
  durationSec: number;
  tsrSpeedKmh?: number | null;
  suspendsTrack?: boolean;
  title: string;
  announceText: string;
}

export interface LiteStageDef {
  id: string;
  stageNumber: number;
  code: string;
  title: string;
  subtitle: string;
  description: string;
  starsDifficulty: 1 | 2 | 3 | 4 | 5;
  focusStationId: string;
  focusLineIds: LineId[];
  period: TimePeriod;
  weather: WeatherCondition;
  windSpeedMs: number;
  lightingOverride: LightingOverride;
  durationSec: number;
  targetDispatches: number;
  hasJunctionControl?: boolean;
  recommendedHint: string;
  scriptedEvents: LiteScriptedEvent[];
  randomIncidents?: RandomIncidentConfig;
  isCustomRandom?: boolean;
}

export const LITE_STAGES: readonly LiteStageDef[] = [
  {
    id: 'lite-1-shinjuku-intro',
    stageNumber: 1,
    code: 'ST-01',
    title: '新宿駅・山手線ホーム入門',
    subtitle: '進入許可と発車許可のリズムをつかもう',
    description:
      'まずは明るい昼の新宿駅で、山手線の進入許可と発車許可をワンクリック体験。終盤に軽微な急病人救護が1件だけ発生し、安全確認の待ち方も学べます。',
    starsDifficulty: 1,
    focusStationId: 'shinjuku',
    focusLineIds: ['JY'],
    period: 'DAYTIME',
    weather: 'CLEAR',
    windSpeedMs: 3,
    lightingOverride: 'DAY',
    durationSec: 360,
    targetDispatches: 8,
    recommendedHint: '光っている緑の「発車許可」や青の「進入許可」を押すだけで OK！',
    scriptedEvents: [
      {
        triggerOffsetSec: 150,
        type: 'MEDICAL_EMERGENCY',
        lineId: 'JY',
        stationId: 'shinjuku',
        durationSec: 75,
        tsrSpeedKmh: null,
        suspendsTrack: false,
        title: '新宿駅 山手線ホーム 急病人救護',
        announceText: '新宿駅長より総合指令。山手線ホームで急病人救護を実施しています。確認完了まで発車を待機させてください。',
      },
    ],
  },
  {
    id: 'lite-2-tokyo-rapid',
    stageNumber: 2,
    code: 'ST-02',
    title: '東京駅・中央快速＆京浜東北ラッシュ',
    subtitle: '番線のやりくりと朝のラッシュさばき',
    description:
      '朝の東京駅で中央快速と京浜東北の2路線を同時にさばきます。空いている番線への変更や事前発車予約を活用して、ストレスを溜めずに発車させましょう。',
    starsDifficulty: 2,
    focusStationId: 'tokyo',
    focusLineIds: ['JC', 'JK'],
    period: 'MORNING_RUSH',
    weather: 'CLEAR',
    windSpeedMs: 4,
    lightingOverride: 'DAY',
    durationSec: 420,
    targetDispatches: 10,
    recommendedHint: '乗降中の列車に「先に発車予約」を押しておくとスムーズです。',
    scriptedEvents: [
      {
        triggerOffsetSec: 170,
        type: 'SIGNAL_FAILURE',
        lineId: 'JC',
        stationId: 'tokyo',
        toStationId: 'kanda',
        durationSec: 90,
        tsrSpeedKmh: 45,
        suspendsTrack: false,
        title: '東京〜神田 信号点検（45km/h徐行）',
        announceText: '東京駅信号係より指令。神田方面の信号点検で徐行運転中です。無理のない間隔で発車させてください。',
      },
    ],
  },
  {
    id: 'lite-3-nakano-overtake',
    stageNumber: 3,
    code: 'ST-03',
    title: '中野駅・快速と各駅の追い越し整理',
    subtitle: '待避と先行判断でスピード感あるダイヤへ',
    description:
      '中央快速線と総武各駅停車が並ぶ中野駅。快速が後ろから迫ったら、各駅停車に「待避・先行」を指示して効率よくさばきましょう。臨時出区も体験できます。',
    starsDifficulty: 3,
    focusStationId: 'nakano',
    focusLineIds: ['JC', 'JB'],
    period: 'MORNING_RUSH',
    weather: 'CLOUDY',
    windSpeedMs: 6,
    lightingOverride: 'DAY',
    durationSec: 420,
    targetDispatches: 10,
    recommendedHint: '快速を先に出すか、各駅に「快速を先行」を使うと遅延が減ります。',
    scriptedEvents: [],
  },
  {
    id: 'lite-4-shinagawa-hebikubo',
    stageNumber: 4,
    code: 'ST-04',
    title: '品川・蛇窪 平面交差さばき',
    subtitle: '雨の夕ラッシュに合流優先を切り替えよう',
    description:
      '横須賀線・湘南新宿ライン・東海道線が交わる品川エリア。画面上部のボタンで蛇窪信号場の優先（先着順 / 横須賀優先 / 湘南新宿優先）を切り替えながら指揮します。',
    starsDifficulty: 4,
    focusStationId: 'shinagawa',
    focusLineIds: ['JO', 'JS', 'JT'],
    period: 'EVENING_RUSH',
    weather: 'RAIN',
    windSpeedMs: 9,
    lightingOverride: 'AUTO',
    durationSec: 480,
    targetDispatches: 12,
    hasJunctionControl: true,
    recommendedHint: '混雑や遅れが増えた路線に合わせて、合流優先ボタンを切り替えましょう。',
    scriptedEvents: [
      {
        triggerOffsetSec: 180,
        type: 'HEAVY_RAIN',
        lineId: 'JO',
        stationId: 'shinagawa',
        toStationId: 'nishi-oi',
        durationSec: 110,
        tsrSpeedKmh: 55,
        suspendsTrack: false,
        title: '品川〜西大井 降雨徐行（55km/h）',
        announceText: '気象警報。品川付近で強雨のため横須賀線が速度規制中です。先着・優先切替で滞留を抑えましょう。',
      },
    ],
  },
  {
    id: 'lite-5-shinjuku-finale',
    stageNumber: 5,
    code: 'ST-05',
    title: '新宿夕ラッシュ・総合指令チャレンジ',
    subtitle: '強風＆多路線が集まる総仕上げステージ',
    description:
      '山手・中央快速・総武・埼京・湘南新宿が集結する夕暮れの新宿駅。突発トラブルや混雑上昇に対応しながら、目標発車本数の達成と安全度維持を目指します。',
    starsDifficulty: 5,
    focusStationId: 'shinjuku',
    focusLineIds: ['JY', 'JC', 'JB', 'JA', 'JS'],
    period: 'EVENING_RUSH',
    weather: 'HIGH_WIND',
    windSpeedMs: 18,
    lightingOverride: 'AUTO',
    durationSec: 480,
    targetDispatches: 14,
    recommendedHint: '混雑が70%を超えたら右上の「臨時列車を出区」で乗客をさばきましょう。',
    scriptedEvents: [
      {
        triggerOffsetSec: 140,
        type: 'TRESPASS',
        lineId: 'JC',
        stationId: 'shinjuku',
        toStationId: 'nakano',
        durationSec: 95,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        title: '新宿〜中野 線路内人立ち入り確認',
        announceText: '緊急連絡。新宿から中野の間で人立ち入りの通報。安全確認完了まで中央快速の発車を保留してください。',
      },
    ],
  },
] as const;

export const LITE_RANDOM_STATION_OPTIONS: ReadonlyArray<{
  stationId: string;
  label: string;
  lineIds: LineId[];
}> = [
  { stationId: 'shinjuku', label: '新宿駅（山手・中央・埼京）', lineIds: ['JY', 'JC', 'JB', 'JA', 'JS'] },
  { stationId: 'tokyo', label: '東京駅（山手・京浜・中央・東海道）', lineIds: ['JY', 'JK', 'JC', 'JO', 'JT'] },
  { stationId: 'nakano', label: '中野駅（中央快速・総武各駅）', lineIds: ['JC', 'JB'] },
  { stationId: 'shinagawa', label: '品川駅（横須賀・東海道・京浜）', lineIds: ['JO', 'JT', 'JK', 'JY'] },
  { stationId: 'ikebukuro', label: '池袋駅（山手・埼京・湘南新宿）', lineIds: ['JY', 'JA', 'JS'] },
  { stationId: 'ueno', label: '上野駅（山手・京浜・常磐・宇都宮）', lineIds: ['JY', 'JK', 'JJ', 'JT'] },
];

export function buildLiteCustomRandomStage(opts: {
  stationId: string;
  period: TimePeriod;
  weather: WeatherCondition;
  windSpeedMs: number;
  randomIncidents: RandomIncidentConfig;
}): LiteStageDef {
  const preset =
    LITE_RANDOM_STATION_OPTIONS.find((o) => o.stationId === opts.stationId) ??
    LITE_RANDOM_STATION_OPTIONS[0];
  const stName = STATIONS[preset.stationId]?.nameJa ?? preset.stationId;
  return {
    id: `lite-random-${preset.stationId}`,
    stageNumber: 0,
    code: 'RND',
    title: `${stName}駅 おかわりランダムシフト`,
    subtitle: '発生頻度・影響度合いを自由に選べる練習モード',
    description: `${stName}駅を舞台に、設定した頻度・影響度合いで突発障害が発生します。自分好みの難易度で何度でも挑戦できます。`,
    starsDifficulty:
      opts.randomIncidents.frequency === 'CHAOS' || opts.randomIncidents.impact === 'SEVERE'
        ? 5
        : opts.randomIncidents.frequency === 'HIGH'
          ? 4
          : 3,
    focusStationId: preset.stationId,
    focusLineIds: [...preset.lineIds],
    period: opts.period,
    weather: opts.weather,
    windSpeedMs: opts.windSpeedMs,
    lightingOverride: 'AUTO',
    durationSec: 420,
    targetDispatches: 10,
    hasJunctionControl: preset.stationId === 'shinagawa',
    recommendedHint: '発生頻度や影響度合いに応じて、無理のない安全確認と臨時出区を使い分けましょう。',
    scriptedEvents: [],
    randomIncidents: { ...opts.randomIncidents },
    isCustomRandom: true,
  };
}
