/**
 * TOKYO ATOS-23 — Disruption Scenarios & Free Mode Presets (src/sim/data/scenarios.ts)
 *
 * 承認済み5シナリオ（初級〜特級）、フリーモード4プリセット、手動障害8種テンプレートを定義する。
 * 駅ID・信号場ID・路線IDはすべて src/sim/types.ts の Canonical ID に完全準拠。
 */

import type { FreeModeConfig, IncidentType, ScenarioDef } from '../types';

// ============================================================================
// Approved Scenarios (5)
// ============================================================================

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'sc-1-yamanote-medical',
    code: 'SC-01',
    difficulty: '初級',
    title: '【初級】朝ラッシュ・山手線 新宿駅急病人救護',
    subtitle: '08:00〜09:00 / 新宿駅中心・回復運転の基本操作',
    description:
      '朝ラッシュ最盛期の山手線新宿駅ホームにて急病人救護が発生します。続行列車をダンゴ運転させないよう抑止・間隔調整を行い、さらに新大久保付近の非常停止ボタン取扱いを乗り切って定時率回復を目指してください。',
    period: 'MORNING_RUSH',
    startTimeSec: 28800, // 08:00
    durationSec: 3600, // 60 min
    initialWeather: 'CLEAR',
    initialWindMs: 3,
    initialPrecipitationMmH: 0,
    focusLineIds: ['JY'],
    focusStationId: 'shinjuku',
    objectives: [
      '新宿駅での急病人救護中、山手線後続列車の詰まりと抑止解除タイミングを適切に管理する',
      '新大久保〜高田馬場間の徐行解除後、速やかに標準運転へ復帰させ間隔均等化を図る',
      '全線平均遅延を 4.0 分以内、定時率 78% 以上、保安違反 0 件で完走する',
    ],
    gradeThresholds: {
      S: { minScore: 90, minOnTimePct: 88, maxAvgDelayMin: 2.5 },
      A: { minScore: 78, minOnTimePct: 78, maxAvgDelayMin: 4.0 },
      B: { minScore: 64, minOnTimePct: 65, maxAvgDelayMin: 6.5 },
      C: { minScore: 50, minOnTimePct: 50, maxAvgDelayMin: 9.5 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    scriptedIncidents: [
      {
        triggerOffsetSec: 90,
        type: 'MEDICAL_EMERGENCY',
        severity: 'MEDIUM',
        title: '新宿駅 山手線ホーム急病人救護',
        description:
          '新宿駅山手線外回りホームにて急病人が発生。駅係員・救急隊対応のため一時的に停車時間延長および抑止調整を実施。',
        lineId: 'JY',
        stationId: 'shinjuku',
        durationSec: 360,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'STATION',
            text: '新宿駅長より総合指令、山手線外回り15番線ホームで急病人発生。現在、駅係員が車外へ救護中です。発車合図を保留します。',
          },
          {
            delayOffsetSec: 25,
            category: 'DRIVER',
            text: '801G運転士了解、新宿駅停止位置で待機します。後続列車は代々木・原宿付近で団子にならないよう抑止手配をお願いします。',
          },
          {
            delayOffsetSec: 180,
            category: 'STATION',
            text: '新宿駅長、救急隊が到着し救護を引き継ぎました。まもなくホーム上の安全確認が完了する見込みです。',
          },
          {
            delayOffsetSec: 350,
            category: 'STATION',
            text: '新宿駅長より指令、急病人救護完了。ホーム安全よし、ドア閉め・発車準備よしです。',
          },
          {
            delayOffsetSec: 365,
            category: 'ATOS',
            text: '山手線は新宿駅急病人救護の影響により一部列車に遅れが発生しています。間隔調整を実施してください。',
          },
        ],
      },
      {
        triggerOffsetSec: 1320,
        type: 'TRESPASS',
        severity: 'LOW',
        title: '新大久保駅 非常停止ボタン取扱い',
        description:
          '新大久保駅付近でホーム転落検知（非常停止ボタン動作）が発生。安全確認のため25km/h注意運転で区間を通過する。',
        lineId: 'JY',
        stationId: 'shin-okubo',
        toStationId: 'takadanobaba',
        durationSec: 240,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【特殊信号発光機】新大久保駅外回りホームで非常停止ボタン動作！付近列車は直ちに防護確認のうえ停止してください。',
          },
          {
            delayOffsetSec: 40,
            category: 'STATION',
            text: '新大久保駅より指令、お客様が線路側へ物を落とされたためのボタン扱いでした。現在、駅員が安全確認を実施中。',
          },
          {
            delayOffsetSec: 230,
            category: 'STATION',
            text: '新大久保駅、線路内支障物なし確認完了。25km/h注意解除後、通常運転へ戻れます。',
          },
        ],
      },
    ],
  },
  {
    id: 'sc-2-shinagawa-hebikubo',
    code: 'SC-02',
    difficulty: '中級',
    title: '【中級】品川車両故障と蛇窪信号場ボトルネック',
    subtitle: '08:15〜09:30 / JO・JS平面交差の優先制御と品川折り返し',
    description:
      '朝ラッシュ後半、品川駅構内で上野東京ライン車両故障が発生し南側ターミナルが圧迫されます。さらに横須賀線と湘南新宿ラインが交差する蛇窪信号場で信号故障が連鎖発生。優先制御モード（JO_PRIORITY / JS_PRIORITY）と折り返し指令で波及を食い止めてください。',
    period: 'MORNING_RUSH',
    startTimeSec: 29700, // 08:15
    durationSec: 4500, // 75 min
    initialWeather: 'CLOUDY',
    initialWindMs: 5,
    initialPrecipitationMmH: 0,
    focusLineIds: ['JO', 'JS', 'JT'],
    focusStationId: 'hebikubo-jn',
    objectives: [
      '品川駅車両故障中、上野東京ライン（JT）の直通解除・折り返し運用で東京方面への波及を抑える',
      '蛇窪信号場の信号故障中、横須賀線（JO）と湘南新宿ライン（JS）の優先制御を切り替えて平面交差詰まりを解消する',
      '定時率 70% 以上、平均遅延 5.5 分以内、保安違反 0 件で完了する',
    ],
    gradeThresholds: {
      S: { minScore: 88, minOnTimePct: 82, maxAvgDelayMin: 3.5 },
      A: { minScore: 75, minOnTimePct: 70, maxAvgDelayMin: 5.5 },
      B: { minScore: 60, minOnTimePct: 56, maxAvgDelayMin: 8.5 },
      C: { minScore: 45, minOnTimePct: 42, maxAvgDelayMin: 12.5 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    scriptedIncidents: [
      {
        triggerOffsetSec: 120,
        type: 'VEHICLE_FAULT',
        severity: 'HIGH',
        title: '品川駅構内 上野東京ライン車両故障',
        description:
          '品川〜新橋間を走行中の東海道線（上野東京ライン）車両で主回路ブレーカー遮断故障が発生。一時運転見合わせとし点検を実施。',
        lineId: 'JT',
        stationId: 'shinagawa',
        toStationId: 'shimbashi',
        durationSec: 720,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'DRIVER',
            text: '1521E運転士から総合指令！品川構内出発直後にパンタ過電流・主回路トリップで動けません。現在、点検処置に入ります。',
          },
          {
            delayOffsetSec: 35,
            category: 'DISPATCH',
            text: '指令了解、品川〜新橋間（JT）を一時抑止。必要に応じて上野東京ライン直通運転の分割または東京・品川折り返しを検討してください。',
          },
          {
            delayOffsetSec: 420,
            category: 'DRIVER',
            text: '1521E運転士、一部ユニット開放で起動可能か確認中。あと5分ほどで運転再開可否を報告します。',
          },
          {
            delayOffsetSec: 700,
            category: 'DRIVER',
            text: '1521E運転士より指令、異常箇所の切り離し完了！ブレーキ緩解よし、運転再開可能です。',
          },
        ],
      },
      {
        triggerOffsetSec: 420,
        type: 'SIGNAL_FAILURE',
        severity: 'HIGH',
        title: '蛇窪信号場 軌道回路故障（JO/JS交差支障）',
        description:
          '蛇窪信号場〜西大井間で軌道回路の短絡故障が発生し、JO（横須賀線）とJS（湘南新宿ライン）の平面交差部で25km/h警戒運転を強いられる。',
        lineId: 'JO',
        stationId: 'hebikubo-jn',
        toStationId: 'nishi-oi',
        durationSec: 900,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【連動盤警報】蛇窪信号場 13T 軌道回路在線残存！JO/JS平面交差進路の自動鎖錠が低下しています。',
          },
          {
            delayOffsetSec: 30,
            category: 'ATOS',
            text: '蛇窪信号場〜西大井間は信号故障により25km/h制限となります。駅配線図から「横須賀線優先／湘南新宿優先」で交互に裁いてください。',
          },
          {
            delayOffsetSec: 500,
            category: 'STATION',
            text: '品川信号係より指令、信号技術者が現場到着。リレー接点を確認中です。残り約6分で復旧見込み。',
          },
          {
            delayOffsetSec: 890,
            category: 'ATOS',
            text: '蛇窪信号場 軌道回路の復旧を確認しました。平面交差進路の通常自動制御へ復帰できます。',
          },
        ],
      },
      {
        triggerOffsetSec: 1920,
        type: 'MEDICAL_EMERGENCY',
        severity: 'MEDIUM',
        title: '大崎駅 湘南新宿ライン車内急病人',
        description:
          '大崎駅停車中の湘南新宿ライン車内で急病人が発生。乗務員と駅員で車外搬出を行うため一時停車延長。',
        lineId: 'JS',
        stationId: 'osaki',
        durationSec: 360,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'STATION',
            text: '大崎駅長より指令、湘南新宿ライン北行ホームの車両内で非常通報装置が扱われました。急病人の対応を行います。',
          },
          {
            delayOffsetSec: 340,
            category: 'STATION',
            text: '大崎駅、急病人の搬出および安全確認を完了しました。続行の横須賀線・埼京線との合流順序に注意してください。',
          },
        ],
      },
    ],
  },
  {
    id: 'sc-3-arakawa-storm',
    code: 'SC-03',
    difficulty: '中級',
    title: '【中級】荒川強風＆都心ゲリラ豪雨・夕ラッシュ',
    subtitle: '17:30〜19:00 / 橋梁・湾岸高架の強風規制と局地豪雨対応',
    description:
      '夕ラッシュの帰宅時間帯に発達した雨雲と強風帯が東京東部・湾岸エリアへ接近します。京葉線（荒川河口橋梁）および総武各駅停車（荒川中川橋梁）への速度規制、総武快速線の降雨規制、さらに瞬間風速上昇による一時見合わせを的確に管理してください。',
    period: 'EVENING_RUSH',
    startTimeSec: 63000, // 17:30
    durationSec: 5400, // 90 min
    initialWeather: 'HIGH_WIND',
    initialWindMs: 21,
    initialPrecipitationMmH: 18,
    focusLineIds: ['JE', 'JB', 'JO'],
    focusStationId: 'shin-kiba',
    objectives: [
      '強風規制区間（JE 潮見〜葛西臨海公園、JB 平井〜新小岩）の徐行運転と抑止切替を遅れなく行う',
      '京葉線の一時運転見合わせ時は新木場駅折り返し等を活用して都心側の滞留を防ぐ',
      '定時率 70% 以上、平均遅延 5.5 分以内、保安違反 0 件を達成する',
    ],
    gradeThresholds: {
      S: { minScore: 88, minOnTimePct: 82, maxAvgDelayMin: 3.5 },
      A: { minScore: 75, minOnTimePct: 70, maxAvgDelayMin: 5.5 },
      B: { minScore: 60, minOnTimePct: 56, maxAvgDelayMin: 8.5 },
      C: { minScore: 45, minOnTimePct: 42, maxAvgDelayMin: 12.5 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    scriptedIncidents: [
      {
        triggerOffsetSec: 60,
        type: 'HIGH_WIND',
        severity: 'HIGH',
        title: '荒川河口橋梁 強風速度規制（京葉線）',
        description:
          '新木場〜葛西臨海公園間の風速計が21m/sを超過。京葉線は当該区間を45km/hで徐行運転する。',
        lineId: 'JE',
        stationId: 'shin-kiba',
        toStationId: 'kasai-rinkai-koen',
        durationSec: 1800,
        tsrSpeedKmh: 45,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'WEATHER',
            text: '【風速警報】荒川河口橋梁 瞬間風速 21.8m/s 観測！京葉線 新木場〜葛西臨海公園間は 45km/h 規制を発令します。',
          },
          {
            delayOffsetSec: 45,
            category: 'DRIVER',
            text: '1701Y運転士了解、葛西臨海公園手前より45km/h徐行に入ります。横風がかなり強いです。',
          },
          {
            delayOffsetSec: 1780,
            category: 'WEATHER',
            text: '荒川河口橋梁の風速低下を確認。規制条件解除見込みです。',
          },
        ],
      },
      {
        triggerOffsetSec: 480,
        type: 'HIGH_WIND',
        severity: 'HIGH',
        title: '荒川中川橋梁 強風速度規制（総武各駅）',
        description:
          '平井〜新小岩間の荒川中川橋梁で強風規制値を超過。総武各駅停車は45km/h規制を実施する。',
        lineId: 'JB',
        stationId: 'hirai',
        toStationId: 'shin-koiwa',
        durationSec: 1500,
        tsrSpeedKmh: 45,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'WEATHER',
            text: '【風速警報】荒川中川橋梁 風速22.4m/s。総武各駅停車 平井〜新小岩間 45km/h 速度規制を実施します。',
          },
          {
            delayOffsetSec: 40,
            category: 'ATOS',
            text: '総武各駅停車は強風の影響で平井・錦糸町方面に列車滞留の恐れがあります。運転間隔調整を行ってください。',
          },
        ],
      },
      {
        triggerOffsetSec: 960,
        type: 'HEAVY_RAIN',
        severity: 'HIGH',
        title: '都心ゲリラ豪雨 総武快速線降雨規制',
        description:
          '雨量計が規制値に達したため、新小岩〜錦糸町間の総武快速線で55km/h徐行運転を実施。',
        lineId: 'JO',
        stationId: 'shin-koiwa',
        toStationId: 'kinshicho',
        durationSec: 1400,
        tsrSpeedKmh: 55,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'WEATHER',
            text: '【降雨情報】江東・江戸川エリアに猛烈な雨雲エコー接近。総武快速線 新小岩〜錦糸町間で 55km/h 規制を発令。',
          },
          {
            delayOffsetSec: 1380,
            category: 'WEATHER',
            text: '降雨エコーが東へ抜けました。錦糸町〜新小岩間の雨量低下を確認、徐行解除可能です。',
          },
        ],
      },
      {
        triggerOffsetSec: 2100,
        type: 'HIGH_WIND',
        severity: 'CRITICAL',
        title: '湾岸突風・京葉線 潮見〜新木場一時見合わせ',
        description:
          '瞬間最大風速30m/sを観測したため、潮見〜新木場間の運転を一時見合わせる。東京側での折り返し・臨時整理が必要。',
        lineId: 'JE',
        stationId: 'shiomi',
        toStationId: 'shin-kiba',
        durationSec: 720,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【強風運転見合わせ】湾岸部で瞬間風速 30.2m/s を記録！京葉線 潮見〜新木場間を直ちに抑止・運転見合わせとします！',
          },
          {
            delayOffsetSec: 30,
            category: 'DISPATCH',
            text: '指令より各駅、京葉線東京〜新木場間は状況に応じて折り返し運用と案内放送を実施してください。',
          },
          {
            delayOffsetSec: 700,
            category: 'WEATHER',
            text: '湾岸強風帯が通過し風速18m/s以下が10分継続。安全点検完了、運転再開可能です。',
          },
        ],
      },
    ],
  },
  {
    id: 'sc-4-ueno-signal-fault',
    code: 'SC-04',
    difficulty: '上級',
    title: '【上級】田端〜上野 信号故障・上野東京ライン大規模整理',
    subtitle: '08:00〜09:30 / JT・JK・JJ・JY 四路線並走区間の連鎖障害',
    description:
      '朝ラッシュ直撃の8時ちょうど、尾久〜上野間で信号ケーブル故障が発生し上野東京ライン北側が遮断されます。さらに田端〜西日暮里間のD-ATC障害、日暮里駅常磐快速線車両故障、鶯谷線路内人立ち入りが連続発生。直通切替・臨時出区・手動連動を総動員して東京北東回廊を維持してください。',
    period: 'MORNING_RUSH',
    startTimeSec: 28800, // 08:00
    durationSec: 5400, // 90 min
    initialWeather: 'RAIN',
    initialWindMs: 9,
    initialPrecipitationMmH: 12,
    focusLineIds: ['JT', 'JK', 'JJ', 'JY'],
    focusStationId: 'ueno',
    objectives: [
      '尾久〜上野間遮断中は上野東京ライン直通運転を分割し、上野・品川での折り返しを回す',
      '田端〜西日暮里のD-ATC障害と日暮里車両故障が重なる間、京浜東北線・山手線・常磐快速線の滞留を最小限に抑える',
      '定時率 64% 以上、平均遅延 7.0 分以内、保安違反 0 件で完走する',
    ],
    gradeThresholds: {
      S: { minScore: 85, minOnTimePct: 76, maxAvgDelayMin: 4.5 },
      A: { minScore: 72, minOnTimePct: 64, maxAvgDelayMin: 7.0 },
      B: { minScore: 58, minOnTimePct: 50, maxAvgDelayMin: 10.5 },
      C: { minScore: 42, minOnTimePct: 36, maxAvgDelayMin: 15.0 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    scriptedIncidents: [
      {
        triggerOffsetSec: 90,
        type: 'SIGNAL_FAILURE',
        severity: 'CRITICAL',
        title: '尾久〜上野間 信号ケーブル故障（JT北側遮断）',
        description:
          '降雨による絶縁低下で尾久〜上野間の閉塞信号機が滅灯・停止定位固定となり、上野東京ラインの運転を見合わせる。',
        lineId: 'JT',
        stationId: 'oku',
        toStationId: 'ueno',
        durationSec: 1500,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【信号設備故障】尾久〜上野間 上下線自動閉塞信号が異常停止定位！上野東京ライン当該区間の運転を直ちに見合わせます。',
          },
          {
            delayOffsetSec: 30,
            category: 'DISPATCH',
            text: '指令判断：上野東京ラインの直通運転を解除し、上野・品川・赤羽方面での折り返し整理を実施。尾久車両センターの予備編成も活用可能です。',
          },
          {
            delayOffsetSec: 900,
            category: 'STATION',
            text: '上野信号区より中間報告、浸水箇所の特定完了。予備芯線への切替作業に入ります。復旧まで約10分。',
          },
          {
            delayOffsetSec: 1490,
            category: 'ATOS',
            text: '尾久〜上野間 信号設備復旧完了。試験開通確認よし、上野東京ライン直通運転を再開できます。',
          },
        ],
      },
      {
        triggerOffsetSec: 360,
        type: 'SIGNAL_FAILURE',
        severity: 'HIGH',
        title: '田端〜西日暮里間 D-ATC連動障害',
        description:
          '田端構内のD-ATC装置で一部進路情報が不安定となり、京浜東北線田端〜西日暮里間は25km/h注意運転を実施。',
        lineId: 'JK',
        stationId: 'tabata',
        toStationId: 'nishi-nippori',
        durationSec: 1080,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【ATC警報】田端〜西日暮里間 京浜東北線 D-ATC信号レベル低下。警戒25km/h運転へ移行してください。',
          },
          {
            delayOffsetSec: 45,
            category: 'DRIVER',
            text: '801A運転士了解、田端出発信号より25km/hで進行します。上野・東京方面の詰まりにご注意ください。',
          },
          {
            delayOffsetSec: 1070,
            category: 'ATOS',
            text: '田端〜西日暮里間 D-ATC健全性確認完了。通常速度パターンへ復帰しました。',
          },
        ],
      },
      {
        triggerOffsetSec: 1200,
        type: 'VEHICLE_FAULT',
        severity: 'HIGH',
        title: '日暮里駅 常磐線快速 車両故障',
        description:
          '日暮里〜上野間で常磐快速線車両のドア点検故障が発生し、一時運転見合わせ。上野口で滞留が拡大する。',
        lineId: 'JJ',
        stationId: 'nippori',
        toStationId: 'ueno',
        durationSec: 840,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'DRIVER',
            text: '801H運転士から指令、日暮里駅発車時に3号車戸閉表示灯が点灯しません。発車不能です、乗務員点検に入ります。',
          },
          {
            delayOffsetSec: 40,
            category: 'STATION',
            text: '日暮里駅長了解、駅係員を3号車へ急行させます。常磐快速線上野〜北千住間は後続抑止とします。',
          },
          {
            delayOffsetSec: 820,
            category: 'DRIVER',
            text: '801H運転士、3号車ドアコック処置・締め切り扱い完了。安全よし、出発できます！',
          },
        ],
      },
      {
        triggerOffsetSec: 2400,
        type: 'TRESPASS',
        severity: 'MEDIUM',
        title: '鶯谷〜上野間 線路内人立ち入り（防護無線）',
        description:
          '山手線鶯谷〜上野間で線路内人立ち入りが発生し防護無線が発報。安全確認のため注意運転25km/hとなる。',
        lineId: 'JY',
        stationId: 'uguisudani',
        toStationId: 'ueno',
        durationSec: 420,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【防護無線発報】鶯谷〜上野間 線路内立ち入り検知！付近走行中の全列車は直ちに停止確認を行ってください！',
          },
          {
            delayOffsetSec: 210,
            category: 'STATION',
            text: '鶯谷駅より指令、立ち入り者の保護を完了。現在は線路上の遺留物点検を行っています。',
          },
          {
            delayOffsetSec: 410,
            category: 'ATOS',
            text: '鶯谷〜上野間 線路内安全確認完了、防護無線解除。通常運転へ戻ります。',
          },
        ],
      },
    ],
  },
  {
    id: 'sc-5-tokyo-multi-crisis',
    code: 'SC-05',
    difficulty: '特級',
    title: '【特級】東京23区 複合輸送障害・総合指令長チャレンジ',
    subtitle: '18:00〜20:00 / 暴風雨下の都心5路線同時障害・総力戦',
    description:
      '暴風雨が吹き荒れる夕ラッシュ18時台、中央快速線の人身事故、埼京線池袋の車両故障、品川構内の架線支障が立て続けに発生。さらに京葉線の強風再燃、蛇窪信号場の雷害故障、総武各駅停車の局地豪雨が追い打ちをかけます。全指令機能・直通切替・車両基地からの臨時出区を総動員して首都圏の動脈を守り抜いてください。',
    period: 'EVENING_RUSH',
    startTimeSec: 64800, // 18:00
    durationSec: 7200, // 120 min
    initialWeather: 'STORM',
    initialWindMs: 22,
    initialPrecipitationMmH: 38,
    focusLineIds: ['JC', 'JB', 'JA', 'JT', 'JO'],
    focusStationId: 'ochanomizu',
    objectives: [
      '中央快速線人身事故中は御茶ノ水渡り線を活用して緩急振替を実施する',
      '品川架線支障・池袋車両故障に対して直通解除・折り返し・臨時列車出区（板橋/池袋/大崎/尾久/田町）を組み合わせる',
      '全6件の複合障害を乗り切り、定時率 55% 以上・平均遅延 9.0 分以内・保安違反 0 件を達成する',
    ],
    gradeThresholds: {
      S: { minScore: 82, minOnTimePct: 68, maxAvgDelayMin: 6.0 },
      A: { minScore: 68, minOnTimePct: 55, maxAvgDelayMin: 9.0 },
      B: { minScore: 54, minOnTimePct: 42, maxAvgDelayMin: 13.5 },
      C: { minScore: 38, minOnTimePct: 28, maxAvgDelayMin: 19.0 },
      D: { minScore: 0, minOnTimePct: 0, maxAvgDelayMin: 99 },
    },
    scriptedIncidents: [
      {
        triggerOffsetSec: 120,
        type: 'HUMAN_ACCIDENT',
        severity: 'CRITICAL',
        title: '中央快速線 御茶ノ水〜四ツ谷 人身事故',
        description:
          '中央快速線御茶ノ水〜四ツ谷間で人身事故が発生。警察・救急検証のため約35分間運転見合わせ。御茶ノ水渡り線を使った緩急振替を検討。',
        lineId: 'JC',
        stationId: 'ochanomizu',
        toStationId: 'yotsuya',
        durationSec: 2100,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【防護無線・非常】中央快速線 御茶ノ水〜四ツ谷間にて人身事故発生！直ちに全該当区間を抑止してください！',
          },
          {
            delayOffsetSec: 35,
            category: 'DISPATCH',
            text: '総合指令長へ：御茶ノ水渡り線を活用し、総武各駅停車との緩急振替・折り返し整理を実施してください。',
          },
          {
            delayOffsetSec: 1200,
            category: 'STATION',
            text: '御茶ノ水駅より中間報告、救急搬送完了・現場検証を継続中。運転再開見込みまで約15分です。',
          },
          {
            delayOffsetSec: 2080,
            category: 'ATOS',
            text: '中央快速線 現場検証終了、安全確認よし！御茶ノ水〜四ツ谷間運転再開可能です。',
          },
        ],
      },
      {
        triggerOffsetSec: 240,
        type: 'VEHICLE_FAULT',
        severity: 'HIGH',
        title: '埼京線 池袋駅構内車両故障',
        description:
          '池袋〜新宿間の埼京線ホーム発車直後にブレーキ緩解不良が発生。池袋・大崎・板橋電留線からの臨時出区も検討が必要。',
        lineId: 'JA',
        stationId: 'ikebukuro',
        toStationId: 'shinjuku',
        durationSec: 1200,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'DRIVER',
            text: '1801K運転士より指令、池袋駅3番線でブレーキ不緩解発生！発車できません。救援・点検手配願います。',
          },
          {
            delayOffsetSec: 45,
            category: 'DISPATCH',
            text: '指令了解、埼京線池袋〜新宿間を抑止。回復運転に向け板橋電留線・池袋電留線からの臨時出区を準備します。',
          },
          {
            delayOffsetSec: 1180,
            category: 'DRIVER',
            text: '1801K運転士、空気圧力復旧およびブレーキ緩解確認完了！運転再開できます。',
          },
        ],
      },
      {
        triggerOffsetSec: 360,
        type: 'OVERHEAD_WIRE',
        severity: 'CRITICAL',
        title: '品川駅構内 架線支障（JT大規模抑止）',
        description:
          '強風による飛来物が品川〜新橋間の架線へ接触し、変電所遮断装置が動作。約40分間の運転見合わせと送電確認を行う。',
        lineId: 'JT',
        stationId: 'shinagawa',
        toStationId: 'shimbashi',
        durationSec: 2400,
        suspendsTrack: true,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【停電・架線支障】品川〜新橋間 変電所き電遮断！強風による飛来物が架線に引っかかっています！',
          },
          {
            delayOffsetSec: 40,
            category: 'DISPATCH',
            text: '上野東京ラインの直通運転を即座に中止し、東京・上野・品川での折り返し運用および田町車両センター予備車投入を判断してください。',
          },
          {
            delayOffsetSec: 1600,
            category: 'STATION',
            text: '電力係より報告、飛来物の除去完了。これより絶縁測定および再送電試験を実施します。',
          },
          {
            delayOffsetSec: 2380,
            category: 'ATOS',
            text: '品川〜新橋間 送電再開よし、架線異常なし。上野東京ライン運転再開準備完了です。',
          },
        ],
      },
      {
        triggerOffsetSec: 1500,
        type: 'HIGH_WIND',
        severity: 'HIGH',
        title: '荒川河口・湾岸部 強風再燃（京葉線規制）',
        description:
          '台風並みの雨雲通過に伴い新木場〜葛西臨海公園間で再び23m/sを観測。京葉線を45km/h徐行規制とする。',
        lineId: 'JE',
        stationId: 'shin-kiba',
        toStationId: 'kasai-rinkai-koen',
        durationSec: 1500,
        tsrSpeedKmh: 45,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'WEATHER',
            text: '【強風再燃】荒川河口橋梁 23.1m/s 観測。京葉線 新木場〜葛西臨海公園間は再び 45km/h 規制とします。',
          },
        ],
      },
      {
        triggerOffsetSec: 2700,
        type: 'SIGNAL_FAILURE',
        severity: 'HIGH',
        title: '蛇窪信号場 雷害による信号故障',
        description:
          '落雷の影響で蛇窪信号場の連動継電器が一時故障。JO/JS平面交差区間で25km/h注意運転となるため優先制御が必要。',
        lineId: 'JO',
        stationId: 'hebikubo-jn',
        toStationId: 'nishi-oi',
        durationSec: 1200,
        tsrSpeedKmh: 25,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'EMERGENCY',
            text: '【落雷障害】蛇窪信号場〜西大井間で信号設備異常！JO/JS平面交差は 25km/h 注意運転および手動優先制御へ切り替えてください。',
          },
          {
            delayOffsetSec: 1190,
            category: 'ATOS',
            text: '蛇窪信号場の連動装置復旧を確認。通常自動鎖錠に復帰します。',
          },
        ],
      },
      {
        triggerOffsetSec: 4200,
        type: 'HEAVY_RAIN',
        severity: 'HIGH',
        title: '東部エリア局地豪雨（総武各駅規制）',
        description:
          '亀戸〜平井間の降雨量が規制値を超過。総武各駅停車は45km/h速度規制で運転する。',
        lineId: 'JB',
        stationId: 'kameido',
        toStationId: 'hirai',
        durationSec: 1200,
        tsrSpeedKmh: 45,
        suspendsTrack: false,
        radioMessages: [
          {
            delayOffsetSec: 0,
            category: 'WEATHER',
            text: '【局地豪雨】亀戸〜平井間の時間雨量が規制基準を超過！総武各駅停車は 45km/h 徐行運転へ移行します。',
          },
          {
            delayOffsetSec: 1180,
            category: 'WEATHER',
            text: '東部エリア雨量低下を確認。亀戸〜平井間の降雨規制を解除可能です。',
          },
        ],
      },
    ],
  },
];

// ============================================================================
// Free Mode Presets (4)
// ============================================================================

export const FREE_MODE_PRESETS: Array<{
  id: string;
  label: string;
  description: string;
  config: FreeModeConfig;
}> = [
  {
    id: 'morning-clear',
    label: '朝ラッシュ晴天',
    description: '全11路線で130〜160編成が同時走行する最過密ピーク時間帯。晴天・微風の標準環境で高密度制御を検証。',
    config: {
      period: 'MORNING_RUSH',
      weather: 'CLEAR',
      windSpeedMs: 4,
      lightingOverride: 'DAY',
    },
  },
  {
    id: 'daytime-rapid',
    label: '日中快速運転',
    description: '京浜東北線の快速運転（6駅通過）が稼働するデータイムダイヤ。特急・特別快速の追い抜きや待避制御の訓練に最適。',
    config: {
      period: 'DAYTIME',
      weather: 'CLEAR',
      windSpeedMs: 5,
      lightingOverride: 'AUTO',
    },
  },
  {
    id: 'evening-storm',
    label: '夕ラッシュゲリラ豪雨',
    description: '帰宅ラッシュと暴風雨（風速22m/s）が重なる悪天候環境。橋梁強風規制・降雨徐行・折り返し判断を自由に実験可能。',
    config: {
      period: 'EVENING_RUSH',
      weather: 'STORM',
      windSpeedMs: 22,
      lightingOverride: 'AUTO',
    },
  },
  {
    id: 'late-night',
    label: '深夜終電前',
    description: '列車密度を抑えた夜間ダイヤ。駅配線図での手動進路設定、分岐器操作、番線変更の基本演習向け。',
    config: {
      period: 'LATE_NIGHT',
      weather: 'CLOUDY',
      windSpeedMs: 6,
      lightingOverride: 'NIGHT',
    },
  },
];

// ============================================================================
// Manual Incident Templates (All 8 IncidentTypes)
// ============================================================================

export const MANUAL_INCIDENT_TEMPLATES: Array<{
  type: IncidentType;
  label: string;
  defaultDurationSec: number;
  defaultTsrKmh: number | null;
  description: string;
}> = [
  {
    type: 'MEDICAL_EMERGENCY',
    label: '急病人救護',
    defaultDurationSec: 360,
    defaultTsrKmh: null,
    description: '駅ホームまたは車内での急病人対応。停車時間の延長および後続列車の間隔調整が発生する。',
  },
  {
    type: 'VEHICLE_FAULT',
    label: '車両故障',
    defaultDurationSec: 900,
    defaultTsrKmh: null,
    description: '戸閉不良・主回路故障・ブレーキ不緩解などにより該当区間を一時抑止または救援待ちとする。',
  },
  {
    type: 'SIGNAL_FAILURE',
    label: '信号故障',
    defaultDurationSec: 1200,
    defaultTsrKmh: 25,
    description: '軌道回路短絡やATC/連動装置異常。25km/h警戒運転または区間運転見合わせを誘発する。',
  },
  {
    type: 'TRESPASS',
    label: '線路内人立ち入り',
    defaultDurationSec: 420,
    defaultTsrKmh: 25,
    description: '防護無線発報・非常停止ボタン動作を伴う安全確認事象。保護完了まで注意運転を実施。',
  },
  {
    type: 'HUMAN_ACCIDENT',
    label: '人身事故',
    defaultDurationSec: 2100,
    defaultTsrKmh: null,
    description: '警察・救急による現場検証のため長時間にわたり区間運転見合わせとなる重大輸送障害。',
  },
  {
    type: 'HIGH_WIND',
    label: '強風規制',
    defaultDurationSec: 1500,
    defaultTsrKmh: 45,
    description: '荒川橋梁・湾岸高架等の風速超過に伴う45km/h徐行規制（突風時は見合わせ判断）。',
  },
  {
    type: 'HEAVY_RAIN',
    label: '降雨規制',
    defaultDurationSec: 1200,
    defaultTsrKmh: 55,
    description: '局地豪雨による規制雨量超過。視界不良・制動距離延伸のため速度制限（TSR）を適用。',
  },
  {
    type: 'OVERHEAD_WIRE',
    label: '架線支障',
    defaultDurationSec: 2400,
    defaultTsrKmh: null,
    description: '飛来物接触・き電遮断による停電事象。送電確認・復旧まで該当区間を完全遮断する。',
  },
];

// ============================================================================
// Lookup Helper
// ============================================================================

export function getScenarioById(id: string): ScenarioDef | undefined {
  return SCENARIOS.find((scenario) => scenario.id === id);
}
