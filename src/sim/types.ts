/**
 * TOKYO ATOS-23 — Frozen Shared Type Contract (src/sim/types.ts)
 *
 * 東京23区 JR在来線 総合運行管理シミュレータの全エージェント共通型定義。
 * 本ファイルは Wave 1 で凍結され、データ層・物理エンジン・連鎖閉塞・音響・UI層が参照する。
 *
 * === Canonical IDs Reference ===
 * Lines (11):
 *   JY (山手線), JK (京浜東北線), JC (中央線快速), JB (中央・総武線各駅停車),
 *   JO (横須賀・総武快速線), JT (東海道線・上野東京ライン), JJ (常磐線快速),
 *   JL (常磐線各駅停車), JA (埼京線), JS (湘南新宿ライン), JE (京葉線)
 *
 * Physical Tokyo 23-Ward Stations (77):
 *   JY (30): osaki, gotanda, meguro, ebisu, shibuya, harajuku, yoyogi, shinjuku,
 *            shin-okubo, takadanobaba, mejiro, ikebukuro, otsuka, sugamo, komagome,
 *            tabata, nishi-nippori, nippori, uguisudani, ueno, okachimachi, akihabara,
 *            kanda, tokyo, yurakucho, shimbashi, hamamatsucho, tamachi, takanawa-gateway,
 *            shinagawa
 *   JK+ (7): akabane, higashi-jujo, oji, kami-nakazato, oimachi, omori, kamata
 *   JC/JB+ (21): nishi-ogikubo, ogikubo, asagaya, koenji, nakano, higashi-nakano,
 *                okubo, sendagaya, shinanomachi, yotsuya, ichigaya, iidabashi,
 *                suidobashi, ochanomizu, asakusabashi, ryogoku, kinshicho, kameido,
 *                hirai, shin-koiwa, koiwa
 *   JO+ (3): shin-nihombashi, bakurocho, nishi-oi
 *   JT+ (1): oku
 *   JJ+ (3): mikawashima, minami-senju, kita-senju
 *   JL+ (3): ayase, kameari, kanamachi
 *   JA+ (4): ukima-funado, kita-akabane, jujo, itabashi
 *   JE+ (5): hatchobori, etchujima, shiomi, shin-kiba, kasai-rinkai-koen
 *
 * Signal Junction (1):
 *   hebikubo-jn (蛇窪信号場)
 *
 * Major Interlocking Hubs (15):
 *   tokyo, shinjuku, shinagawa, ueno, ikebukuro, osaki, akabane, ochanomizu,
 *   nakano, kinshicho, higashi-jujo, kamata, oku, shin-kiba, hebikubo-jn
 *
 * Depots (8):
 *   depot-osaki, depot-oku, depot-nakano, depot-kamata,
 *   depot-kinshicho, depot-tamachi, depot-itabashi, depot-ikebukuro
 */

// ============================================================================
// 1. Core Enumerations & Canonical String Unions
// ============================================================================

/** 東京23区 JR在来線 11路線コード */
export type LineId =
  | 'JY'
  | 'JK'
  | 'JC'
  | 'JB'
  | 'JO'
  | 'JT'
  | 'JJ'
  | 'JL'
  | 'JA'
  | 'JS'
  | 'JE';

/** 列車進行方向（CW/CCW: 山手線外回り/内回り, UP/DOWN: 上り/下り） */
export type DirectionId = 'CW' | 'CCW' | 'UP' | 'DOWN';

/** 保安装置方式 */
export type SignalSystem = 'D-ATC' | 'ATS-P' | 'CS-ATC';

/** 信号現示（停止/警戒/注意/減速/進行） */
export type SignalAspect = 'R' | 'YY' | 'Y' | 'YG' | 'G';

/** 列車種別 */
export type TrainType =
  | 'LOCAL'
  | 'RAPID'
  | 'SPECIAL_RAPID'
  | 'COMMUTER_RAPID'
  | 'LIMITED_EXPRESS'
  | 'OUT_OF_SERVICE';

/** ダイヤ時間帯 */
export type TimePeriod =
  | 'MORNING_RUSH'
  | 'DAYTIME'
  | 'EVENING_RUSH'
  | 'LATE_NIGHT';

/** 車両基地・電留線 ID (8拠点) */
export type DepotId =
  | 'depot-osaki'
  | 'depot-oku'
  | 'depot-nakano'
  | 'depot-kamata'
  | 'depot-kinshicho'
  | 'depot-tamachi'
  | 'depot-itabashi'
  | 'depot-ikebukuro';

/** 直通運転・特殊運行系統切替キー */
export type ThroughServiceKey =
  | 'UENO_TOKYO'
  | 'SOBU_YOKOSUKA'
  | 'SHONAN_SHINJUKU'
  | 'OCHANOMIZU_CROSSOVER'
  | 'KEIHIN_RAPID_SUSPEND';

/** 信号場・分岐点の優先制御モード（主に蛇窪信号場 JO/JS 平面交差） */
export type JunctionPriorityMode = 'FIFO' | 'JO_PRIORITY' | 'JS_PRIORITY';

/** 列車走行状態 */
export type TrainRunState =
  | 'RUNNING'
  | 'STOPPED_STATION'
  | 'HELD'
  | 'TURNBACK'
  | 'FAULTED'
  | 'FINISHED'
  | 'WAITING_SIGNAL'
  | 'CANCELLED';

/** 異常事態・輸送障害種別 */
export type IncidentType =
  | 'MEDICAL_EMERGENCY'
  | 'VEHICLE_FAULT'
  | 'SIGNAL_FAILURE'
  | 'TRESPASS'
  | 'HUMAN_ACCIDENT'
  | 'HIGH_WIND'
  | 'HEAVY_RAIN'
  | 'OVERHEAD_WIRE';

/** 異常事態の深刻度 */
export type IncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** 気象状態種別 */
export type WeatherCondition =
  | 'CLEAR'
  | 'CLOUDY'
  | 'RAIN'
  | 'HEAVY_RAIN'
  | 'HIGH_WIND'
  | 'STORM';

/** 照明オーバーライド設定 */
export type LightingOverride = 'AUTO' | 'DAY' | 'NIGHT';

/** 時間帯フェーズ（マップ明暗表現用） */
export type TimeOfDayPhase = 'DAWN' | 'DAY' | 'DUSK' | 'NIGHT';

/** Web Audio 合成サウンドイベント */
export type AudioEvent =
  | 'ALARM_EMERGENCY'
  | 'PROTECTION_RADIO'
  | 'ALARM_WIND'
  | 'CLICK_OK'
  | 'ROUTE_LOCK'
  | 'BLOCK_REJECT'
  | 'ATOS_CHIME'
  | 'RADIO_BEEP'
  | 'MISSION_ALERT'
  | 'MISSION_CLEAR'
  | 'MISSION_FAIL'
  | 'CROWD_WARNING'
  | 'RADIO_SQUELCH_IN'
  | 'RADIO_SQUELCH_OUT'
  | 'MISSION_URGENT_PULSE'
  | 'FATAL_ACCIDENT'
  | 'RECOVERY_CHIME'
  | 'ALL_CLEAR_JINGLE'
  | 'DEPARTURE_MELODY'
  | 'DOOR_CLOSE'
  | 'RADIO_ROGER_BEEP';

/** 無線・運行ログカテゴリ */
export type RadioCategory =
  | 'EMERGENCY'
  | 'DRIVER'
  | 'CONDUCTOR'
  | 'STATION'
  | 'DISPATCH'
  | 'ATOS'
  | 'WEATHER';

/** シナリオ評価グレード */
export type ScenarioGrade = 'S+' | 'S' | 'A' | 'B' | 'C' | 'D';

/** 発車標表示ステータス */
export type DepartureStatus =
  | 'APPROACHING'
  | 'BOARDING'
  | 'DEPARTING'
  | 'HELD'
  | 'DELAYED'
  | 'ON_TIME'
  | 'CANCELLED';

/** 駅ホーム混雑レベル */
export type CrowdLevel = 'NORMAL' | 'BUSY' | 'CRITICAL' | 'RESTRICTED';

/** 指令要請ミッション種別 */
export type MissionKind =
  | 'INCIDENT_RESPONSE'
  | 'CROWD_RELIEF'
  | 'JUNCTION_CONFLICT'
  | 'WEATHER_SAFETY'
  | 'DELAY_RECOVERY';

/** 指令要請ミッション緊急度 */
export type MissionUrgency = 'NORMAL' | 'HIGH' | 'CRITICAL';

// ============================================================================
// 2. Static Railway Infrastructure & Rolling Stock Definitions
// ============================================================================

/** 駅・信号場マスタ定義 */
export interface StationDef {
  id: string;
  nameJa: string;
  nameEn: string;
  ward: string;
  x: number;
  y: number;
  isMajorHub: boolean;
  isJunction?: boolean;
  isPortal?: boolean;
  numbers: Partial<Record<LineId, string>>;
  canTurnbackLines: LineId[];
  depotIds?: DepotId[];
  hasOvertake?: boolean;
  platformStyle?: string;
}

/** 車両基地・電留線マスタ定義 */
export interface DepotDef {
  id: DepotId;
  nameJa: string;
  stationId: string;
  supportedLines: LineId[];
  capacity: number;
  initialSpareCount: number;
  x: number;
  y: number;
}

/** 駅間線区メタ情報 */
export interface LineSegmentMeta {
  fromStationId: string;
  toStationId: string;
  distanceM: number;
  maxSpeedKmh: number;
  isBridgeWindProne?: boolean;
  bridgeName?: string;
  isTunnel?: boolean;
}

/** 路線マスタ定義 */
export interface LineDef {
  id: LineId;
  nameJa: string;
  shortName: string;
  color: string;
  signalSystem: SignalSystem;
  maxSpeedKmh: number;
  stations: string[];
  segments: LineSegmentMeta[];
  rapidPassStations?: Record<string, string[]>;
  isLoop?: boolean;
  directions: [DirectionId, DirectionId];
  directionLabels: Partial<Record<DirectionId, string>>;
  defaultRollingStockId: string;
  expressRollingStockId?: string;
  northPortalName?: string;
  southPortalName?: string;
}

/** 車両形式・性能マスタ定義 */
export interface RollingStockDef {
  id: string;
  nameJa: string;
  lineIds: LineId[];
  carCount: number;
  lengthM: number;
  maxSpeedKmh: number;
  accelKmhPerSec: number;
  decelKmhPerSec: number;
  serviceDecelKmhPerSec: number;
  emergencyDecelKmhPerSec: number;
  minDwellSec: number;
  standardDwellSec: number;
  liveryPrimary: string;
  liveryAccent?: string;
}

// ============================================================================
// 3. Track Network, Block Sections & Station Interlocking Layouts
// ============================================================================

/** 閉塞区間状態 */
export interface BlockSection {
  id: string;
  corridorId: string;
  lineIds: LineId[];
  fromStationId: string;
  toStationId: string;
  direction: DirectionId;
  orderIndex: number;
  lengthM: number;
  baseSpeedLimitKmh: number;
  tsrSpeedKmh: number | null;
  suspended: boolean;
  signalFailed: boolean;
  occupiedByTrainIds: string[];
  aspect: SignalAspect;
  atcLimitKmh: number;
  nextBlockIds: string[];
  prevBlockIds: string[];
  startProgress: number;
  endProgress: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  isWindProne?: boolean;
}

/** 駅配線図上の番線（ホーム軌道回路）定義・状態 */
export interface PlatformTrack {
  id: string;
  label: string;
  lineIds: LineId[];
  directions: DirectionId[];
  lengthM: number;
  x: number;
  y: number;
  width: number;
  isTurnback: boolean;
  isThroughTrack: boolean;
  isUnderground?: boolean;
  isGroundTerminal?: boolean;
  isDepotLink?: boolean;
  occupiedByTrainId: string | null;
  lockedRouteId: string | null;
  held: boolean;
  faulted: boolean;
  blockId: string;
  allowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
  entryAllowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
  exitAllowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
}

/** 分岐器（転轍機）定義・状態 */
export interface TurnoutDef {
  id: string;
  label: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  branchX: number;
  branchY: number;
  position: 'NORMAL' | 'REVERSE';
  locked: boolean;
  lockedByRouteId: string | null;
  linkedBlockId?: string;
}

/** 駅連動装置管轄の信号機定義・状態 */
export interface StationSignalDef {
  id: string;
  label: string;
  kind: 'HOME' | 'STARTER' | 'SHUNT';
  lineId: LineId;
  direction: DirectionId;
  x: number;
  y: number;
  aspect: SignalAspect;
  heldByDispatcher: boolean;
  linkedPlatformId?: string;
  routeIds: string[];
}

/** 連動進路（場内・出発・入換）定義・鎖錠状態 */
export interface InterlockingRouteDef {
  id: string;
  label: string;
  fromId: string;
  toId: string;
  signalId: string;
  lineIds: LineId[];
  direction: DirectionId;
  blockIds: string[];
  turnoutSettings: Array<{ turnoutId: string; position: 'NORMAL' | 'REVERSE' }>;
  conflictingRouteIds: string[];
  locked: boolean;
  lockedByTrainId: string | null;
  isDiamondCrossing?: boolean;
  crossingGroup?: 'JO' | 'JS';
}

/** 駅配線図トラック描画要素 */
export interface StationLayoutTrack {
  id: string;
  d: string;
  blockId?: string;
  lineId?: LineId;
  isUnderground?: boolean;
  isGround?: boolean;
  label?: string;
}

/** 駅配線図上の基地連絡線要素 */
export interface StationDepotLink {
  depotId: DepotId;
  label: string;
  x: number;
  y: number;
  supportedLines: LineId[];
}

/** 駅配線図注釈ラベル */
export interface StationLayoutAnnotation {
  x: number;
  y: number;
  text: string;
  color?: string;
}

/** 駅単位の詳細連動・配線図データ */
export interface StationLayout {
  stationId: string;
  nameJa: string;
  isMajorHub: boolean;
  viewBoxWidth: number;
  viewBoxHeight: number;
  tracks: StationLayoutTrack[];
  platforms: PlatformTrack[];
  turnouts: TurnoutDef[];
  signals: StationSignalDef[];
  routes: InterlockingRouteDef[];
  depotLinks: StationDepotLink[];
  annotations?: StationLayoutAnnotation[];
}

/** 車両基地の実行時状態 */
export interface DepotRuntimeState {
  def: DepotDef;
  spareCount: number;
  dispatchedCount: number;
  /** 次回臨時出区までのクールダウン残秒数（Upgrade v3） */
  cooldownRemainingSec: number;
}

/** 駅間線区選択キー定義 */
export interface SectionKeyEntry {
  key: string;
  lineId: LineId;
  fromStationId: string;
  toStationId: string;
  label: string;
}

/** 路線網全体のランタイム軌道トポロジ・閉塞・連動状態 */
export interface TrackNetwork {
  blocks: Record<string, BlockSection>;
  blockOrder: string[];
  corridorBlocks: Record<string, string[]>;
  stationLayouts: Record<string, StationLayout>;
  depots: Record<DepotId, DepotRuntimeState>;
  junctionPriority: Record<string, JunctionPriorityMode>;
  sectionKeys: SectionKeyEntry[];
}

// ============================================================================
// 4. Timetable & Live Train State
// ============================================================================

/** 列車停車・通過ダイヤ要素 */
export interface TimetableStop {
  stationId: string;
  arrivalOffsetSec: number;
  departureOffsetSec: number;
  dwellSec: number;
  pass?: boolean;
  preferredPlatformId?: string;
}

/** ダイヤ定義（スジ） */
export interface ScheduledTrain {
  id: string;
  trainNumber: string;
  lineId: LineId;
  direction: DirectionId;
  trainType: TrainType;
  rollingStockId: string;
  departureTimeSec: number;
  routeStations: string[];
  stops: TimetableStop[];
  originName: string;
  destinationName: string;
  startStationIndex?: number;
  startProgressM?: number;
  isExtra?: boolean;
  cancelled?: boolean;
}

/** 走行中・待機中列車のリアルタイム状態 */
export interface TrainState {
  id: string;
  trainNumber: string;
  lineId: LineId;
  direction: DirectionId;
  trainType: TrainType;
  rollingStockId: string;
  carCount: number;
  lengthM: number;
  originName: string;
  destinationName: string;
  routeStations: string[];
  routeStationIndex: number;
  stops: TimetableStop[];
  scheduledDepartureSec: number;
  currentBlockId: string;
  blockProgressM: number;
  occupiedBlockIds: string[];
  speedKmh: number;
  targetSpeedKmh: number;
  maxSpeedKmh: number;
  aspect: SignalAspect;
  atcLimitKmh: number;
  state: TrainRunState;
  currentStationId: string | null;
  nextStationId: string | null;
  assignedPlatformId: string | null;
  dwellRemainingSec: number;
  delaySec: number;
  heldByDispatcher: boolean;
  holdStationId: string | null;
  shortTurnStationId: string | null;
  autoTurnback: boolean;
  yieldForOvertake: boolean;
  isExtra: boolean;
  cautionMode25: boolean;
  faultRemainingSec: number;
  turnbackPending: boolean;
  mapX: number;
  mapY: number;
  headingRad: number;
  distanceTraveledM: number;
  /** 駅間停止継続秒数（Upgrade v4：駅間缶詰検知用） */
  betweenStationStoppedSec?: number;
  /** 臨時特発の出区元車両基地（Phase 1：予備編成循環復帰用） */
  sourceDepotId?: DepotId | null;
}

// ============================================================================
// 5. Incidents & Weather
// ============================================================================

/** 発生中の輸送障害・異常事態状態 */
export interface IncidentState {
  id: string;
  type: IncidentType;
  severity: IncidentSeverity;
  title: string;
  description: string;
  lineId: LineId | null;
  stationId: string | null;
  toStationId: string | null;
  trainId: string | null;
  blockIds: string[];
  tsrSpeedKmh: number | null;
  suspendsTrack: boolean;
  startedAtSec: number;
  durationSec: number;
  remainingSec: number;
  resolved: boolean;
  active: boolean;
  protectionRadioActive: boolean;
  /** 運転再開前の安全確認完了が必須か（Upgrade v4） */
  requiresSafetyClearance?: boolean;
  /** 現場安全確認完了フラグ（Upgrade v4） */
  safetyCleared?: boolean;
}

/** 重大保安違反（一発アウト事故）情報（Upgrade v4） */
export interface FatalSafetyViolation {
  code:
    | 'PREMATURE_RESUME_OBSTRUCTION'
    | 'PREMATURE_DEPARTURE_MEDICAL'
    | 'PROTECTION_RADIO_VIOLATION'
    | 'HIGH_WIND_TSR_VIOLATION';
  title: string;
  detail: string;
  incidentId?: string;
  stationId?: string | null;
  lineId?: LineId | null;
}

/** 降水エコーセル */
export interface RainCell {
  id: string;
  x: number;
  y: number;
  radius: number;
  intensityMmH: number;
  vx: number;
  vy: number;
}

/** 強風規制エリア（橋梁・高架区間） */
export interface WindZone {
  id: string;
  label: string;
  x: number;
  y: number;
  radius: number;
  windSpeedMs: number;
  affectedLineIds: LineId[];
  affectedStationPairs: Array<[string, string]>;
}

/** 気象・時間帯環境状態 */
export interface WeatherState {
  condition: WeatherCondition;
  precipitationMmH: number;
  windSpeedMs: number;
  rainCells: RainCell[];
  windZones: WindZone[];
  timeOfDayPhase: TimeOfDayPhase;
  lightingOverride: LightingOverride;
}

// ============================================================================
// 6. Dispatch Commands, Results, Radio Logs & Departure Boards
// ============================================================================

/** 指令コマンド（主要9種＋手動連動制御・優先制御） */
export type DispatchCommand =
  | { type: 'HOLD_TRAIN'; trainId: string }
  | { type: 'RESUME_TRAIN'; trainId: string; caution25?: boolean }
  | {
      type: 'HOLD_STATION';
      stationId: string;
      lineId?: LineId;
      direction?: DirectionId;
    }
  | {
      type: 'RESUME_STATION';
      stationId: string;
      lineId?: LineId;
      direction?: DirectionId;
      caution25?: boolean;
    }
  | {
      type: 'SUSPEND_SECTION';
      lineId: LineId;
      fromStationId: string;
      toStationId: string;
      direction?: DirectionId;
      reason?: string;
    }
  | {
      type: 'RESUME_SECTION';
      lineId: LineId;
      fromStationId: string;
      toStationId: string;
      direction?: DirectionId;
      caution25?: boolean;
    }
  | {
      type: 'SET_TSR';
      lineId: LineId;
      fromStationId: string;
      toStationId: string;
      direction?: DirectionId;
      speedKmh: number | null;
      reason?: string;
    }
  | { type: 'SHORT_TURN'; trainId: string; turnStationId: string; autoTurnback?: boolean }
  | {
      type: 'CHANGE_PLATFORM';
      trainId: string;
      stationId: string;
      platformId: string;
    }
  | { type: 'SET_OVERTAKE'; trainId: string; enabled: boolean }
  | {
      type: 'DISPATCH_EXTRA';
      depotId: DepotId;
      lineId: LineId;
      direction: DirectionId;
      trainType?: TrainType;
      destinationName?: string;
    }
  | { type: 'CANCEL_TRAIN'; trainId: string; reason?: string }
  | { type: 'SET_THROUGH_SERVICE'; key: ThroughServiceKey; active: boolean }
  | {
      type: 'MANUAL_SET_ROUTE';
      stationId: string;
      routeId: string;
      trainId?: string | null;
    }
  | {
      type: 'MANUAL_RELEASE_ROUTE';
      stationId: string;
      routeId: string;
    }
  | {
      type: 'MANUAL_TOGGLE_SIGNAL_HOLD';
      stationId: string;
      signalId: string;
      held: boolean;
    }
  | {
      type: 'SET_JUNCTION_PRIORITY';
      stationId: string;
      mode: JunctionPriorityMode;
    };

/** 指令実行結果 */
export interface DispatchResult {
  ok: boolean;
  code: string;
  message: string;
  soundCue: AudioEvent;
}

/** 無線・指令・ATOS通知ログ項目 */
export interface RadioLogEntry {
  id: string;
  simTimeSec: number;
  timestampStr: string;
  category: RadioCategory;
  lineId: LineId | null;
  stationId: string | null;
  trainNumber: string | null;
  text: string;
  /** 表示トーン（Phase 1：感謝・回復ログの視覚強調） */
  tone?: 'NORMAL' | 'POSITIVE' | 'CRITICAL';
}

/** 安全操作ガードレベル（Phase 1：3段階セーフティ） */
export type SafetyGuardLevel = 'APPRENTICE' | 'STANDARD' | 'EXPERT';

/** 回復・解除時に盤面を走るウェーブ演出イベント（Phase 1） */
export interface RecoveryWaveEvent {
  id: string;
  x: number;
  y: number;
  color: string;
  label?: string;
  createdAtSimSec: number;
  durationRealSec: number;
}

/** 駅発車標エントリ */
export interface StationDepartureEntry {
  platformId: string;
  platformLabel: string;
  lineId: LineId;
  trainId: string;
  trainNumber: string;
  trainType: TrainType;
  destinationName: string;
  scheduledTimeStr: string;
  delayMin: number;
  carCount: number;
  status: DepartureStatus;
}

// ============================================================================
// 6.5 Upgrade v2: Crowd Gauges, Dispatch Missions, Popups & Speech Queue
// ============================================================================

/** 駅ホーム混雑状況 */
export interface StationCrowdState {
  stationId: string;
  waitingPassengers: number;
  capacity: number;
  crowdPct: number;
  level: CrowdLevel;
  entryRestricted: boolean;
  lastServedSimTimeSec: number;
  peakCrowdPct: number;
}

/** 指令要請ミッション選択肢 */
export interface MissionChoice {
  id: string;
  label: string;
  tag: string;
  description: string;
  isManualMode?: boolean;
  commands: DispatchCommand[];
  rewardScore: number;
  trustDelta: number;
  crowdReliefPct?: number;
}

/** 手動対応ミッションの個別チェックリスト工程（Upgrade v3） */
export interface ManualMissionStep {
  id: string;
  label: string;
  commandTypes: Array<DispatchCommand['type']>;
  targetStationId?: string;
  targetToStationId?: string;
  targetLineId?: LineId;
  targetDirection?: DirectionId;
  requireCaution25?: boolean;
  tsrMode?: 'SET' | 'CLEAR';
  throughServiceKey?: ThroughServiceKey;
  throughServiceActive?: boolean;
  junctionPriorityModes?: JunctionPriorityMode[];
  focusStationId?: string;
  completed: boolean;
}

/** シナリオ内スクリプトミッション定義 */
export interface ScriptedMissionDef {
  triggerOffsetSec: number;
  kind: MissionKind;
  urgency: MissionUrgency;
  title: string;
  requester: string;
  situationSummary: string;
  speechText: string;
  assistantHint: string;
  lineId: LineId | null;
  stationId: string;
  timeLimitSec: number;
  choices: MissionChoice[];
  manualMatchCommands?: Array<DispatchCommand['type']>;
  manualSteps?: ManualMissionStep[];
}

/** 2段階決着ミッション（Stage 2 現場効果検証）目標種別（Phase 2） */
export type SettlementGoalKind =
  | 'EXTRA_ARRIVAL'
  | 'CROWD_DROP'
  | 'FLOW_RECOVERY'
  | 'CONTAINMENT';

/** 2段階決着ミッションの現場効果検証状態（Phase 2） */
export interface MissionSettlement {
  goalKind: SettlementGoalKind;
  goalLabel: string;
  status: 'VERIFYING' | 'ACHIEVED' | 'PARTIAL';
  startedAtSec: number;
  durationSec: number;
  remainingSec: number;
  progressPct: number;
  currentValueLabel: string;
  bonusScore: number;
  bonusTrust: number;
  baselineCrowdPct?: number;
  targetCrowdPct?: number;
  baselineTrainPassCount?: number;
  targetTrainPassCount?: number;
  baselineSafetyViolations?: number;
  completedAtSec?: number;
  resultSummary?: string;
}

/** 実行中・履歴の指令要請ミッション */
export interface DispatchMission {
  id: string;
  kind: MissionKind;
  urgency: MissionUrgency;
  title: string;
  requester: string;
  situationSummary: string;
  speechText: string;
  assistantHint: string;
  lineId: LineId | null;
  stationId: string;
  createdAtSec: number;
  timeLimitSec: number;
  remainingSec: number;
  status: 'ACTIVE' | 'MANUAL_TRACKING' | 'RESOLVED' | 'EXPIRED';
  selectedChoiceId: string | null;
  choices: MissionChoice[];
  manualMatchCommands?: Array<DispatchCommand['type']>;
  manualSteps?: ManualMissionStep[];
  outcomeText?: string;
  settlement?: MissionSettlement;
}

/** マップ上スコア・信頼度ポップアップ表示イベント */
export interface ScorePopupEvent {
  id: string;
  x: number;
  y: number;
  text: string;
  tone: 'GOOD' | 'WARN' | 'BAD';
  createdAtSimSec: number;
  durationRealSec: number;
}

/** Web Speech API 無線音声読み上げキュー項目 */
export interface SpeechQueueItem {
  id: string;
  category: RadioCategory | 'MISSION';
  priority: 'NORMAL' | 'HIGH' | 'EMERGENCY';
  speakerRole: 'EMERGENCY' | 'STATION' | 'DRIVER' | 'CONDUCTOR' | 'ATOS' | 'DISPATCH';
  text: string;
  simTimeSec: number;
}

// ============================================================================
// 7. Scenarios, KPIs, Render Frame & UI Snapshots
// ============================================================================

/** シナリオ内スクリプト障害定義 */
export interface ScriptedIncidentDef {
  triggerOffsetSec: number;
  type: IncidentType;
  severity: IncidentSeverity;
  title: string;
  description: string;
  lineId: LineId | null;
  stationId: string | null;
  toStationId?: string;
  direction?: DirectionId;
  durationSec: number;
  tsrSpeedKmh?: number | null;
  suspendsTrack?: boolean;
  radioMessages: Array<{
    delayOffsetSec: number;
    category: RadioCategory;
    text: string;
  }>;
}

/** シナリオ評価基準しきい値 */
export interface ScenarioGradeThreshold {
  minScore: number;
  minOnTimePct: number;
  maxAvgDelayMin: number;
  minScorePoints?: number;
  maxPeakCrowdPct?: number;
  maxExpiredMissions?: number;
  maxEntryRestrictions?: number;
}

/** シナリオ自己ベスト記録（Upgrade v3） */
export interface ScenarioBestRecord {
  scenarioId: string;
  bestGrade: ScenarioGrade;
  bestScorePoints: number;
  bestReliability: number;
  updatedAtIso: string;
}

/** シナリオ定義 */
export interface ScenarioDef {
  id: string;
  code: string;
  difficulty: '初級' | '中級' | '上級' | '特級';
  title: string;
  subtitle: string;
  description: string;
  period: TimePeriod;
  startTimeSec: number;
  durationSec: number;
  initialWeather: WeatherCondition;
  initialWindMs: number;
  initialPrecipitationMmH: number;
  scriptedIncidents: ScriptedIncidentDef[];
  focusLineIds: LineId[];
  focusStationId: string;
  objectives: string[];
  gradeThresholds: Record<ScenarioGrade, ScenarioGradeThreshold>;
  /** 推奨進行倍率（Upgrade v2） */
  recommendedSpeed?: number;
  /** 対象有効路線リスト（将来のキャリアモード拡張フック） */
  activeLineIds?: LineId[];
  /** キャリアステージ番号（将来のキャリアモード拡張フック） */
  careerStage?: number;
  /** シナリオ内スクリプト指令要請ミッション（Upgrade v2） */
  scriptedMissions?: ScriptedMissionDef[];
  /** デイリーシフト識別子（Phase 3） */
  isDaily?: boolean;
  dailyDateKey?: string;
  dailyModifierLabel?: string;
  /** 推奨キャリア階級（表示のみ・ロックしない・Phase 3） */
  recommendedRankId?: CareerRankId;
}

/** シナリオ終了時リザルト */
export interface ScenarioResult {
  scenarioId: string;
  grade: ScenarioGrade;
  score: number;
  onTimeRatePct: number;
  avgDelayMin: number;
  completedTrains: number;
  cancelledTrains: number;
  safetyViolations: number;
  incidentsResolved: number;
  summaryText: string;
  failed: boolean;
  scorePoints: number;
  maxCombo: number;
  missionsResolved: number;
  missionsTotal: number;
  entryRestrictionCount: number;
  peakCrowdPct: number;
  /** 一発アウト重大保安事故の原因情報（Upgrade v4） */
  fatalViolation?: FatalSafetyViolation | null;
  /** シフト因果タイムライン・振り返りレポート（Phase 2） */
  causalReport?: ShiftCausalReport;
  /** シフト種別・ランダム障害・エンドレス統計（Phase 3） */
  shiftKind?: ShiftKind;
  elapsedSec?: number;
  endlessThreatLevel?: number;
  dailyDateKey?: string;
  randomFrequencyUsed?: RandomIncidentFrequency;
  randomIncidentsTriggered?: number;
}

/** 運行推移タイムラインサンプル（Phase 2） */
export interface ShiftTimelineSample {
  simTimeSec: number;
  timestampStr: string;
  onTimeRatePct: number;
  avgDelayMin: number;
  trustScore: number;
  peakActiveCrowdPct: number;
  activeIncidentCount: number;
  scorePoints: number;
}

/** 因果イベント種別（Phase 2） */
export type ShiftCausalEventKind =
  | 'INCIDENT_START'
  | 'INCIDENT_CLEAR'
  | 'DISPATCH_KEY'
  | 'MISSION_RESOLVED'
  | 'MISSION_EXPIRED'
  | 'SETTLEMENT_ACHIEVED'
  | 'ENTRY_RESTRICTION'
  | 'RESTRICTION_CLEAR'
  | 'FATAL_VIOLATION';

/** 因果タイムラインイベント（Phase 2） */
export interface ShiftCausalEvent {
  id: string;
  simTimeSec: number;
  timestampStr: string;
  kind: ShiftCausalEventKind;
  tone: 'INFO' | 'GOOD' | 'WARN' | 'BAD';
  title: string;
  detail: string;
  lineId?: LineId | null;
  stationId?: string | null;
  impactTag?: string;
}

/** シフト因果タイムライン＆診断レポート（Phase 2） */
export interface ShiftCausalReport {
  samples: ShiftTimelineSample[];
  events: ShiftCausalEvent[];
  turningPoints: string[];
  nextRunTips: string[];
  settlementsAchieved: number;
  settlementsTotal: number;
}

/** 1路線ミニダイヤ図 座標点（Phase 2） */
export interface DiagramPoint {
  simTimeSec: number;
  posIdx: number;
  held?: boolean;
  delayed?: boolean;
}

/** 1路線ミニダイヤ図 列車スジ（Phase 2） */
export interface DiagramTrainTrack {
  trainId: string;
  trainNumber: string;
  lineId: LineId;
  direction: DirectionId;
  trainType: TrainType;
  delayMin: number;
  state: TrainRunState;
  isExtra: boolean;
  shortTurnStationId: string | null;
  yieldForOvertake: boolean;
  currentPosIdx: number;
  history: DiagramPoint[];
  projected: DiagramPoint[];
}

/** 1路線ミニダイヤ図 障害帯（Phase 2） */
export interface DiagramIncidentBand {
  incidentId: string;
  title: string;
  fromPosIdx: number;
  toPosIdx: number;
  startSec: number;
  endSec: number;
  severity: IncidentSeverity;
  protectionRadio: boolean;
}

/** 1路線ミニダイヤ図 団子運転予測マーカー（Phase 2） */
export interface DiagramBunchingAlert {
  stationId: string;
  posIdx: number;
  simTimeSec: number;
  direction: DirectionId;
  trainNumbers: [string, string];
  headwaySec: number;
}

/** 1路線ミニダイヤ図スナップショット（Phase 2） */
export interface LineDiagramSnapshot {
  lineId: LineId;
  isLoop: boolean;
  simTimeSec: number;
  windowStartSec: number;
  windowEndSec: number;
  stationIds: string[];
  tracks: DiagramTrainTrack[];
  incidentBands: DiagramIncidentBand[];
  bunchingAlerts: DiagramBunchingAlert[];
  stationCrowds: Record<string, StationCrowdState>;
  stationHeld: Record<string, boolean>;
}

/** 運行KPI集計スナップショット */
export interface KpiSnapshot {
  onTimeRatePct: number;
  avgDelayMin: number;
  activeTrains: number;
  delayedTrains: number;
  heldTrains: number;
  faultedTrains: number;
  completedTrains: number;
  cancelledTrains: number;
  safetyViolations: number;
  reliabilityScore: number;
  activeIncidents: number;
  scorePoints: number;
  combo: number;
  maxCombo: number;
  trustScore: number;
  missionsResolved: number;
  missionsExpired: number;
  crowdedStations: number;
  entryRestrictedStations: number;
  /** 混雑によるドア再開閉の累計回数（Upgrade v4） */
  doorReopenCount?: number;
  /** 2段階決着ミッション 現場効果検証達成数（Phase 2） */
  settlementsAchieved?: number;
  /** 2段階決着ミッション 現場効果検証総数（Phase 2） */
  settlementsTotal?: number;
}

/** 路線別サマリー */
export interface LineSummary {
  lineId: LineId;
  activeCount: number;
  delayedCount: number;
  heldCount: number;
  faultedCount: number;
  avgDelayMin: number;
  suspendedSections: number;
}

/** Canvas 60fps 描画専用フレーム（React再レンダー非経由） */
export interface LiveRenderFrame {
  simTimeSec: number;
  timeOfDayPhase: TimeOfDayPhase;
  weather: WeatherState;
  trains: TrainState[];
  blocks: Record<string, BlockSection>;
  incidents: IncidentState[];
  throughServices: Record<ThroughServiceKey, boolean>;
  stationHeld: Record<string, boolean>;
  /** 路線×方向スコープ付き駅抑止状態（キー形式: "${stationId}:${lineId}:${direction}"） */
  scopedStationHolds: Record<string, boolean>;
  stationCrowds: Record<string, StationCrowdState>;
  scorePopups: ScorePopupEvent[];
  activeMissions: DispatchMission[];
  recoveryWaves?: RecoveryWaveEvent[];
}

/** スナップショット内車両基地ビュー */
export interface DepotSnapshotEntry {
  id: DepotId;
  nameJa: string;
  stationId: string;
  supportedLines: LineId[];
  spareCount: number;
  dispatchedCount: number;
  /** 次回臨時出区までのクールダウン残秒数（Upgrade v3） */
  cooldownRemainingSec: number;
  /** 帰庫・再整備中の予備編成数（Phase 1） */
  returningCount?: number;
  /** 最短の予備編成復帰までの残秒数（Phase 1） */
  nextSpareReturnSec?: number | null;
}

/** React UI層向け低頻度スナップショット */
export interface SimulationSnapshot {
  mode: 'SCENARIO' | 'FREE' | 'ENDLESS';
  shiftKind?: ShiftKind;
  scenario: ScenarioDef | null;
  scenarioCompleted: boolean;
  scenarioResult: ScenarioResult | null;
  simTimeSec: number;
  timestampStr: string;
  paused: boolean;
  speedMultiplier: number;
  weather: WeatherState;
  kpi: KpiSnapshot;
  lineSummaries: LineSummary[];
  trains: TrainState[];
  incidents: IncidentState[];
  throughServices: Record<ThroughServiceKey, boolean>;
  stationHeld: Record<string, boolean>;
  /** 路線×方向スコープ付き駅抑止状態（キー形式: "${stationId}:${lineId}:${direction}"） */
  scopedStationHolds: Record<string, boolean>;
  depots: DepotSnapshotEntry[];
  junctionPriority: Record<string, JunctionPriorityMode>;
  stationLayouts: Record<string, StationLayout>;
  blocks: Record<string, BlockSection>;
  radioLogs: RadioLogEntry[];
  activeAlertText: string | null;
  stationCrowds: Record<string, StationCrowdState>;
  missions: DispatchMission[];
  scorePopups: ScorePopupEvent[];
  recoveryWaves?: RecoveryWaveEvent[];
  crowdGuidanceRemaining?: number;
  crowdGuidanceCooldownSec?: number;
  assistantAdvice: string | null;
  gameOver: boolean;
  /** 一発アウト重大保安事故の原因情報（Upgrade v4） */
  fatalViolation?: FatalSafetyViolation | null;
  /** ランダム障害ジェネレータ状態（Phase 3） */
  randomIncidents?: RandomIncidentStatus;
  /** エンドレスシフト進行状況（Phase 3） */
  endless?: EndlessStatus | null;
}

/** シフト種別（Phase 3） */
export type ShiftKind = 'SCENARIO' | 'DAILY' | 'ENDLESS' | 'FREE';

/** ランダム障害発生頻度（Phase 3） */
export type RandomIncidentFrequency = 'OFF' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CHAOS';

/** ランダム障害影響度合い（Phase 3） */
export type RandomIncidentImpact = 'MINOR' | 'MODERATE' | 'SEVERE' | 'MIXED';

/** ランダム障害設定（Phase 3） */
export interface RandomIncidentConfig {
  frequency: RandomIncidentFrequency;
  impact: RandomIncidentImpact;
  lineScope: 'ALL' | LineId;
  seed?: number;
}

/** ランダム障害ランタイム状態（Phase 3） */
export interface RandomIncidentStatus {
  config: RandomIncidentConfig;
  nextInSec: number | null;
  triggeredCount: number;
  lastTriggeredTitle: string | null;
}

/** エンドレスシフト起動設定（Phase 3） */
export interface EndlessConfig {
  period: TimePeriod;
  weather: WeatherCondition;
  windSpeedMs: number;
  lightingOverride: LightingOverride;
  randomIncidents: RandomIncidentConfig;
}

/** エンドレスシフト進行状態（Phase 3） */
export interface EndlessStatus {
  active: boolean;
  elapsedSec: number;
  threatLevel: number;
  incidentsResolved: number;
}

/** キャリア階級ID（Phase 3） */
export type CareerRankId =
  | 'TRAINEE'
  | 'ASSISTANT'
  | 'DISPATCHER'
  | 'SENIOR'
  | 'CHIEF'
  | 'DIRECTOR';

/** キャリア階級定義（Phase 3） */
export interface CareerRankDef {
  id: CareerRankId;
  titleJa: string;
  shortLabel: string;
  minXp: number;
  description: string;
  badgeColor: string;
}

/** 表彰メダル定義（Phase 3） */
export interface CareerMedalDef {
  id: string;
  titleJa: string;
  shortLabel: string;
  description: string;
  tone: 'emerald' | 'amber' | 'sky';
}

/** キャリア勤務履歴エントリ（Phase 3） */
export interface CareerHistoryEntry {
  id: string;
  playedAtIso: string;
  shiftKind: ShiftKind;
  scenarioId: string;
  title: string;
  grade: ScenarioGrade;
  scorePoints: number;
  xpEarned: number;
  failed: boolean;
  elapsedSec: number;
  threatLevel?: number;
  randomFrequency?: RandomIncidentFrequency;
}

/** 永続キャリアプロファイル（Phase 3） */
export interface CareerProfile {
  version: 1;
  xp: number;
  totalShifts: number;
  totalCompleted: number;
  totalScorePoints: number;
  totalIncidentsResolved: number;
  totalSettlementsAchieved: number;
  scenarioBests: Record<string, ScenarioBestRecord>;
  dailyBests: Record<string, ScenarioBestRecord>;
  endlessBestSec: number;
  endlessBestScore: number;
  endlessBestThreatLevel: number;
  unlockedMedalIds: string[];
  recentHistory: CareerHistoryEntry[];
}

/** シフト終了時キャリア査定結果（Phase 3） */
export interface CareerShiftOutcome {
  xpEarned: number;
  xpBreakdown: Array<{ label: string; xp: number }>;
  previousXp: number;
  newXp: number;
  previousRank: CareerRankDef;
  newRank: CareerRankDef;
  promoted: boolean;
  newlyUnlockedMedals: CareerMedalDef[];
  isNewBest: boolean;
}

/** フリーモード初期設定 */
export interface FreeModeConfig {
  period: TimePeriod;
  weather: WeatherCondition;
  windSpeedMs: number;
  lightingOverride: LightingOverride;
  /** ランダム障害設定（任意・Phase 3） */
  randomIncidents?: RandomIncidentConfig;
}

/** フリーモード手動障害発生入力 */
export interface ManualIncidentInput {
  type: IncidentType;
  lineId: LineId;
  stationId: string;
  toStationId?: string;
  durationSec?: number;
  tsrSpeedKmh?: number | null;
  severityOverride?: IncidentSeverity;
  suspendsTrackOverride?: boolean;
  activatesProtectionRadioOverride?: boolean;
  titleOverride?: string;
  descriptionOverride?: string;
}

/** 画面上の選択対象状態 */
export type SelectionState =
  | { kind: 'NONE' }
  | { kind: 'TRAIN'; trainId: string }
  | { kind: 'STATION'; stationId: string }
  | {
      kind: 'SECTION';
      sectionKey: string;
      lineId: LineId;
      fromStationId: string;
      toStationId: string;
    };
