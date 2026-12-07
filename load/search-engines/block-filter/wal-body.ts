import { sqlArray } from '../d3r-diag/fixture.ts';
import type { walCells } from './config.ts';

const subjects = '会議 資料 仕様 予算 工程 見積 契約 顧客 部署 在庫 出荷 納品 品質 環境 記録 結果 予定 端末 設備 障害 運用 依頼 原稿 画像 動画 音声 申請 機能 実装 開発 注文 請求'.split(' ');
const actions = '確認 更新 承認 検討 修正 開始 再開 完了 共有 登録 保存 送信 返信 整理 調整 延期 変更 印刷 発送 報告 対応 調査 設定 作成 入力 出力 提出 撤回 追加 削除 予約 受領'.split(' ');
const connectors = [...'をのはもでにとへ'];

export function walBodySql(body: typeof walCells[number]['body']) {
  if (body === 'short') return `(SELECT
    (${sqlArray(subjects)})[1 + get_byte(digest, 0) % ${subjects.length}] ||
    (${sqlArray(connectors)})[1 + get_byte(digest, 1) % ${connectors.length}] ||
    (${sqlArray(actions)})[1 + get_byte(digest, 2) % ${actions.length}] || E'.\\n'
    FROM (SELECT sha256((v.id::text || '/' || i)::bytea) AS digest) seed)`;

  // Each digest supplies sixteen 4-byte CJK scalars, keeping the #515 length and alphabet.
  return `(WITH chunks AS MATERIALIZED (
    SELECT n, sha256((v.id::text || '/' || i || '/' || n)::bytea) AS digest
    FROM generate_series(0, 249) n
  ) SELECT string_agg(chr(131072 + 256 * get_byte(digest, j) + get_byte(digest, j + 1)), '' ORDER BY n, j)
    FROM chunks CROSS JOIN generate_series(0, 30, 2) j)`;
}
