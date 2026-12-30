/**
 * TOKYO ATOS-23 — Quick-Start Operations Guide & Shortcuts Overlay
 * (src/components/TutorialOverlay.tsx)
 */

import React from 'react';

export interface TutorialOverlayProps {
  open: boolean;
  onClose: () => void;
  onStartOnboarding?: () => void;
}

const SHORTCUTS: Array<{ keys: string; desc: string }> = [
  { keys: 'Space', desc: 'シミュレーションの一時停止 / 再開' },
  { keys: '1 〜 6', desc: '再生速度倍率（0.5x / 1x / 2x / 5x / 10x / 20x）' },
  { keys: 'F', desc: '次事象へ早送り（新規イベント到達時に自動で1x復帰）' },
  { keys: 'M', desc: '全線運行盤（東京23区マップ）を表示' },
  { keys: 'L', desc: '路線別ATOSモニタ（直列閉塞ビュー）を表示' },
  { keys: 'I', desc: '電子連動盤（配線図・進路・転轍機制御）を表示' },
  { keys: 'D', desc: '分割表示（全線運行盤＋電子連動盤を同時表示）' },
  { keys: 'S', desc: '右下部パネルを「列車無線ログ / 駅発車標」で切替' },
  { keys: 'Esc', desc: 'モーダルを閉じる／現在の選択を解除' },
  { keys: '?', desc: 'この操作ガイドを表示 / 閉じる' },
];

const ASPECTS: Array<{ code: string; label: string; color: string; meaning: string }> = [
  { code: 'G', label: '進行', color: '#22C55E', meaning: '最高許容速度で走行可能' },
  { code: 'YG', label: '減速', color: '#A3E635', meaning: '次閉塞が注意現示、減速走行' },
  { code: 'Y', label: '注意', color: '#FACC15', meaning: '45〜55km/h 程度へ制限' },
  { code: 'YY', label: '警戒', color: '#F97316', meaning: '25km/h 以下で警戒運転' },
  { code: 'R', label: '停止', color: '#EF4444', meaning: '停止現示（前方在線・見合わせ・抑止）' },
];

export const TutorialOverlay: React.FC<TutorialOverlayProps> = ({
  open,
  onClose,
  onStartOnboarding,
}) => {
  if (!open) return null;

  return (
    <div
      className="atos-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="ATOS-23 操作ガイド・ショートカット"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="atos-modal atos-modal--narrow">
        <div className="atos-modal-header">
          <div className="atos-modal-title">
            <span>ATOS-23 総合指令 操作ガイド・ショートカット</span>
          </div>
          <button type="button" className="atos-btn atos-btn--xs" onClick={onClose}>
            閉じる (Esc)
          </button>
        </div>

        <div className="atos-modal-body">
          <div className="atos-console-section">
            <div className="atos-section-label">基本の運転整理ワークフロー</div>
            <ol style={{ margin: 0, paddingLeft: 18, fontSize: 11, color: 'var(--atos-text-primary)', lineHeight: 1.65 }}>
              <li>上部ティッカーまたは左「路線・在線一覧」で異常・遅延列車を確認し、クリックして現地へ移動します。</li>
              <li>対象を選択すると右上「運転整理コンソール」に専用指令が表示されます。駅・駅間では<strong>路線×方向別抑止</strong>や方向別徐行・見合わせの切替が可能です。</li>
              <li>大規模障害時は「直通切替」タブで上野東京／横須賀総武／湘南新宿の系統分離や御茶ノ水渡り線・京浜快速中止を切り替えます。</li>
              <li>輸送力不足時は「臨時出区」タブから予備編成を出区できます。出区後の同一基地は<strong>予備編成クールダウン</strong>（準備中カウント）中は再出区できません。</li>
              <li>主要15拠点では「電子連動盤」を開き、手動進路鎖錠・信号抑止・蛇窪信号場のJO/JS優先制御を操作できます。</li>
              <li><strong>指令要請カード＆手動チェックリスト</strong>：要請カードで対応方針を選ぶか、手動対応モードに切り替えると<strong>手動チェックリスト</strong>が表示されます。実操作で各工程を達成するとボーナススコア・コンボが加算されます。</li>
              <li><strong>早送り＆自動減速</strong>：上部「⏭ 次事象」（キー <span className="atos-kbd">F</span>）で次の要請・障害・規制まで早送りできます。「自動減速」ON時は倍速中に重要事象が起きると自動で 1x に減速します。</li>
              <li><strong>駅ホーム混雑ゲージ（65%超遅延連鎖・100%入場規制）</strong>：運転間隔が乱れると主要駅の混雑度が上昇し、65%超で乗降遅延が連鎖、100%で入場規制が発動して信頼度が低下します。上部「混雑駅」チップで最混雑駅へ即移動できます。</li>
              <li><strong>S+ 評価・自己ベスト</strong>：保安違反ゼロ・高スコア・混雑抑制・要請完遂などの最上位条件を満たすと最高評価 <strong>S+</strong> を獲得でき、各シナリオの自己ベスト記録が自動保存されます。</li>
              <li><strong>無線音声読み上げ</strong>：上部「音声▾」メニューでWeb Speech APIの自動読み上げ・速度調整・テスト再生が可能（10x以上の高速再生時は自動スキップ）。</li>
            </ol>
          </div>

          <div className="atos-console-section">
            <div className="atos-section-label">一発アウト保安ルール（パターン1）</div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11, color: 'var(--atos-text-primary)', lineHeight: 1.6 }}>
              <li>本システムでは現実の指令端末同様、安全上の禁止操作でも<strong>ボタン自体は操作可能</strong>ですが、赤い警告バナーが出ている状態で強行すると<strong>重大保安事故・業務停止（即終了）</strong>になります。</li>
              <li><strong>現場確認中の強行再開</strong>：人身事故・線路支障・架線トラブル・車両故障・急病人救護の安全確認完了前に、対象区間・駅・列車の抑止解除／運転再開を行うと即事故判定。</li>
              <li><strong>防護無線発報中の進行指示</strong>：防護無線発報中は周辺区間・該当列車の再開が厳禁です。</li>
              <li><strong>強風25m/s超の規制解除違反</strong>：暴風時に橋梁・高架区間の速度制限を解除、または 45km/h 超（60km/h等）へ緩和すると脱線・架線事故判定となります。</li>
            </ul>
          </div>

          <div className="atos-console-section">
            <div className="atos-section-label">車掌ロール（ドア再開閉・駅間缶詰）</div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11, color: 'var(--atos-text-primary)', lineHeight: 1.6 }}>
              <li>列車無線ログの<strong>「車掌」</strong>フィルタで、混雑時の<strong>ドア再開閉</strong>や車内状況報告を確認できます。</li>
              <li>駅間での停止が長引くと在線一覧に琥珀色の<strong>「駅間停」</strong>バッジ（90秒超）、整理コンソールに<strong>「駅間缶詰警告」</strong>（60秒超）が表示され、<strong>3分（180秒）超</strong>で車掌無線と信頼度低下が発生します。</li>
            </ul>
          </div>

          <div className="atos-console-section">
            <div className="atos-section-label">信号現示（D-ATC 数字速度 vs ATS-P 5現示色灯）</div>
            <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)', lineHeight: 1.5, marginBottom: 4 }}>
              <strong>D-ATC / CS-ATC（山手 JY・京浜東北 JK・常磐各駅 JL）</strong>：運転台モニター同様、許容速度を<strong>数字ノッチ（00 / 15 / 25 / 45 / 60 / 75 / 90）</strong>で表示します。
              <br />
              <strong>ATS-P（中央快速・総武・横須賀・東海道・常磐快速・埼京・湘南新宿・京葉）</strong>：地上色灯式5現示（G / YG / Y / YY / R）の丸型ランプで表示します。
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {ASPECTS.map((a) => (
                <div key={a.code} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                  <span
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: '50%',
                      backgroundColor: a.color,
                      flexShrink: 0,
                    }}
                  />
                  <strong className="tabular" style={{ width: 26 }}>
                    {a.code}
                  </strong>
                  <span style={{ width: 34, color: 'var(--atos-text-secondary)' }}>{a.label}</span>
                  <span>{a.meaning}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="atos-console-section" style={{ padding: 0, overflow: 'hidden' }}>
            <div className="atos-section-label" style={{ padding: '8px 10px 4px' }}>
              キーボードショートカット
            </div>
            <table className="atos-shortcut-table">
              <thead>
                <tr>
                  <th style={{ width: 96 }}>キー</th>
                  <th>動作</th>
                </tr>
              </thead>
              <tbody>
                {SHORTCUTS.map((s) => (
                  <tr key={s.keys}>
                    <td>
                      <span className="atos-kbd">{s.keys}</span>
                    </td>
                    <td>{s.desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="atos-modal-footer" style={{ justifyContent: onStartOnboarding ? 'space-between' : 'flex-end' }}>
          {onStartOnboarding && (
            <button
              type="button"
              className="atos-btn atos-btn--ghost"
              onClick={onStartOnboarding}
            >
              初回3手体験を再実行
            </button>
          )}
          <button type="button" className="atos-btn atos-btn--active" onClick={onClose}>
            指令画面へ戻る
          </button>
        </div>
      </div>
    </div>
  );
};

export default TutorialOverlay;
