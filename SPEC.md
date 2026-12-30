# TOKYO ATOS-23 仕様書（SPEC.md）

東京23区 JR在来線 総合運行管理シミュレータ（TOKYO ATOS-23）の正式マスター仕様書。  
本プロジェクトは外部CDN・画像・フォント・音声URLを一切使用せず、React 19 + TypeScript（strict）+ Vite 6 + Vitest により完全ローカル動作する高密度リアルタイム運行管理シミュレータである。

---

## 1. 対象路線（全11路線）

| `LineId` | 路線名 | 略称 | カラー | 保安装置 | 最高速度 | 運転形態・方向 |
| --- | --- | --- | --- | --- | --- | --- |
| `JY` | 山手線 | 山手 | `#9ACD32` | D-ATC | 90 km/h | 環状 (`CW`: 外回り / `CCW`: 内回り) |
| `JK` | 京浜東北線 | 京浜東北 | `#00B2E5` | D-ATC | 95 km/h | 南北縦貫 (`UP`: 大宮方面 / `DOWN`: 大船方面) |
| `JC` | 中央線快速 | 中央快速 | `#F15A22` | ATS-P | 100 km/h | 東西幹線 (`UP`: 東京方面 / `DOWN`: 高尾方面) |
| `JB` | 中央・総武線各駅停車 | 総武各駅 | `#FFD400` | ATS-P | 95 km/h | 東西緩行 (`UP`: 三鷹方面 / `DOWN`: 千葉方面) |
| `JO` | 横須賀・総武快速線 | 横須賀総武 | `#0070C0` | ATS-P | 120 km/h | 地下直通 (`UP`: 千葉方面 / `DOWN`: 横須賀方面) |
| `JT` | 東海道線（上野東京ライン） | 上野東京 | `#F68B1E` | ATS-P | 120 km/h | 南北中距離 (`UP`: 大宮方面 / `DOWN`: 熱海方面) |
| `JJ` | 常磐線快速 | 常磐快速 | `#00B261` | ATS-P | 120 km/h | 北東幹線 (`UP`: 品川方面 / `DOWN`: 取手方面) |
| `JL` | 常磐線各駅停車 | 常磐各駅 | `#888888` | CS-ATC | 90 km/h | 北東緩行 (`UP`: 代々木上原方面 / `DOWN`: 取手方面) |
| `JA` | 埼京線 | 埼京 | `#00AC9A` | ATS-P（実路線ATACS区間含む） | 100 km/h | 山手貨物線 (`UP`: 大崎方面 / `DOWN`: 大宮方面) |
| `JS` | 湘南新宿ライン | 湘南新宿 | `#E21F26` | ATS-P | 120 km/h | 貨物線南北直通 (`UP`: 大宮方面 / `DOWN`: 横浜方面) |
| `JE` | 京葉線 | 京葉 | `#C9242F` | ATS-P | 100 km/h | 湾岸線 (`UP`: 東京方面 / `DOWN`: 蘇我方面) |

---

## 2. Canonical ID 一覧（全77駅 + 1信号場）

東京23区内に位置するJR東日本在来線の物理駅 **77駅** および蛇窪信号場 **1箇所**（合計78ノード）をCanonical IDで一意に識別する。

### 2.1 JY 山手線（30駅）
1. `osaki`（大崎）
2. `gotanda`（五反田）
3. `meguro`（目黒）
4. `ebisu`（恵比寿）
5. `shibuya`（渋谷）
6. `harajuku`（原宿）
7. `yoyogi`（代々木）
8. `shinjuku`（新宿）
9. `shin-okubo`（新大久保）
10. `takadanobaba`（高田馬場）
11. `mejiro`（目白）
12. `ikebukuro`（池袋）
13. `otsuka`（大塚）
14. `sugamo`（巣鴨）
15. `komagome`（駒込）
16. `tabata`（田端）
17. `nishi-nippori`（西日暮里）
18. `nippori`（日暮里）
19. `uguisudani`（鶯谷）
20. `ueno`（上野）
21. `okachimachi`（御徒町）
22. `akihabara`（秋葉原）
23. `kanda`（神田）
24. `tokyo`（東京）
25. `yurakucho`（有楽町）
26. `shimbashi`（新橋）
27. `hamamatsucho`（浜松町）
28. `tamachi`（田町）
29. `takanawa-gateway`（高輪ゲートウェイ）
30. `shinagawa`（品川）

### 2.2 JK+ 京浜東北線追加駅（7駅）
31. `akabane`（赤羽）
32. `higashi-jujo`（東十条）
33. `oji`（王子）
34. `kami-nakazato`（上中里）
35. `oimachi`（大井町）
36. `omori`（大森）
37. `kamata`（蒲田）

### 2.3 JC/JB+ 中央・総武線追加駅（21駅）
38. `nishi-ogikubo`（西荻窪）
39. `ogikubo`（荻窪）
40. `asagaya`（阿佐ケ谷）
41. `koenji`（高円寺）
42. `nakano`（中野）
43. `higashi-nakano`（東中野）
44. `okubo`（大久保）
45. `sendagaya`（千駄ケ谷）
46. `shinanomachi`（信濃町）
47. `yotsuya`（四ツ谷）
48. `ichigaya`（市ケ谷）
49. `iidabashi`（飯田橋）
50. `suidobashi`（水道橋）
51. `ochanomizu`（御茶ノ水）
52. `asakusabashi`（浅草橋）
53. `ryogoku`（両国）
54. `kinshicho`（錦糸町）
55. `kameido`（亀戸）
56. `hirai`（平井）
57. `shin-koiwa`（新小岩）
58. `koiwa`（小岩）

### 2.4 JO+ 横須賀・総武快速線追加駅（3駅）
59. `shin-nihombashi`（新日本橋）
60. `bakurocho`（馬喰町）
61. `nishi-oi`（西大井）

### 2.5 JT+ 東海道線（上野東京ライン）追加駅（1駅）
62. `oku`（尾久）

### 2.6 JJ+ 常磐線快速追加駅（3駅）
63. `mikawashima`（三河島）
64. `minami-senju`（南千住）
65. `kita-senju`（北千住）

### 2.7 JL+ 常磐線各駅停車追加駅（3駅）
66. `ayase`（綾瀬）
67. `kameari`（亀有）
68. `kanamachi`（金町）

### 2.8 JA+ 埼京線追加駅（4駅）
69. `ukima-funado`（浮間舟渡）
70. `kita-akabane`（北赤羽）
71. `jujo`（十条）
72. `itabashi`（板橋）

### 2.9 JE+ 京葉線追加駅（5駅）
73. `hatchobori`（八丁堀）
74. `etchujima`（越中島）
75. `shiomi`（潮見）
76. `shin-kiba`（新木場）
77. `kasai-rinkai-koen`（葛西臨海公園）

### 2.10 信号場（1箇所）
- `hebikubo-jn`（蛇窪信号場）：品川区所在。`JO`（横須賀線）と `JS`（湘南新宿ライン／大崎支線）の平面交差・合流点。優先制御モード（`FIFO` / `JO_PRIORITY` / `JS_PRIORITY`）で競合進路を裁く重要ボトルネック。

---

## 3. 主要連動拠点（15拠点）

駅詳細配線図（SVGインターロッキング盤）で手動進路設定・番線鎖錠・信号抑止・分岐器操作が可能な主要拠点。

1. `tokyo`（東京）— JY/JK/JC/JT/JJ地上ホーム + JO/JE地下ホームの多層配線
2. `shinjuku`（新宿）— JY/JC/JB/JA/JSの大規模ターミナル
3. `shinagawa`（品川）— JY/JK/JT/JJ/JOの南部ターミナル
4. `ueno`（上野）— JY/JK/JT/JJの北部ターミナル（地平・高架）
5. `ikebukuro`（池袋）— JY/JA/JSの北西拠点（池袋電留線連絡）
6. `osaki`（大崎）— JY/JA/JSの南部ジャンクション（東京総合車両センター連絡）
7. `akabane`（赤羽）— JK/JT/JA/JSの北端ハブ
8. `ochanomizu`（御茶ノ水）— JC/JB方向別複々線・渡り線拠点
9. `nakano`（中野）— JC/JB緩急接続・中野電車区連絡
10. `kinshicho`（錦糸町）— JB/JO接続・錦糸町電留線連絡
11. `higashi-jujo`（東十条）— JK折り返し中線拠点
12. `kamata`（蒲田）— JK折り返し・蒲田電車区連絡
13. `oku`（尾久）— JT・尾久車両センター連絡
14. `shin-kiba`（新木場）— JE湾岸拠点・折り返し設備
15. `hebikubo-jn`（蛇窪信号場）— JO/JS平面交差ダイヤモンドクロッシング

---

## 4. 車両基地・電留線（8拠点）

臨時列車出区（`DISPATCH_EXTRA`）の供給元となる基地・電留線。

| `DepotId` | 基地名称 | 接続駅 | 主な対応路線 |
| --- | --- | --- | --- |
| `depot-osaki` | 東京総合車両センター（大崎） | `osaki` | `JY`, `JA`, `JS` |
| `depot-oku` | 尾久車両センター | `oku` | `JT`, `JS` |
| `depot-nakano` | 中野電車区 | `nakano` | `JC`, `JB` |
| `depot-kamata` | 大田運輸区（蒲田電留線） | `kamata` | `JK` |
| `depot-kinshicho` | 錦糸町電留線 | `kinshicho` | `JO`, `JB` |
| `depot-tamachi` | 田町車両センター（高輪電留） | `tamachi` / `shinagawa` | `JT`, `JY`, `JK` |
| `depot-itabashi` | 板橋電留線 | `itabashi` | `JA` |
| `depot-ikebukuro` | 池袋電留線 | `ikebukuro` | `JY`, `JA`, `JS` |

---

## 5. 23区境界ポータル（12境界）

都外方面との列車流入・流出を管理する境界ポータル。

| # | 境界駅ID | 路線 | 方面名称 |
| --- | --- | --- | --- |
| 1 | `akabane` | `JK` | 北側：川口・大宮方面 |
| 2 | `akabane` / `oku` | `JT` / `JS` | 北側：浦和・大宮・宇都宮・高崎方面 |
| 3 | `ukima-funado` | `JA` | 北側：戸田公園・武蔵浦和・大宮・川越方面 |
| 4 | `kita-senju` | `JJ` | 北東側：松戸・柏・取手方面 |
| 5 | `kanamachi` | `JL` | 北東側：松戸・柏・我孫子・取手方面 |
| 6 | `koiwa` | `JB` | 東側：市川・船橋・千葉方面 |
| 7 | `shin-koiwa` | `JO` | 東側：市川・船橋・千葉・成田空港方面 |
| 8 | `kasai-rinkai-koen` | `JE` | 東側：舞浜・新浦安・海浜幕張・蘇我方面 |
| 9 | `kamata` | `JK` | 南側：川崎・横浜・桜木町・大船方面 |
| 10 | `shinagawa` | `JT` | 南側：川崎・横浜・小田原・熱海方面 |
| 11 | `nishi-oi` | `JO` / `JS` | 南西側：武蔵小杉・横浜・逗子・横須賀方面 |
| 12 | `nishi-ogikubo` | `JC` / `JB` | 西側：吉祥寺・三鷹・立川・高尾方面 |

---

## 6. 保安装置・信号現示仕様

列車追従および速度制御は閉塞区間（`BlockSection`）と駅連動進路鎖錠（`InterlockingRouteDef`）に基づき計算する。

| 現示 | 意味 | 制限速度の目安（ATS-P） | D-ATC / CS-ATC 表現 |
| --- | --- | --- | --- |
| `R` | 停止（赤） | 0 km/h（手前停止・防護無線発報時は25km/h注意運転可） | 0パターン停止 |
| `YY` | 警戒（黄・黄） | 25 km/h | 25 km/h パターン |
| `Y` | 注意（黄） | 45 km/h | 45〜55 km/h パターン |
| `YG` | 減速（黄・緑） | 75 km/h | 75〜90 km/h パターン |
| `G` | 進行（緑） | 路線・区間最高速度（TSR時はTSR優先） | 最高速度パターン |

- **D-ATC**（`JY`, `JK`）：前方列車位置と閉塞長に応じた連続速度パターン制御。高密度運転と滑らかな減速を実現。
- **CS-ATC**（`JL`）：車内信号現示による段階的速度制御。
- **ATS-P**（`JC`, `JB`, `JO`, `JT`, `JJ`, `JA`, `JS`, `JE`）：地上信号機の5現示と停止信号パターン照査。
- **蛇窪信号場平面交差鎖錠**：`JO` 進路と `JS` 進路は `conflictingRouteIds` によって相互排他制御され、同時進入を防止する。

---

## 7. 指令コマンド仕様（主要9種＋手動連動制御）

1. **抑止 / 抑止解除**：`HOLD_TRAIN` / `RESUME_TRAIN` / `HOLD_STATION` / `RESUME_STATION`
2. **区間運転見合わせ / 再開**：`SUSPEND_SECTION` / `RESUME_SECTION`
3. **徐行運転指示（TSR）**：`SET_TSR`（任意の制限速度 km/h または解除 `null`）
4. **折り返し運転指示（ショートターン）**：`SHORT_TURN`（指定駅での折り返し運用変更）
5. **番線変更**：`CHANGE_PLATFORM`（同一駅の別番線へ進路再割当）
6. **待避指示**：`SET_OVERTAKE`（優等列車通過待ちの有効/無効）
7. **臨時列車出区**：`DISPATCH_EXTRA`（8拠点の電留線予備編成を投入）
8. **運休指示**：`CANCEL_TRAIN`（当該列車の運転打ち切り・在線整理）
9. **直通運転切替 / 分割**：`SET_THROUGH_SERVICE`
   - `UENO_TOKYO`（上野東京ライン直通 / 上野・品川折り返し）
   - `SOBU_YOKOSUKA`（総武・横須賀直通 / 東京折り返し）
   - `SHONAN_SHINJUKU`（湘南新宿ライン直通 / 新宿・大崎折り返し）
   - `OCHANOMIZU_CROSSOVER`（御茶ノ水渡り線・緩急振替）
   - `KEIHIN_RAPID_SUSPEND`（京浜東北線快速運転中止・各駅停車化）
10. **手動連動制御（主要15拠点盤面）**
    - `MANUAL_SET_ROUTE`（進路鎖錠・分岐器定位/反位切替）
    - `MANUAL_TOGGLE_SIGNAL_HOLD`（信号機の手動赤固定抑止）
    - `SET_JUNCTION_PRIORITY`（蛇窪信号場などの `FIFO` / `JO_PRIORITY` / `JS_PRIORITY` 切替）

---

## 8. 気象・時間帯表現

- 気象状態：`CLEAR` / `CLOUDY` / `RAIN` / `HEAVY_RAIN` / `HIGH_WIND` / `STORM`
- 強風規制エリア（荒川橋梁・多摩川橋梁・東京湾岸高架など `isBridgeWindProne` 区間）では風速上昇に伴い徐行・運転見合わせ判断と警報（`ALARM_WIND`）が連動。
- 降水エコーセル（`RainCell`）がマップ上を移動し、視覚的レーダー表現と規制を連動。
- 時間帯フェーズ（`DAWN` / `DAY` / `DUSK` / `NIGHT`）と照明オーバーライド（`AUTO` / `DAY` / `NIGHT`）をサポート。

---

## 9. シナリオ一覧（全5本）＋フリーモード

1. **SC-01（初級）**：朝の山手線・京浜東北線 急病人対応と回復運転
2. **SC-02（中級）**：夕ラッシュ御茶ノ水・中野 車両故障と緩急振替
3. **SC-03（中級）**：荒川・湾岸強風規制（`JJ`/`JL`/`JB`/`JE` 橋梁徐行・見合わせ）
4. **SC-04（上級）**：蛇窪信号場 信号故障と `JO`/`JS` 平面交差捌き・品川/大崎折り返し
5. **SC-05（特級）**：首都圏ゲリラ豪雨・複合輸送障害（複数線区同時抑止・臨時出区総動員）

- **評価ランク**：`S` / `A` / `B` / `C` / `D`（総合スコア・定時率・平均遅延・保安違反0件）
- **フリーモード**：時間帯（`MORNING_RUSH` / `DAYTIME` / `EVENING_RUSH` / `LATE_NIGHT`）、気象、風速、照明設定を自由に選択し、任意の駅・線区で手動障害（`ManualIncidentInput`）を発生させて検証・訓練可能。

---

## 10. 10エージェント分担アーキテクチャ

| # | エージェント役割 | 主な担当領域 |
| --- | --- | --- |
| 1 | `infra-architect` | 基盤設定（`package.json`, `tsconfig*.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `SPEC.md`）および共通契約 `src/sim/types.ts` 凍結 |
| 2 | `network-data` | 全77駅＋蛇窪信号場・11路線・8基地・車両諸元・地理座標データ（`src/data/stations.ts`, `lines.ts`, `depots.ts`, `rollingStock.ts`） |
| 3 | `interlocking-data` | 閉塞トポロジ生成・主要15拠点の連動配線図データ（`src/data/stationLayouts.ts`, `src/sim/network.ts`） |
| 4 | `timetable-scenarios` | 時間帯別ダイヤ生成・シナリオ5本定義（`src/data/timetable.ts`, `src/data/scenarios.ts`） |
| 5 | `sim-engine` | 固定タイムステップ物理走行・D-ATC/ATS-P/CS-ATC信号制御・連鎖鎖錠・KPI集計・`SimulationEngine` コア |
| 6 | `dispatch-incidents` | 指令9種＋手動連動処理・障害ライフサイクル・気象/強風規制・防護無線連動 |
| 7 | `audio-utils` | Web Audio API 完全プロシージャル合成（警報・防護無線・強風・ATOSチャイム・連動クリック）およびフォーマット補助 |
| 8 | `canvas-map` | 23区路線網 Canvas 60fps 描画（列車実長位置・信号現示・雨雲エコー・強風帯・パン/ズーム・ヒットテスト） |
| 9 | `ui-panels` | ATOS風ダーク指令UI（上部KPIバー・路線リスト・指令ドロワー・発車標・駅連動SVG盤・シナリオ/フリー切替・リザルト・無線ログ） |
| 10 | `qa-integrator` | エントリ統合（`App.tsx`, `main.tsx`）・単体/結合テスト（`src/__tests__/*.test.ts`）・ビルド・最終品質検証 |

---

## 11. 技術制約・非機能要件

- **厳密な型安全性**：`strict: true`, `noImplicitAny: true`, `strictNullChecks: true`, `isolatedModules: true`。
- **完全オフライン**：外部CDN・Google Fonts・外部画像・外部音声URLを一切含めない。
- **高フレームレート分離**：Canvas描画は `LiveRenderFrame` を参照し、`SimulationSnapshot` によるReact再レンダー頻度を抑制する。
- **テスト基盤**：Vitest（Node環境）で `src/__tests__/**/*.test.ts` を実行。

---

## 12. Upgrade v2 仕様追記

### 12.1 指令要請ミッション（`DispatchMission`）
- 輸送障害・ホーム混雑・平面交差競合・強風規制・遅延回復に応じて、現場（駅長・運転士・気象班など）から制限時間付きの指令要請ミッションが発生する。
- 種別（`MissionKind`）：`INCIDENT_RESPONSE` / `CROWD_RELIEF` / `JUNCTION_CONFLICT` / `WEATHER_SAFETY` / `DELAY_RECOVERY`。
- 緊急度（`MissionUrgency`）：`NORMAL` / `HIGH` / `CRITICAL`。
- 指令員は提示された選択肢（`MissionChoice`：指令コマンド束を即座に実行し、スコア・信頼度・混雑緩和効果を反映）を選ぶか、手動対応モード（`isManualMode` + `manualMatchCommands`）で自ら該当コマンド（25 km/h 注意運転解除 `caution25` を含む）を実行して解決する。
- 状態遷移：`ACTIVE` / `MANUAL_TRACKING` → `RESOLVED`（期限内達成）または `EXPIRED`（期限切れ）。発生・達成・失効時は専用サウンド（`MISSION_ALERT` / `MISSION_CLEAR` / `MISSION_FAIL`）およびマップ上スコアポップアップ（`ScorePopupEvent`）でフィードバックする。
- 画面上には状況に応じた次手ガイド（`assistantAdvice`）を表示する。

### 12.2 駅ホーム混雑ゲージ（`StationCrowdState`）
- 各駅の滞留乗客数（`waitingPassengers`）、収容定員（`capacity`）、混雑率（`crowdPct`）、ピーク混雑率（`peakCrowdPct`）をリアルタイム計算する。
- 混雑レベル（`CrowdLevel`）：`NORMAL` → `BUSY` → `CRITICAL` → `RESTRICTED`（入場規制発動、`entryRestricted: true`）。
- 混雑警報時は `CROWD_WARNING` 音を鳴動し、Canvasマップおよび駅UIへ混雑ゲージを即時反映する。列車到着・臨時出区・ミッション対応により混雑が緩和される。

### 12.3 信頼度・スコア・コンボ＆ゲームオーバー
- 運行KPI（`KpiSnapshot`）に `scorePoints`、`combo`、`maxCombo`、`trustScore`、`missionsResolved`、`missionsExpired`、`crowdedStations`、`entryRestrictedStations` を追加。
- 迅速なミッション解決・定時運行でスコアとコンボが上昇し、ミッション失効・入場規制・保安違反などで信頼度（`trustScore`）が低下する。
- 信頼度が下限に達すると `gameOver: true` となり、シナリオ結果（`ScenarioResult`）は `failed: true` として記録される（あわせて `scorePoints`, `maxCombo`, `missionsResolved`, `missionsTotal`, `entryRestrictionCount`, `peakCrowdPct` を保持）。

### 12.4 無線音声読み上げ（Web Speech API）
- 外部音声URLやクラウドTTSを一切使用せず、ブラウザ標準の Web Speech API を用いたローカル日本語読み上げキュー（`SpeechQueueItem`）を実装する。
- カテゴリ（`RadioCategory | 'MISSION'`）、優先度（`NORMAL` / `HIGH` / `EMERGENCY`）、話者ロール（`EMERGENCY` / `STATION` / `DRIVER` / `ATOS` / `DISPATCH`）に応じて緊急割込・抑揚・キュー管理を行う。

### 12.5 将来のキャリアモード拡張フック
- `ScenarioDef` に任意フィールドとして `recommendedSpeed`（推奨進行倍率）、`activeLineIds`（対象有効路線限定）、`careerStage`（キャリア進行ステージ番号）、`scriptedMissions`（シナリオ固有ミッション群）を備え、単一路線から段階的に23区全11路線へ拡大する将来キャリアモードへ後方互換のまま拡張可能とする。

---

## 13. Upgrade v3（P0＋P1 7者座談会改善）

7者座談会のレビュー結果に基づき、重大な体験阻害要因（P0）の解消とゲーム性・リアリティの強化（P1）を以下の通り実施する。

### 13.1 P0 改善項目
- **ログ即時描画**：指令実行・障害発生・ミッション通知などの `radioLogs` を遅延やスロットリングによる取りこぼしなく即時反映し、最新事象が即座に確認可能とする。
- **副指令長誤報修正**：`assistantAdvice` の判定条件を実際の規制・抑止・残障害状態と厳密に整合させ、解除済み事象や無関係路線への誤誘導を防止する。
- **UI被り解消**：ミッションカード・ログ・指令ドロワー・下部パネル間の重なりや操作遮蔽をレイアウト調整により解消する。
- **手動チェックリスト化＆抜け穴封鎖**：`ManualMissionStep` による段階別チェックリストを `ScriptedMissionDef` / `DispatchMission` の `manualSteps` に導入し、対象駅・対象路線・方向（`targetStationId` / `targetLineId` / `targetDirection`）および 25 km/h 注意運転解除（`requireCaution25`）を厳密照合して、無関係コマンドや手順省略による誤達成を封鎖する。

### 13.2 P1 改善項目
- **絶対安全原則＆路線×方向規制**：`HOLD_STATION` / `RESUME_STATION` / `SUSPEND_SECTION` / `RESUME_SECTION` / `SET_TSR` に任意の `lineId` / `direction` スコープを追加し、`scopedStationHolds`（キー形式: `"${stationId}:${lineId}:${direction}"`）で上下線・別路線の巻き込み抑止を防ぎつつ、防護無線・障害未解消区間での安全原則を徹底する。
- **真のトレードオフ2択＆ネタバレOFF**：ミッション選択肢を明確なメリット／デメリット（定時性・混雑緩和・信頼度・遅延波及）を伴う2択構成へ刷新し、選択前のネタバレ的な結果数値表示を抑えて指令判断の緊張感を高める。
- **次事象早送り＆自動減速**：平常走行時のテンポを改善する次の障害／ミッション発生までの早送り機能と、重要事象・緊急要請発生時の自動減速（または一時停止）を導入する。
- **予備編成ハード制約＆クールダウン**：車両基地（`DepotRuntimeState` / `DepotSnapshotEntry`）に `cooldownRemainingSec` を追加し、予備編成数0での臨時出区不可というハード制約と連続出区クールダウンを導入する。
- **S+評価＆自己ベスト記録**：`ScenarioGrade` を `'S+' | 'S' | 'A' | 'B' | 'C' | 'D'` に拡張し、`ScenarioGradeThreshold` に `minScorePoints` / `maxPeakCrowdPct` / `maxExpiredMissions` / `maxEntryRestrictions` を任意追加して上位評価を定義する。あわせて `ScenarioBestRecord` によりシナリオごとの最高評価・最高スコア・最高信頼度をローカル記録する。

---

## 14. Upgrade v4（P2演出＋パターン1一発アウト保安ルール）

臨場感・学習導線・実路線らしい保安緊張感を高める P2 演出およびパターン1重大保安事故（即座ゲームオーバー）ルールを後方互換のまま追加する。

- **車掌ロール・混雑ドア再開閉・駅間缶詰**：無線ログカテゴリ（`RadioCategory`）および音声読み上げ話者ロール（`SpeechQueueItem['speakerRole']`）に `'CONDUCTOR'`（車掌）を追加する。駅ホーム混雑時のドア挟まり等によるドア再開閉（`+15〜35秒` の停車延伸・`KpiSnapshot.doorReopenCount` 計上）と、駅間停止継続秒数（`TrainState.betweenStationStoppedSec`）の 3分超（180秒超）検知による駅間缶詰報告を実装する。
- **音響演出強化（Web Audio）**：防護無線通信の開始／終了スクエルチ（`RADIO_SQUELCH_IN` / `RADIO_SQUELCH_OUT`）、ミッション達成時のコンボ連動音、残り30秒の緊急パルス（`MISSION_URGENT_PULSE`）、重大保安事故アラーム（`FATAL_ACCIDENT`）を `AudioEvent` および合成音源に追加する。
- **初回3手体験チュートリアル**：新規プレイヤー向けに非ブロッキング・スキップ可能・`ガイド ?` ボタンから随時再実行可能な3手ステップ構成の体験チュートリアルを提供する。
- **保安装置表示の差別化**：`D-ATC` / `CS-ATC` 路線ではデジタル車内信号（`00〜90` 等の速度指示表現）、`ATS-P` 路線では地上5現示色灯信号（`G` / `YG` / `Y` / `YY` / `R`）としてUI上で視覚的に差別化する。
- **パターン1 一発アウト重大保安事故4種**：`IncidentState` に `requiresSafetyClearance` / `safetyCleared` を追加し、安全確認未了や保安制限無視で重大リスクを犯した場合は `FatalSafetyViolation`（`ScenarioResult` / `SimulationSnapshot` の `fatalViolation`）を記録して即座に `gameOver: true` / `failed: true` とする。
  - `PREMATURE_RESUME_OBSTRUCTION`：支障・障害未解消かつ安全確認未了の区間に対する運転再開指示（線路支障列車進入事故）
  - `PREMATURE_DEPARTURE_MEDICAL`：急病人対応・救助作業未了の駅での発車抑止解除（旅客接触・救護妨害事故）
  - `PROTECTION_RADIO_VIOLATION`：防護無線発報中における強制運転再開または禁止進行指示（防護無線違反事故）
  - `HIGH_WIND_TSR_VIOLATION`：強風規制エリアにおける必要な徐行制限（TSR）または見合わせ違反（強風脱線・転覆リスク違反）

