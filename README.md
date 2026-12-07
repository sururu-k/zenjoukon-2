# 従来のルールベースは本当に安全か？ — Sumi

Sumi は、ルールベースの検出や人手確認だけに頼る運用を見直し、**「必要な情報だけを渡し、決めた条件を検証する」** 仕組みを複数の場面で試作・比較する研究用プロトタイプ集です。

> [!NOTE]
> **このリポジトリの位置づけ**
> 実用向けの単一 Web アプリではありません。ゼロ知識証明・秘密計算・選択的開示・署名付きポリシー・小さな形式モデル（Lean 4）といった技術を、**学校・AIエージェント・医療・企業間集計・AIプロキシ**の5場面で実際に動かして検証するための研究プロトタイプです。各試作は独立した実装であり、共通の暗号プロトコルを共有する製品ではありません。すべて架空データ専用・外部監査未実施です。

## なぜ grep やハッシュではなく暗号を使うのか

確認者に原文や生データをそのまま渡してよい場面なら、通常の文字列検索（`grep`）やハッシュ照合で十分です。Sumi が扱っているのは、**「データを渡さずに条件や集計結果だけを確かめたい」「実行条件をあとから改ざんできない形で縛りたい」** 場面です。

| 問い | 通常の検索・ハッシュの限界 | Sumi の試作でのアプローチ |
| --- | --- | --- |
| 原文を見せずに「禁止語がない」と示せるか | ハッシュ単体では中身に禁止語がないことは証明できない（原文を渡せば `grep` で済む） | Noir + Barretenberg によるゼロ知識証明の最小実験（512バイト・4語・完全一致） |
| 個別数値を明かさずに合計だけ出せるか | 集計者に生データを渡す必要がある | Pedersen コミットメント＋Schnorr 証明（Sumi Prove）、3者加法的秘密分散＋範囲証明（共同購入） |
| 証明書から選んだ項目だけ見せられるか | 元の証明書全体を見せる必要がある | ソルト付きハッシュ＋Ed25519 署名による選択的開示（医療デモ） |
| AI や出力処理が許可条件をすり抜けないか | テスト例に通っても未検証の入力や改変を見落とす | 署名付きポリシー・単一ゲート・ハッシュ連鎖監査ログ＋Lean 4 有限モデルとの全通り照合 |

## 5つの場面で動く試作

`sumi` で `npm run demo:vision` を実行すると、以下5つの場面を架空データで順に自動実行し、正常処理と不正入力の拒否を確認できます（`-- --pause` で場面ごとに一時停止、`-- --only=medical` などで個別実行）。

| 場面 | 試作 | 実装している仕組み | 確認できること / 前提 | 詳細 |
| --- | --- | --- | --- | --- |
| 学校 | 文書の証明・Write・Gate・Prove | Noir (UltraHonk) ブラウザ証明、Pedersen + Schnorr、構造的分離 UI | 原文非開示での指定語不在証明（最小実験）、承認後変更の失効。実用アプリではなく仮説検証用 | [ブラウザで試す](#ブラウザで試す) |
| AIエージェント | Sumi Agent Runtime | P-256 署名付きポリシー、単一ゲート、期間支出上限、ハッシュ連鎖監査ログ | 並行実行でも上限を超えない制御、内容に束縛した承認。状態はメモリ上、JS 実行系全体は未検証 | [AGENT_RUNTIME.md](md/AGENT_RUNTIME.md) |
| 医療 | 選択的開示 | SD-JWT 風ソルト付きハッシュ＋Ed25519 署名、k-of-n 緊急開示 | 病院署名の検査結果から患者が選んだ項目だけ提示・同意撤回。述語は発行者判定済み（ZK 範囲証明ではない） | [MEDICAL_DISCLOSURE.md](md/MEDICAL_DISCLOSURE.md) |
| 企業・社会 | 秘匿の共同購入・共同配送 | Ristretto255 上の3者加法的秘密分散、ビット分解 OR 範囲証明、Ed25519/X25519 | 各社の数量を明かさず総数だけ復元、二重提出拒否・最小3社制約。3集計担当が結託しない前提 | [JOINT_PURCHASE.md](md/JOINT_PURCHASE.md) |
| AIへの境界 | Sumi Boundary | `127.0.0.1` ローカルプロキシによる秘密値のハンドル置換 | AI へ送る前に秘密値を推測不能なハンドルへ置換し、手元ツール実行時だけ復元 | [AI_BOUNDARY.md](md/AI_BOUNDARY.md) |

## ブラウザで試す（学校向け試作）

- [比較から各機能までをたどる Sumi のデモを見る](https://sururu-k.github.io/zenjoukon-2/showcase/)：先頭だけの検査と全文検索を比較し、文書証明・各機能・検証範囲を紹介します。
- [文書の条件を証明するデモを開く](https://sururu-k.github.io/zenjoukon-2/document-proof/)（インストール不要・架空データ専用）

> [!IMPORTANT]
> **文書証明デモの位置づけと制約**
> このデモは「原文を見せずに条件を証明する」配管をブラウザ完結で動かす**最小実験（Hello World）**です。
> - 対象は **UTF-8 で 512 バイト以内の文書・最大4語・各16バイト以内のバイト完全一致** のみです。表記ゆれ・画像・未指定の個人情報は検査しません。
> - 確認者に原文そのものを渡してよい運用であれば `grep` で十分です。
> - 初回は公開パラメータ取得と WASM 計算に時間と数百 MB のメモリを要します。実際の個人情報は入力しないでください。

### 文書証明デモの操作手順

1. 例文と公開してよい禁止語を確認し、「証明を作成する」を押します（証明処理はブラウザ内で完結します）。
2. 作成された公開条件を確認し、証明・公開条件・開封情報を保存します。開封情報（ランダム値）は非公開で管理します。
3. 検証者側の画面で証明ファイルと、**別の信頼できる経路で確認した期待条件**を選んで検証します（デモでは同画面で試せます）。
4. 期待条件の文書長などを変えて再検証すると、不一致として拒否されます。

### その他のブラウザ試作

| 試作 | できること | 現在の限界 |
| --- | --- | --- |
| [Sumi Write](https://sururu-k.github.io/zenjoukon-2/writer.html) | 本文用情報と内部メモを分けて文書を作成 | 内部メモは本文生成に渡さないが、本文欄への機密入力は防げない |
| [Sumi Gate](https://sururu-k.github.io/zenjoukon-2/gate.html) | 書類の配布前に加工と出力先を確認 | ルール検出には見逃しがあり、公開前に人の全文確認が必要 |
| [Sumi Prove](https://sururu-k.github.io/zenjoukon-2/proof-studio.html) | 個々の数値を明かさず合計との関係を証明 | 入力数値が事実であることは証明しない |
| [見えないアンケート](https://sururu-k.github.io/zenjoukon-2/survey-demo.html) | 個別回答を見ずに合計する考え方を体験 | 公開版は1端末の模擬であり、実運用で回答の秘密は守れない |

[架空学校の共通設定例](sumi/src/school-policy.example.json)に共有範囲プリセット・初期禁止語・点検項目をまとめています（学校ごとの認証・署名配布や強制適用は未実装）。端末側のエージェント試作については [sumi/school-backend/README.md](sumi/school-backend/README.md) を参照してください。

## 画面で見る Sumi

以下はブラウザで実際に操作した画面です（入力・回答はすべて架空データ）。

### はじめに・文書の証明

| ホーム | 文書の条件を証明する |
| --- | --- |
| ![Sumiのホーム画面](docs/screenshots/01-home.png) | ![文書の条件を証明する画面](docs/screenshots/02-document-proof.png) |
| 各機能と保証範囲へ進みます。 | 架空の文書と禁止語を入力し、条件の証明を作成・検証します。 |

### Sumi Write / Sumi Gate

| Write：文書の作成 | Write：公開版の確認 | Gate：元の書類と加工条件 | Gate：加工後の確認 |
| --- | --- | --- | --- |
| ![本文用情報と内部メモを入力する画面](docs/screenshots/03-writer.png) | ![共有する版を確認する画面](docs/screenshots/04-writer-review.png) | ![架空の書類と共有範囲を選ぶ画面](docs/screenshots/05-gate.png) | ![加工された文章と検出候補の画面](docs/screenshots/06-gate-result.png) |

### Sumi Prove・見えないアンケート・検証結果と Lean モデル

| 数値の証明 | アンケート集計（模擬） | 保証範囲 | Lean 認可モデル可視化 | Lean エージェント判定可視化 |
| --- | --- | --- | --- | --- |
| ![Sumi Proveの証明作成画面](docs/screenshots/08-prove.png) | ![見えないアンケートの集計画面](docs/screenshots/10-survey-result.png) | ![保証範囲と検証結果の画面](docs/screenshots/11-assurance.png) | ![Leanの認可モデルを可視化した画面](docs/screenshots/12-lean-policy.png) | ![Leanのエージェント判定モデルを可視化した画面](docs/screenshots/13-lean-agent.png) |

## 応募・発表資料

- [応募用紙（PowerPoint）：ZKが必要な理由とアクター別の解決](sumi/submission/Sumi_応募用紙_第５回_ZKの必要性.pptx)
- [発表スライドテンプレート（PowerPoint）](sumi/submission/presentation/Sumi_発表テンプレート.pptx) / [構成案](sumi/submission/presentation/outline.md)
- [実画面のデモ動画（約75秒）](sumi/submission/文書の証明_学校別設定デモ.mp4)
- [審査向けデモ手順](sumi/submission/審査向けデモ手順.md)

応募用紙は依頼に合わせて第5回と記載しています。2026年11月9日に確認した[公式サイト](https://zenjyocon.jp/contest2026)は第4回を募集中と案内しており、第5回の正式な指定用紙との一致は未確認です。GitHub 上では PowerPoint を直接表示できないため、ダウンロードして開いてください。

## 検証範囲と限界（コードの実態）

- **文書証明回路（Noir）**：[main.nr](sumi/noir/document_absence_v2/src/main.nr) は、`blake2s(document_bytes || salt) == commitment` と、最大4語×16バイトが512バイト文書内のどの位置にも一致しないことを検査します。期待条件や回路の真正性、提出文書とコミットメントの対応は別途確認が必要です。方式そのものの新規性は主張していません。
- **Lean 4 形式モデル**：
  - [Policy.lean](sumi/formal/Policy.lean)（認可・情報流の有限モデル：2,560通り）と [Agent.lean](sumi/formal/Agent.lean)（5条件の実行ゲート：32通り）の定理を Lean 4 で検証し、`scripts/check-formal.mjs` で JS の判定関数と全通り照合しています。
  - 状態遷移モデル（[Release.lean](sumi/formal/Release.lean)）と実行コードの対応、Agent Runtime 本体の支出上限・再利用防止ロジック、および JS 実行系・ブラウザ・OS 全体の非漏洩は証明対象外です。
- **可視化と比較実験**：
  - [認可・情報流モデルの可視化](https://sururu-k.github.io/zenjoukon-2/lean/policy/) / [エージェント判定の可視化](https://sururu-k.github.io/zenjoukon-2/lean/agent/)（認可側の一部自動生成宣言に原文・位置情報の欠落あり。詳細は [sumi/visualization/lean/README.md](sumi/visualization/lean/README.md)）
  - 保証範囲と前提の詳細は [md/ASSURANCE.md](md/ASSURANCE.md)、比較実験の再現方法は [md/EVALUATION.md](md/EVALUATION.md#テスト例と文書全体の比較) および [sumi/experiments/browser-document-proof/README.md](sumi/experiments/browser-document-proof/README.md) を参照してください。

## 検証・公開・ローカル実行

GitHub Actions で自動テスト・Lean モデルの検証・ブラウザ文書証明の作成と検証テストを実行し、成功時に GitHub Pages へ公開します（テスト成功のみで実利用の安全性を保証するものではありません）。開発方法の詳細は [sumi/README.md](sumi/README.md) を参照してください。

```bash
# 5場面のビジョンデモを端末で一括実行（Node.js）
cd sumi
npm ci
npm run demo:vision

# ローカル Web サーバー起動（Lean 4 は sumi/formal/lean-toolchain 指定版）
npm run dev
```

文書証明画面のローカル配置は [ビルド手順](sumi/experiments/browser-document-proof/README.md) に従ってください。スクリーンショット更新はビルド済み `dist` をポート 4173 で配信した状態で `node scripts/capture-readme.mjs` を実行します（Playwright 用 Chromium が必要）。
