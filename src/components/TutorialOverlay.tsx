/**
 * TOKYO ATOS-23 — Quick-Start Operations Guide & Shortcuts Overlay
 * (src/components/TutorialOverlay.tsx)
 */

import React from 'react';

export interface TutorialOverlayProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ keys: string; desc: string }> = [
  { keys: 'Space', desc: 'シミュレーションの一時停止 / 再開' },
  { keys: '1 〜 6', desc: '再生速度倍率（0.5x / 1x / 2x / 5x / 10x / 20x）' },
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

export const TutorialOverlay: React.FC<TutorialOverlayProps> = ({ open, onClose }) => {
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
              <li>対象を選択すると右上「運転整理コンソール」に専用指令が表示されます（抑止・再開・途中打切り・着発番線変更・待避・運休・徐行規制）。</li>
              <li>大規模障害時は「直通・特殊運用」タブで上野東京／横須賀総武／湘南新宿の系統分離や御茶ノ水渡り線・京浜快速中止を切り替えます。</li>
              <li>輸送力不足時は「車両基地」タブから予備編成（臨時特発）を出区できます。</li>
              <li>主要15拠点では「電子連動盤」を開き、手動進路鎖錠・信号抑止・蛇窪信号場のJO/JS優先制御を操作できます。</li>
              <li><strong>指令要請カード（制限時間つき決断 / 手動ボーナス）</strong>：障害や混雑発生時はマップ上の要請カードから対応方針を選択します。制限時間内に手動操作で解決するとボーナススコア・コンボが加算されます。</li>
              <li><strong>駅ホーム混雑ゲージ（65%超遅延連鎖・100%入場規制）</strong>：運転間隔が乱れると主要駅の混雑度が上昇し、65%超で乗降遅延が連鎖、100%で入場規制が発動して信頼度が低下します。上部「混雑駅」チップで最混雑駅へ即移動できます。</li>
              <li><strong>無線音声読み上げ（自動／個別🔊再生・10x以上自動スキップ）</strong>：上部「音声▾」メニューでWeb Speech APIの自動読み上げ・速度調整・テスト再生が可能。10x以上の高速再生時は自動で読み上げをスキップします。</li>
            </ol>
          </div>

          <div className="atos-console-section">
            <div className="atos-section-label">信号現示（閉塞カラー凡例）</div>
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

        <div className="atos-modal-footer">
          <button type="button" className="atos-btn atos-btn--active" onClick={onClose}>
            指令画面へ戻る
          </button>
        </div>
      </div>
    </div>
  );
};

export default TutorialOverlay;
