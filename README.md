# cert-study

基本情報技術者試験（FE）、応用情報技術者試験（AP）、JSTQB Foundation Level の学習・復習・定着確認を行う Web アプリです。共通コードから試験ごとに独立した Cloudflare Worker を生成します。

| アプリ | Worker 名 | 対象 |
| --- | --- | --- |
| FE | `fe-study` | 科目 A・B |
| AP | `ap-study` | 科目 A・B |
| JSTQB FL | `jstqb-study` | Foundation Level |

## 公開 URL（Cloudflare Workers Free + D1 Free）

| アプリ | URL | 検証済み問題数 |
| --- | --- | --- |
| 基本情報（FE） | https://fe-study.ykanekoo.workers.dev | 325（科目A 235 / 科目B 90） |
| 応用情報（AP） | https://ap-study.ykanekoo.workers.dev | 324（科目A 251 / 科目B 選択式 45・記述セルフ採点 28） |
| JSTQB FL | https://jstqb-study.ykanekoo.workers.dev | 272（単一選択 248 / 複数選択 24。全 64 学習目的に各 3 問以上） |

3 アプリは同じ D1 データベース `cert-study` を共有し、全テーブルの `exam` 列で分離しています。トークンなしでもローカルモード（端末の localStorage に保存）で使えます。端末間で履歴を同期する場合は、設定画面にアクセストークンを入力します。

## 機能

- シラバスのツリー閲覧、トピック別練習、難易度・未回答・誤答による絞り込み
- 問題・結果画面からのブックマークと「ブックマークのみ」の練習（端末の localStorage に保存。サーバーには同期しません）
- 即時解説と選択肢ごとの理由、セルフ採点
- JSTQB の複数選択（4〜5択）と AP 科目Bの事例選択式に対応
- SM-2 による復習、3・7・14・30 日後の定着チェック
- タイマー・見直しフラグ付き模擬試験、分野別結果、合否目安
- 弱点分析、分野別正答率、スコア推移、定着率
- 試験の概要・制度の移行・進め方をまとめた試験ガイド（`/guide`）
- 残り日数と苦手分野から学習計画と今日の10問を作る合格プランナー（`/plan`、応用情報だけ）
- D1 保存またはローカル保存、履歴の取り込み・書き出し・リセット、書き出した JSON の端末への復元

## ローカル開発

Node.js 24 以降を使います。依存を入れた後、次を実行してください。

```sh
npm ci
npm run check
npx wrangler dev --env fe --local
```

`npm run check` はコンテンツ検証、lint・型検査、テスト、3 試験分のビルドを順に実行します。`dist/<exam>/worker.js` は単一の ES module です。`wrangler.toml` の各環境はビルド済みファイルを `main` とし、Wrangler 4 の `no_bundle = true` を設定しています。ローカル D1 は Wrangler が管理します。

`npm run stats` は試験ごとに科目・形式・難易度、大分類、末端の問題数、正解位置を検証済みと全件の両方で表示します。機械処理用には `npm run stats -- --json` を使います。`npm run validate` は同一試験内の正規化した問題文とコードの完全重複をエラー、連続する3文字の組の類似度が 0.7 以上の問題ペアを警告として出します。

テスト用のサンプル問題は `test/fixtures` にあります。配信されるのは `content/` の `status: verified` の問題だけです。

## E2E テスト

Playwright で FE・AP・JSTQB の画面と API を検証します。`npm run e2e` は 3 試験の Worker をビルドし、`e2e/server.ts` のメモリ内 D1 サーバーを起動して Chromium のデスクトップ・モバイルと WebKit のモバイルで実行します。WebKit は `@smoke` テストのみです。日程に左右される画面は、`e2e/plan-server.ts` が時刻を固定したサーバーを空きポートで立てて確かめます（`E2E_FIXED_NOW` と `E2E_PORT` はこのテストサーバーだけの設定です）。結果は `e2e-results/report`、`e2e-results/results.json`、主要画面の画像は `e2e-results/screenshots/local` に保存されます。失敗時の画面画像も結果に含まれます。

```sh
npm run e2e
```

本番接続は `E2E_TOKEN` にトークンを設定して `npm run e2e:prod` を実行します。実行前に各試験の進捗を `e2e-results/backup-<exam>.json` に保存します。既存の履歴がある場合は中断し、明示的に `E2E_ALLOW_EXISTING=1` を付けた場合のみ続行します。既存履歴の復習状態や定着チェック間隔を取り込み API で再現できない場合も、削除前に中断します。終了時はテスト履歴を削除して空であることを確認し、バックアップにデータがあれば取り込み直します。トレースと動画は無効にしています。WebKit の画面撮影は Playwright が一時スタイルを挿入するため、WebKit プロジェクトのテストコンテキストのみ CSP を迂回します。アプリ側の CSP は維持します。`e2e-results/` は Git 管理の対象外です。

## デプロイ

D1 `cert-study` は作成済みで、ID は `wrangler.toml` に設定済みです。初回デプロイ（2026-10-31）は wrangler の認証期限切れのため、Cloudflare API（Workers Scripts API と D1 query API）で次と同じ内容を実行しました。マイグレーション適用済みの記録は `d1_migrations` テーブルに入っています。

1. `npx wrangler login` でログインします。
2. 既に作成済みのため D1 作成は不要です。
3. `npm run build` を実行します。
4. `npx wrangler d1 migrations apply cert-study --remote` でマイグレーションを適用します。
5. 32 バイト以上のランダムなトークンを手元で用意し、`printf %s "$TOKEN" | shasum -a 256` で SHA-256 を計算します。得られたハッシュを各環境の `TOKEN_SHA256` 変数に設定します。トークンの平文を Worker やリポジトリには置きません。`wrangler.toml` の `TOKEN_SHA256` は空のため、wrangler でデプロイするときは `--var TOKEN_SHA256:<ハッシュ>` を付けるか、ダッシュボードで変数を設定してください（空のまま上書きするとサーバー同期が無効になります）。
6. `npx wrangler deploy --env fe`、`--env ap`、`--env jstqb` で各 Worker をデプロイします。

アプリ側では設定画面から平文トークンを入力します。`/#token=...` から一度だけ取り込むこともできます。ブラウザはトークンを試験別の localStorage（`cert-study:<exam>:token`）に保存します。共有端末では使い終わったらブラウザのサイトデータを削除してください。Worker の `TOKEN_SHA256` が空なら進捗 API は 503 を返し、アプリはローカルモードで動きます。ローカル履歴は、接続後に設定画面の「サーバーへ取り込み」から移せます。

## 試験ガイドを更新する

`/guide` の内容は `content/<exam>/resources.json` で管理します。形式は `content/schema/resources.schema.json` を参照してください。公的資料のリンクは許可したホストだけに限ります。有料教材と成果報酬リンクは、人が承認するまで `approvalStatus: "pending_human_approval"` とし、URL を書きません。規則は [設計](docs/DESIGN.md) の「試験ガイドと参考教材」にまとめています。

## 問題を追加する

`content/<exam>/questions/*.json` に配列として追加します。形式は `content/schema/question.schema.json`、分類は各試験の `syllabus.json` の末端 ID を参照してください。初期状態は `draft` とし、独立したレビューを経て `verified` にした問題だけが配信されます。手順は [問題作成ガイド](docs/CONTENT_GUIDE.md) を参照してください。

```sh
npm run validate
npm run review:blind -- fe
npm run review:compare -- fe answers.json
```

答えを伏せたファイルは `.cache/blind/<exam>.json` に生成されます。照合用 JSON は単一選択なら `{ "問題ID": 0 }`（元の選択肢位置 0〜3）、複数選択なら `{ "問題ID": [0, 2] }` です。複数選択のブラインドファイルには `type: "multi"` と `select: N` を出力し、照合は配列の順序によらず正解集合と比較します。

一部の問題だけを扱うときは、両方のコマンドに `--ids <ID,ID,...>` または `--ids-file <パス>` を付けます。照合は、対象の全問（省略時は選択式の全問）の解答がそろい、すべて一致したときだけ成功します。未提出・対象外・重複した ID があると失敗します。

## レビュー記録

- 2026-10-31（第2弾・量産）: 新規 575 問（FE 210、AP 205、JSTQB 160）を試験・分野別の 10 バッチで作成し、初期 346 問も誤答選択肢の書き換えと難易度の引き上げで改訂。選択式の全問を、作成とは別の実行で答えを伏せて解き直し、照合した。不一致 6 件（うち 2 件は解答者側の記入の取り違えで、問題自体は正しいことを確認）、曖昧さ・弱い誤答の指摘 16 件は修正。修正した問題は再度ブラインド解答し、全問一致・指摘 0 を確認。記述式（AP 科目B セルフ採点 28 問）はブラインド解答の対象外。

- 2026-10-31: 3 試験の全選択式問題を、作成とは別のエージェント実行で答えを伏せて解答（`review:blind`）。全問で正解が一致し、疑義（flagged）は 0 件。加えて人手で約 12 問を抜き取り確認し、誤りなし。一部の誤答選択肢が易しすぎる点は改善課題です。

## 制約と出典

AP 科目 B は長文記述式の本試験と同等ではなく、短い事例の選択式ミニ模擬と自由記述のセルフ採点で練習します。模擬試験は収録済みの検証済み問題から構成し、足りない場合は出題数が少なくなります。合否は正答率による目安です。FE 科目 B は本試験より短く易しめの擬似言語問題です。JSTQB の複数選択は指定数の選択肢がすべて一致した場合だけ正解です。

採用したシラバスと版、著作権方針は [出典一覧](docs/SOURCES.md) を参照してください。問題文と解説はオリジナルです。
