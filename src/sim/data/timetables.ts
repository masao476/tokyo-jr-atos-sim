/**
 * TOKYO ATOS-23 — Timetable Generator (src/sim/data/timetables.ts)
 *
 * 全11路線・4時間帯（朝ラッシュ / 日中快速 / 夕ラッシュ / 深夜）のダイヤ生成モジュール。
 * 開始時刻 t = startSec 時点で全線に列車が均等分布する初期在線オフセット（startStationIndex）を
 * 自動配置し、起動直後から生きた首都圏ネットワークを再現する。
 */

import type {
  DirectionId,
  LineDef,
  LineId,
  LineSegmentMeta,
  RollingStockDef,
  ScheduledTrain,
  TimePeriod,
  TimetableStop,
  TrainType,
} from '../types';
import { LINES, LINE_ORDER } from './lines';
import { ROLLING_STOCK } from './rollingStock';
import { STATIONS } from './stations';

// ============================================================================
// Constants & Config Tables
// ============================================================================

const MAJOR_DWELL_BONUS_STATIONS = new Set<string>([
  'tokyo',
  'shinjuku',
  'shinagawa',
  'ueno',
  'ikebukuro',
  'shibuya',
  'osaki',
  'akabane',
  'ochanomizu',
  'nakano',
  'kinshicho',
  'akihabara',
  'kita-senju',
  'shin-kiba',
]);

/** 運転停車を行わず常時通過扱いとする信号場ノード */
const ALWAYS_PASS_NODES = new Set<string>(['hebikubo-jn']);

/** 路線ごとの列車番号末尾アルファベット（JR東日本準拠） */
const TRAIN_SUFFIX: Record<LineId, Record<string, string>> = {
  JY: { CW: 'G', CCW: 'G' },
  JK: { DOWN: 'A', UP: 'B' },
  JC: { DOWN: 'T', UP: 'H', LTD: 'M' },
  JB: { DOWN: 'B', UP: 'C' },
  JO: { DOWN: 'F', UP: 'F', LTD: 'M' },
  JT: { DOWN: 'E', UP: 'E', LTD: 'M' },
  JJ: { DOWN: 'H', UP: 'H', LTD: 'M' },
  JL: { DOWN: 'K', UP: 'K' },
  JA: { DOWN: 'K', UP: 'K' },
  JS: { DOWN: 'Y', UP: 'Y' },
  JE: { DOWN: 'Y', UP: 'Y' },
};

/** 路線別・種別別の列車番号ベース（路線間の番号重複を防止） */
const TRAIN_NUMBER_BASE: Record<LineId, number> = {
  JY: 0,
  JK: 0,
  JC: 0,
  JB: 0,
  JO: 0,
  JT: 1500,
  JJ: 0,
  JL: 0,
  JA: 1000,
  JS: 2000,
  JE: 0,
};

/** 特急列車番号ベース */
const LTD_NUMBER_BASE: Partial<Record<LineId, number>> = {
  JC: 5000, // あずさ・かいじ (E353)
  JO: 2000, // 成田エクスプレス (E259)
  JT: 3000, // 踊り子 (E257)
  JJ: 1000, // ひたち・ときわ (E657)
};

/** 時間帯別の路線・方向ごと運転間隔（秒） */
const PERIOD_HEADWAYS: Record<TimePeriod, Record<LineId, Record<string, number>>> = {
  MORNING_RUSH: {
    JY: { CW: 180, CCW: 180 },
    JK: { DOWN: 210, UP: 210 },
    JC: { DOWN: 210, UP: 210 },
    JB: { DOWN: 210, UP: 210 },
    JO: { DOWN: 360, UP: 360 },
    JT: { DOWN: 360, UP: 360 },
    JJ: { DOWN: 360, UP: 360 },
    JL: { DOWN: 300, UP: 300 },
    JA: { DOWN: 240, UP: 240 },
    JS: { DOWN: 480, UP: 480 },
    JE: { DOWN: 300, UP: 300 },
  },
  DAYTIME: {
    JY: { CW: 240, CCW: 240 },
    JK: { DOWN: 300, UP: 300 },
    JC: { DOWN: 300, UP: 300 },
    JB: { DOWN: 300, UP: 300 },
    JO: { DOWN: 480, UP: 480 },
    JT: { DOWN: 480, UP: 480 },
    JJ: { DOWN: 480, UP: 480 },
    JL: { DOWN: 420, UP: 420 },
    JA: { DOWN: 360, UP: 360 },
    JS: { DOWN: 600, UP: 600 },
    JE: { DOWN: 420, UP: 420 },
  },
  EVENING_RUSH: {
    JY: { CW: 195, CCW: 195 },
    JK: { DOWN: 220, UP: 240 },
    JC: { DOWN: 210, UP: 240 },
    JB: { DOWN: 220, UP: 240 },
    JO: { DOWN: 390, UP: 360 },
    JT: { DOWN: 360, UP: 390 },
    JJ: { DOWN: 420, UP: 360 },
    JL: { DOWN: 300, UP: 360 },
    JA: { DOWN: 270, UP: 240 },
    JS: { DOWN: 480, UP: 480 },
    JE: { DOWN: 300, UP: 330 },
  },
  LATE_NIGHT: {
    JY: { CW: 480, CCW: 480 },
    JK: { DOWN: 600, UP: 600 },
    JC: { DOWN: 600, UP: 600 },
    JB: { DOWN: 600, UP: 600 },
    JO: { DOWN: 960, UP: 960 },
    JT: { DOWN: 960, UP: 960 },
    JJ: { DOWN: 960, UP: 960 },
    JL: { DOWN: 720, UP: 720 },
    JA: { DOWN: 720, UP: 720 },
    JS: { DOWN: 1200, UP: 1200 },
    JE: { DOWN: 720, UP: 720 },
  },
};

/** 初期在線列車の路線・方向別フェーズ分散（全路線が同時に0番駅に並ばないようにする） */
const PHASE_RATIO: Record<LineId, Record<string, number>> = {
  JY: { CW: 0.12, CCW: 0.58 },
  JK: { DOWN: 0.25, UP: 0.72 },
  JC: { DOWN: 0.18, UP: 0.64 },
  JB: { DOWN: 0.41, UP: 0.83 },
  JO: { DOWN: 0.08, UP: 0.52 },
  JT: { DOWN: 0.33, UP: 0.77 },
  JJ: { DOWN: 0.21, UP: 0.68 },
  JL: { DOWN: 0.1, UP: 0.15 },
  JA: { DOWN: 0.37, UP: 0.81 },
  JS: { DOWN: 0.29, UP: 0.74 },
  JE: { DOWN: 0.25, UP: 0.55 },
};

/** 停車時間補正（秒） */
const PERIOD_DWELL_DELTA: Record<TimePeriod, number> = {
  MORNING_RUSH: 4,
  DAYTIME: 0,
  EVENING_RUSH: 3,
  LATE_NIGHT: -4,
};

/** 特急列車が LINES.rapidPassStations 未定義時に使用するデフォルト停車駅ホワイトリスト */
const LIMITED_EXPRESS_FALLBACK_STOPS: Partial<Record<LineId, Set<string>>> = {
  JC: new Set(['tokyo', 'shinjuku', 'nishi-ogikubo']),
  JO: new Set(['shin-koiwa', 'tokyo', 'shinagawa', 'nishi-oi']),
  JT: new Set(['akabane', 'ueno', 'tokyo', 'shimbashi', 'shinagawa']),
  JJ: new Set(['kita-senju', 'nippori', 'ueno', 'tokyo', 'shinagawa']),
};

/** Fallback 車両諸元（RollingStockDef が未取得でも安全動作） */
const DEFAULT_STOCK: RollingStockDef = {
  id: 'e235-0',
  nameJa: '標準通勤形',
  lineIds: ['JY'],
  carCount: 11,
  lengthM: 220,
  maxSpeedKmh: 90,
  accelKmhPerSec: 3.0,
  decelKmhPerSec: 3.5,
  serviceDecelKmhPerSec: 3.2,
  emergencyDecelKmhPerSec: 4.5,
  minDwellSec: 15,
  standardDwellSec: 22,
  liveryPrimary: '#9ACD32',
};

interface TrainSlotSpec {
  trainType: TrainType;
  rollingStockId: string;
}

// ============================================================================
// Helper Functions
// ============================================================================

function getStock(stockId: string): RollingStockDef {
  return ROLLING_STOCK[stockId] ?? DEFAULT_STOCK;
}

function makeSegmentKey(fromId: string, toId: string): string {
  return `${fromId}__${toId}`;
}

function buildSegmentLookup(line: LineDef): Map<string, LineSegmentMeta> {
  const map = new Map<string, LineSegmentMeta>();
  for (const seg of line.segments) {
    map.set(makeSegmentKey(seg.fromStationId, seg.toStationId), seg);
    // 反対方向も同一距離・最高速度で参照できるように双方向登録
    map.set(makeSegmentKey(seg.toStationId, seg.fromStationId), {
      fromStationId: seg.toStationId,
      toStationId: seg.fromStationId,
      distanceM: seg.distanceM,
      maxSpeedKmh: seg.maxSpeedKmh,
      isBridgeWindProne: seg.isBridgeWindProne,
      bridgeName: seg.bridgeName,
      isTunnel: seg.isTunnel,
    });
  }
  return map;
}

function buildRouteStations(line: LineDef, direction: DirectionId): string[] {
  const base = line.stations;
  if (line.isLoop) {
    if (base.length === 0) return [];
    const out: string[] = [];
    if (direction === 'CW') {
      // 外回り: array index +1 mod N（大崎 -> 五反田 -> ... -> 品川 -> 大崎）
      for (let i = 0; i < base.length; i += 1) {
        out.push(base[i % base.length]);
      }
      out.push(base[0]);
    } else {
      // 内回り: array index -1 mod N（大崎 -> 品川 -> ... -> 五反田 -> 大崎）
      for (let i = 0; i < base.length; i += 1) {
        out.push(base[(base.length - i) % base.length]);
      }
      out.push(base[0]);
    }
    return out;
  }

  // 非環状10路線: DOWN は 0 -> n-1、UP は n-1 -> 0
  if (direction === 'DOWN') {
    return [...base];
  }
  return [...base].reverse();
}

function resolveTrainSlot(
  lineId: LineId,
  period: TimePeriod,
  slotIndex: number,
  line: LineDef,
): TrainSlotSpec {
  const defaultId = line.defaultRollingStockId;
  const expressId = line.expressRollingStockId;

  switch (lineId) {
    case 'JY':
      return { trainType: 'LOCAL', rollingStockId: 'e235-0' };

    case 'JK':
      // 日中は京浜東北線「快速」運転（6駅通過）
      if (period === 'DAYTIME') {
        return { trainType: 'RAPID', rollingStockId: 'e233-1000' };
      }
      return { trainType: 'LOCAL', rollingStockId: 'e233-1000' };

    case 'JC':
      if (period === 'LATE_NIGHT') {
        return {
          trainType: slotIndex % 2 === 0 ? 'RAPID' : 'LOCAL',
          rollingStockId: 'e233-0',
        };
      }
      if (slotIndex % 6 === 5) {
        return { trainType: 'LIMITED_EXPRESS', rollingStockId: expressId ?? 'e353' };
      }
      if (slotIndex % 3 === 2) {
        return {
          trainType: period === 'DAYTIME' ? 'SPECIAL_RAPID' : 'COMMUTER_RAPID',
          rollingStockId: 'e233-0',
        };
      }
      return { trainType: 'RAPID', rollingStockId: 'e233-0' };

    case 'JB':
      return { trainType: 'LOCAL', rollingStockId: 'e231-500' };

    case 'JO':
      if (period !== 'LATE_NIGHT' && slotIndex % 5 === 4) {
        return { trainType: 'LIMITED_EXPRESS', rollingStockId: expressId ?? 'e259' };
      }
      return { trainType: 'RAPID', rollingStockId: 'e235-1000' };

    case 'JT':
      if (period !== 'LATE_NIGHT' && slotIndex % 6 === 5) {
        return { trainType: 'LIMITED_EXPRESS', rollingStockId: expressId ?? 'e257' };
      }
      if (period === 'MORNING_RUSH' || period === 'EVENING_RUSH') {
        return {
          trainType: slotIndex % 2 === 0 ? 'RAPID' : 'LOCAL',
          rollingStockId: 'e233-3000',
        };
      }
      return {
        trainType: slotIndex % 3 === 0 ? 'RAPID' : 'LOCAL',
        rollingStockId: 'e233-3000',
      };

    case 'JJ':
      if (period !== 'LATE_NIGHT' && slotIndex % 5 === 4) {
        return { trainType: 'LIMITED_EXPRESS', rollingStockId: expressId ?? 'e657' };
      }
      return { trainType: 'RAPID', rollingStockId: 'e531' };

    case 'JL':
      return { trainType: 'LOCAL', rollingStockId: 'e233-2000' };

    case 'JA':
      if (period === 'MORNING_RUSH' || period === 'EVENING_RUSH') {
        return {
          trainType: slotIndex % 2 === 1 ? 'COMMUTER_RAPID' : 'LOCAL',
          rollingStockId: 'e233-7000',
        };
      }
      if (period === 'DAYTIME') {
        return {
          trainType: slotIndex % 3 === 2 ? 'RAPID' : 'LOCAL',
          rollingStockId: 'e233-7000',
        };
      }
      return { trainType: 'LOCAL', rollingStockId: 'e233-7000' };

    case 'JS':
      if (period === 'LATE_NIGHT') {
        return { trainType: 'LOCAL', rollingStockId: 'e233-3000' };
      }
      if (slotIndex % 3 === 2) {
        return { trainType: 'SPECIAL_RAPID', rollingStockId: 'e233-3000' };
      }
      return { trainType: 'RAPID', rollingStockId: 'e233-3000' };

    case 'JE':
      if (period === 'LATE_NIGHT') {
        return {
          trainType: 'LOCAL',
          rollingStockId: slotIndex % 4 === 3 ? 'e231-musashino' : 'e233-5000',
        };
      }
      if (slotIndex % 5 === 4) {
        // 武蔵野線直通編成を混在
        return { trainType: 'LOCAL', rollingStockId: 'e231-musashino' };
      }
      return {
        trainType: slotIndex % 3 === 2 ? 'RAPID' : 'LOCAL',
        rollingStockId: 'e233-5000',
      };

    default:
      return { trainType: 'LOCAL', rollingStockId: defaultId };
  }
}

function shouldPassStation(
  line: LineDef,
  trainType: TrainType,
  stationId: string,
  stopIndex: number,
  totalStops: number,
): boolean {
  // 始発・終着駅は必ず停車扱い
  if (stopIndex === 0 || stopIndex === totalStops - 1) {
    return ALWAYS_PASS_NODES.has(stationId);
  }
  if (ALWAYS_PASS_NODES.has(stationId)) {
    return true;
  }
  if (trainType === 'LOCAL' || trainType === 'OUT_OF_SERVICE') {
    return false;
  }

  const rapidPass = line.rapidPassStations;
  const directList = rapidPass?.[trainType];
  if (directList && directList.length > 0) {
    return directList.includes(stationId);
  }

  // SPECIAL_RAPID / COMMUTER_RAPID で個別配列未定義の場合は RAPID を継承
  if (
    (trainType === 'SPECIAL_RAPID' || trainType === 'COMMUTER_RAPID') &&
    rapidPass?.['RAPID'] &&
    rapidPass['RAPID'].length > 0
  ) {
    return rapidPass['RAPID'].includes(stationId);
  }

  // LIMITED_EXPRESS で未定義の場合は主要駅ホワイトリストで通過判定
  if (trainType === 'LIMITED_EXPRESS') {
    const whitelist = LIMITED_EXPRESS_FALLBACK_STOPS[line.id];
    if (whitelist) {
      return !whitelist.has(stationId);
    }
    if (rapidPass?.['RAPID'] && rapidPass['RAPID'].length > 0) {
      return rapidPass['RAPID'].includes(stationId);
    }
  }

  return false;
}

function computeSegmentTravelSec(
  distanceM: number,
  segMaxKmh: number,
  lineMaxKmh: number,
  stock: RollingStockDef,
  startsFromStop: boolean,
  stopsAtEnd: boolean,
): number {
  const safeDistM = Math.max(300, distanceM);
  const rawMaxKmh = Math.min(segMaxKmh, lineMaxKmh, stock.maxSpeedKmh);
  // ATCパターン・曲線・連動速度制限を加味した実効巡航速度
  const cruiseKmh = Math.max(38, rawMaxKmh * 0.9);
  const vCruise = cruiseKmh / 3.6; // m/s
  const accelMs2 = Math.max(0.45, stock.accelKmhPerSec / 3.6);
  const decelMs2 = Math.max(0.55, stock.serviceDecelKmhPerSec / 3.6);

  const dAcc = startsFromStop ? (vCruise * vCruise) / (2 * accelMs2) : 0;
  const dDec = stopsAtEnd ? (vCruise * vCruise) / (2 * decelMs2) : 0;

  let runSec: number;
  if (dAcc + dDec <= safeDistM) {
    const tAcc = startsFromStop ? vCruise / accelMs2 : 0;
    const tDec = stopsAtEnd ? vCruise / decelMs2 : 0;
    const tCruise = (safeDistM - dAcc - dDec) / vCruise;
    runSec = tAcc + tCruise + tDec;
  } else {
    // 加減速のみ（三角プロファイル）
    const k = (startsFromStop ? 1 / (2 * accelMs2) : 0) + (stopsAtEnd ? 1 / (2 * decelMs2) : 0);
    const vPeak = Math.sqrt(safeDistM / Math.max(0.01, k));
    const tAcc = startsFromStop ? vPeak / accelMs2 : 0;
    const tDec = stopsAtEnd ? vPeak / decelMs2 : 0;
    runSec = tAcc + tDec;
  }

  // 停車駅前後の停止位置補正・起動余裕
  const marginSec = (startsFromStop ? 3 : 0) + (stopsAtEnd ? 4 : 0);
  return Math.max(20, Math.round(runSec + marginSec));
}

function computeDwellSec(
  stationId: string,
  trainType: TrainType,
  stock: RollingStockDef,
  period: TimePeriod,
  isPass: boolean,
  isTerminal: boolean,
): number {
  if (isPass) return 0;
  if (isTerminal) return 20;

  const base = stock.standardDwellSec + PERIOD_DWELL_DELTA[period];
  const hubBonus = MAJOR_DWELL_BONUS_STATIONS.has(stationId) ? 8 : 0;
  const expressBonus = trainType === 'LIMITED_EXPRESS' ? 10 : 0;
  return Math.max(stock.minDwellSec, Math.min(55, base + hubBonus + expressBonus));
}

function buildStops(
  line: LineDef,
  routeStations: string[],
  segMap: Map<string, LineSegmentMeta>,
  trainType: TrainType,
  stock: RollingStockDef,
  period: TimePeriod,
): TimetableStop[] {
  const n = routeStations.length;
  if (n === 0) return [];

  const passFlags: boolean[] = routeStations.map((stId, i) =>
    shouldPassStation(line, trainType, stId, i, n),
  );

  const stops: TimetableStop[] = [];
  let cursorSec = 0;

  for (let i = 0; i < n; i += 1) {
    const stationId = routeStations[i];
    const isPass = passFlags[i];
    const isTerminal = i === 0 || i === n - 1;

    if (i > 0) {
      const prevId = routeStations[i - 1];
      const seg = segMap.get(makeSegmentKey(prevId, stationId));
      const distanceM = seg?.distanceM ?? 1400;
      const segMaxKmh = seg?.maxSpeedKmh ?? line.maxSpeedKmh;
      const travelSec = computeSegmentTravelSec(
        distanceM,
        segMaxKmh,
        line.maxSpeedKmh,
        stock,
        !passFlags[i - 1],
        !isPass,
      );
      cursorSec += travelSec;
    }

    const arrivalOffsetSec = cursorSec;
    const dwellSec = i === 0 ? 0 : computeDwellSec(stationId, trainType, stock, period, isPass, isTerminal);
    const departureOffsetSec = arrivalOffsetSec + dwellSec;

    stops.push({
      stationId,
      arrivalOffsetSec,
      departureOffsetSec,
      dwellSec: isPass ? 0 : Math.max(i === 0 ? stock.minDwellSec : dwellSec, 0),
      ...(isPass ? { pass: true } : {}),
    });

    cursorSec = departureOffsetSec;
  }

  return stops;
}

function rebaseStopsForStartIndex(stops: TimetableStop[], startStationIndex: number): TimetableStop[] {
  const baseOffset = stops[startStationIndex]?.departureOffsetSec ?? 0;
  return stops.map((stop, idx) => {
    if (idx <= startStationIndex) {
      return {
        ...stop,
        arrivalOffsetSec: 0,
        departureOffsetSec: 0,
      };
    }
    return {
      ...stop,
      arrivalOffsetSec: Math.max(0, stop.arrivalOffsetSec - baseOffset),
      departureOffsetSec: Math.max(0, stop.departureOffsetSec - baseOffset),
    };
  });
}

function resolveOriginDestination(
  lineId: LineId,
  direction: DirectionId,
  trainType: TrainType,
  rollingStockId: string,
  routeStations: string[],
): { originName: string; destinationName: string } {
  if (lineId === 'JY') {
    return direction === 'CW'
      ? { originName: '大崎', destinationName: '渋谷・新宿方面' }
      : { originName: '大崎', destinationName: '東京・上野方面' };
  }

  if (trainType === 'LIMITED_EXPRESS') {
    switch (lineId) {
      case 'JC':
        return direction === 'DOWN'
          ? { originName: '東京', destinationName: '松本' }
          : { originName: '松本', destinationName: '東京' };
      case 'JO':
        return direction === 'DOWN'
          ? { originName: '成田空港', destinationName: '大船' }
          : { originName: '大船', destinationName: '成田空港' };
      case 'JT':
        return direction === 'DOWN'
          ? { originName: '東京', destinationName: '伊豆急下田' }
          : { originName: '伊豆急下田', destinationName: '東京' };
      case 'JJ':
        return direction === 'DOWN'
          ? { originName: 'いわき', destinationName: '品川' }
          : { originName: '品川', destinationName: 'いわき' };
      default:
        break;
    }
  }

  if (lineId === 'JE' && rollingStockId === 'e231-musashino') {
    return direction === 'DOWN'
      ? { originName: '東京', destinationName: '府中本町' }
      : { originName: '府中本町', destinationName: '東京' };
  }

  switch (lineId) {
    case 'JK':
      return direction === 'DOWN'
        ? { originName: '大宮', destinationName: '大船' }
        : { originName: '大船', destinationName: '大宮' };
    case 'JC':
      return direction === 'DOWN'
        ? { originName: '東京', destinationName: trainType === 'SPECIAL_RAPID' ? '高尾' : '立川' }
        : { originName: trainType === 'SPECIAL_RAPID' ? '高尾' : '立川', destinationName: '東京' };
    case 'JB':
      return direction === 'DOWN'
        ? { originName: '三鷹', destinationName: '千葉' }
        : { originName: '千葉', destinationName: '三鷹' };
    case 'JO':
      return direction === 'DOWN'
        ? { originName: '千葉', destinationName: '逗子' }
        : { originName: '逗子', destinationName: '千葉' };
    case 'JT':
      return direction === 'DOWN'
        ? { originName: '大宮', destinationName: '熱海' }
        : { originName: '熱海', destinationName: '宇都宮' };
    case 'JJ':
      return direction === 'DOWN'
        ? { originName: '取手', destinationName: '品川' }
        : { originName: '品川', destinationName: '取手' };
    case 'JL':
      return direction === 'DOWN'
        ? { originName: '代々木上原', destinationName: '取手' }
        : { originName: '取手', destinationName: '代々木上原' };
    case 'JA':
      return direction === 'DOWN'
        ? { originName: trainType === 'COMMUTER_RAPID' ? '川越' : '大宮', destinationName: '大崎' }
        : { originName: '大崎', destinationName: trainType === 'COMMUTER_RAPID' ? '川越' : '大宮' };
    case 'JS':
      return direction === 'DOWN'
        ? { originName: '高崎', destinationName: '小田原' }
        : { originName: '小田原', destinationName: '宇都宮' };
    case 'JE':
      return direction === 'DOWN'
        ? { originName: '東京', destinationName: trainType === 'RAPID' ? '蘇我' : '海浜幕張' }
        : { originName: trainType === 'RAPID' ? '蘇我' : '海浜幕張', destinationName: '東京' };
    default: {
      const first = routeStations[0];
      const last = routeStations[routeStations.length - 1];
      return {
        originName: first ? (STATIONS[first]?.nameJa ?? first) : '',
        destinationName: last ? (STATIONS[last]?.nameJa ?? last) : '',
      };
    }
  }
}

function makeTrainNumber(
  lineId: LineId,
  direction: DirectionId,
  trainType: TrainType,
  departureTimeSec: number,
  sequenceIndex: number,
): string {
  const isOddDir = direction === 'CW' || direction === 'DOWN';
  const dirOffset = isOddDir ? 1 : 0;
  const hourDigit = Math.floor((departureTimeSec % 86400) / 3600);
  const seqTwoDigit = (sequenceIndex * 2 + dirOffset) % 100;

  if (trainType === 'LIMITED_EXPRESS' && LTD_NUMBER_BASE[lineId] !== undefined) {
    const base = LTD_NUMBER_BASE[lineId] ?? 5000;
    const suffix = TRAIN_SUFFIX[lineId]?.['LTD'] ?? 'M';
    const ltdSeq = ((sequenceIndex * 2) % 98) + (isOddDir ? 1 : 2);
    return `${base + ltdSeq}${suffix}`;
  }

  const suffix = TRAIN_SUFFIX[lineId]?.[direction] ?? 'A';

  if (lineId === 'JT') {
    // 上野東京ライン: 下り 15xxE / 上り 18xxE 系
    const jtBase = isOddDir ? 1500 : 1800;
    return `${jtBase + (seqTwoDigit + 20) % 100}${suffix}`;
  }

  if (lineId === 'JS') {
    // 湘南新宿ライン: 28xxY / 29xxY 系
    return `${2000 + hourDigit * 100 + seqTwoDigit}${suffix}`;
  }

  if (lineId === 'JJ' && !isOddDir) {
    // JC 上り (偶数 H) との番号重複を避けるため JJ 上りは 1000 番台加算
    return `${1000 + hourDigit * 100 + seqTwoDigit}${suffix}`;
  }

  const prefix = TRAIN_NUMBER_BASE[lineId];
  const displayHour = Math.max(1, hourDigit);
  return `${prefix + displayHour * 100 + seqTwoDigit}${suffix}`;
}

function findStartStationIndexForElapsed(
  routeStations: string[],
  stops: TimetableStop[],
  elapsedSec: number,
  usedIndices: Set<number>,
): number | null {
  const maxStartIdx = routeStations.length - 2;
  if (maxStartIdx < 0) return null;

  let candidate = 0;
  for (let i = 0; i <= maxStartIdx; i += 1) {
    const curDep = stops[i]?.departureOffsetSec ?? 0;
    const nextDep = stops[i + 1]?.departureOffsetSec ?? Number.POSITIVE_INFINITY;
    if (elapsedSec >= curDep && elapsedSec < nextDep) {
      candidate = i;
      break;
    }
    if (elapsedSec >= nextDep) {
      candidate = i;
    }
  }

  // 蛇窪信号場上への初期配置は回避
  if (ALWAYS_PASS_NODES.has(routeStations[candidate] ?? '')) {
    if (candidate > 0 && !usedIndices.has(candidate - 1)) {
      candidate -= 1;
    } else if (candidate + 1 <= maxStartIdx && !usedIndices.has(candidate + 1)) {
      candidate += 1;
    } else {
      return null;
    }
  }

  if (!usedIndices.has(candidate)) {
    return candidate;
  }

  // 既に同駅に初期列車がいる場合は隣接する未使用駅へずらす
  for (let offset = 1; offset <= 2; offset += 1) {
    const prev = candidate - offset;
    if (prev >= 0 && !usedIndices.has(prev) && !ALWAYS_PASS_NODES.has(routeStations[prev] ?? '')) {
      return prev;
    }
    const next = candidate + offset;
    if (next <= maxStartIdx && !usedIndices.has(next) && !ALWAYS_PASS_NODES.has(routeStations[next] ?? '')) {
      return next;
    }
  }

  return null;
}

// ============================================================================
// Public Timetable Generator
// ============================================================================

/**
 * 指定時間帯・開始時刻・継続時間の全11路線ダイヤを生成する。
 *
 * - すべての路線・方向に対して t = startSec 時点の初期在線列車（startStationIndex 指定）を
 *   事前配置するため、開始フレームから即座に実運用さながらの列車密度が得られる。
 * - それ以降は運転間隔 headwaySec に従って終端・境界ポータルから連続的に列車を投入する。
 */
export function generateTimetable(
  period: TimePeriod,
  startSec: number,
  durationSec: number,
): ScheduledTrain[] {
  const safeDuration = Math.max(0, durationSec);
  const endSec = startSec + safeDuration;
  const scheduled: ScheduledTrain[] = [];

  const headwayMap = PERIOD_HEADWAYS[period];

  for (const lineId of LINE_ORDER) {
    const line = LINES[lineId];
    if (!line || line.stations.length < 2) continue;

    const segMap = buildSegmentLookup(line);

    for (const direction of line.directions) {
      const headwaySec = headwayMap[lineId]?.[direction] ?? 360;
      const routeStations = buildRouteStations(line, direction);
      if (routeStations.length < 2) continue;

      const phaseOffsetSec = Math.round((PHASE_RATIO[lineId]?.[direction] ?? 0.25) * headwaySec);
      const usedStartIndices = new Set<number>();

      // 種別・車両構成はスロットごとに一貫させつつ停車/通過オフセットをキャッシュ
      const refSlot = resolveTrainSlot(lineId, period, 0, line);
      const refStock = getStock(refSlot.rollingStockId);
      const refStops = buildStops(line, routeStations, segMap, refSlot.trainType, refStock, period);
      const refTotalTravelSec = refStops[refStops.length - 1]?.arrivalOffsetSec ?? 1200;

      // 1) t = startSec 時点で走行中の初期在線列車をプレポピュレート
      let preSlot = 0;
      for (
        let elapsed = phaseOffsetSec;
        elapsed < refTotalTravelSec - 90;
        elapsed += headwaySec
      ) {
        const slot = resolveTrainSlot(lineId, period, preSlot, line);
        const stock = getStock(slot.rollingStockId);
        const fullStops = buildStops(line, routeStations, segMap, slot.trainType, stock, period);
        const totalTravelSec = fullStops[fullStops.length - 1]?.arrivalOffsetSec ?? refTotalTravelSec;
        if (elapsed >= totalTravelSec - 60) {
          preSlot += 1;
          continue;
        }

        const startIdx = findStartStationIndexForElapsed(
          routeStations,
          fullStops,
          elapsed,
          usedStartIndices,
        );
        if (startIdx === null) {
          preSlot += 1;
          continue;
        }
        usedStartIndices.add(startIdx);

        const rebasedStops = rebaseStopsForStartIndex(fullStops, startIdx);
        const { originName, destinationName } = resolveOriginDestination(
          lineId,
          direction,
          slot.trainType,
          slot.rollingStockId,
          routeStations,
        );
        const trainNumber = makeTrainNumber(lineId, direction, slot.trainType, startSec, preSlot);

        scheduled.push({
          id: `${lineId}-${direction}-init-${String(preSlot).padStart(2, '0')}-${trainNumber}`,
          trainNumber,
          lineId,
          direction,
          trainType: slot.trainType,
          rollingStockId: slot.rollingStockId,
          departureTimeSec: startSec,
          routeStations,
          stops: rebasedStops,
          originName,
          destinationName,
          startStationIndex: startIdx,
          startProgressM: 0,
        });

        preSlot += 1;
      }

      // 2) startSec 以降、終端駅・境界ポータルから運転間隔通りに連続投入
      const firstFreshDep = startSec + Math.max(45, headwaySec - phaseOffsetSec);
      let freshSlot = 0;
      for (let depSec = firstFreshDep; depSec < endSec; depSec += headwaySec) {
        const seqIndex = preSlot + freshSlot;
        const slot = resolveTrainSlot(lineId, period, seqIndex, line);
        const stock = getStock(slot.rollingStockId);
        const stops = buildStops(line, routeStations, segMap, slot.trainType, stock, period);
        const { originName, destinationName } = resolveOriginDestination(
          lineId,
          direction,
          slot.trainType,
          slot.rollingStockId,
          routeStations,
        );
        const trainNumber = makeTrainNumber(lineId, direction, slot.trainType, depSec, seqIndex);

        scheduled.push({
          id: `${lineId}-${direction}-${Math.round(depSec)}-${String(freshSlot).padStart(3, '0')}-${trainNumber}`,
          trainNumber,
          lineId,
          direction,
          trainType: slot.trainType,
          rollingStockId: slot.rollingStockId,
          departureTimeSec: Math.round(depSec),
          routeStations,
          stops,
          originName,
          destinationName,
        });

        freshSlot += 1;
      }
    }
  }

  scheduled.sort((a, b) => {
    if (a.departureTimeSec !== b.departureTimeSec) {
      return a.departureTimeSec - b.departureTimeSec;
    }
    if (a.lineId !== b.lineId) {
      return a.lineId.localeCompare(b.lineId);
    }
    if (a.direction !== b.direction) {
      return a.direction.localeCompare(b.direction);
    }
    return a.trainNumber.localeCompare(b.trainNumber);
  });

  return scheduled;
}
