/**
 * TOKYO ATOS-23 — Concise Railway Term Glossary Tooltip (src/components/TermTip.tsx)
 * Displays a compact dotted-underline term badge with a plain-Japanese gameplay tooltip.
 */

import React, { useState } from 'react';

export type GlossaryTermKey =
  | 'D-ATC'
  | 'CS-ATC'
  | 'ATS-P'
  | '閉塞'
  | 'TSR'
  | '進路鎖錠'
  | '打切り折返し'
  | '防護無線'
  | '抑止'
  | '待避'
  | '直通運転'
  | '25km/h確認';

export const TERM_GLOSSARY: Record<GlossaryTermKey, string> = {
  'D-ATC': '車内信号のデジタル自動列車制御。前走車までの距離に応じて滑らかに制限速度が下がります。',
  'CS-ATC': '常磐各駅停車で使われる車内信号式ATC。信号現示と上限速度が連動します。',
  'ATS-P': '5現示の色灯信号（G〜R）と地上子で制御する方式。赤や黄が続くと後続が詰まりやすくなります。',
  閉塞: '1つの区間に1編成しか入れない安全ルール。前が塞がると信号が赤になります。',
  TSR: '臨時速度制限（徐行）。強風や安全確認で速度を落とす設定。解除忘れは遅延の原因になります。',
  進路鎖錠: '列車が安全に通れるようポイントと進路を固定すること。青（鎖錠中）の進路は再クリックで解除できます。',
  打切り折返し: '障害区間に入る手前の駅で終点扱いにし、反対方面へ折り返させて列車を循環させる手法です。',
  防護無線: '異常時に周囲の列車へ一斉停止を知らせる緊急無線。発報中は周辺の発車・再開は厳禁です。',
  抑止: '後続の団子運転や事故進入を防ぐため、駅や列車を一時的に止めて待機させる指示です。',
  待避: '各駅停車をホームで待機させ、後ろの快速・特急を先に通して遅延拡大を抑える指示です。',
  直通運転: '複数路線をまたぐ運転。片側で障害が出たら「分離」すると他路線への波及を止められます。',
  '25km/h確認': '障害解除後の一番列車が時速25km以下で安全確認しながら走る運転。信頼度を守れます。',
};

export interface TermTipProps {
  term: GlossaryTermKey;
  label?: string;
}

export const TermTip: React.FC<TermTipProps> = ({ term, label }) => {
  const [open, setOpen] = useState(false);
  const desc = TERM_GLOSSARY[term];

  return (
    <span
      className="atos-term-tip"
      title={desc}
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <span className="atos-term-tip-label">{label ?? term}</span>
      {open && (
        <span className="atos-term-tip-pop" role="tooltip">
          <strong>{term}</strong>：{desc}
        </span>
      )}
    </span>
  );
};

export default TermTip;
