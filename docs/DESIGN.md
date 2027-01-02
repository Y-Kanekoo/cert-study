# 設計書: cert-study

3つの学習＆定着チェック Web アプリ（基本情報 FE / 応用情報 AP / JSTQB FL）を、1つのコードベースから3つの Cloudflare Worker としてデプロイする。

## 1. 構成

```
content/<exam>/syllabus.json   シラバスツリー（大分類→中分類→小分類 / 章→節→学習目的）
content/<exam>/exam.json       試験メタ情報・模擬試験の構成
content/<exam>/questions/*.json 問題バンク（schema: content/schema/question.schema.json）
src/shared/                    型・SM-2・採点・模擬試験の抽出・SEO と法務表記の生成（純関数、テスト対象）
src/worker/                    Worker（API ルーティング、認証、D1 アクセス、HTML 配信）。公開ページの描画は ssr.ts・guide.ts・plan.ts
src/client/                    フロントエンド（依存なしの TypeScript SPA、esbuild でバンドル）。plan.ts は応用情報の /plan だけで読み込む別のスクリプト
scripts/validate-content.ts    コンテンツ検証（スキーマ・ID 重複・topic 存在・答え範囲・exam.json の公開 URL と法務表記など）
scripts/stats.ts               検証済み・全件の収録状況を集計
scripts/build-worker.ts        クライアント JS/CSS/HTML と verified 問題を埋め込んだ Worker を生成（ファイルへは書かない）
scripts/og-card.ts             試験別の OGP カードと合格プランナーのカード（1200×630 の PNG）を画素から描く。ビルド時だけ動き、生成コードは Worker に入れない
scripts/build.ts               生成結果を dist/<exam>/worker.js に書き出す
migrations/                    D1 マイグレーション
wrangler.toml                  env.fe / env.ap / env.jstqb の3環境
```

- 1 Worker = 1 試験。ビルド時に試験を固定（esbuild define `__EXAM__`）し、その試験のコンテンツだけを同梱する。
- 静的アセットは Worker に文字列として埋め込む（単一モジュールで API 経由アップロードもできるようにするため）。OGP カードは base64 で埋め込み、起動時に一度だけ復号する。`/plan` の描画処理・スクリプト・カードは応用情報の Worker にだけ入る。
- D1 は1つ（`cert-study`）を3 Worker で共有し、全テーブルに `exam` 列を持たせる。

## 2. 認証（シングルユーザー・無料）

- アクセストークン（32バイト以上のランダム値）をユーザーの手元で生成し、**SHA-256 ハッシュのみ** を Worker の変数 `TOKEN_SHA256` に設定する（平文はサーバー・リポジトリに置かない。ユーザーの手元のファイルと、ブラウザの localStorage にのみ存在する）。
- クライアントは初回にトークンを入力（または `#token=...` 付き URL を開く → localStorage に保存し、URL から即削除）。
- 進捗系 API は `Authorization: Bearer <token>` を必須とし、Worker でハッシュを定数時間比較。
- 問題・シラバスの取得は認証不要（オリジナル教材のため公開可）。ただしトークン未設定時もアプリは「ローカルモード」（localStorage のみ）で動作する。

## 3. API

| Method | Path | 認証 | 内容 |
| --- | --- | --- | --- |
| GET / HEAD | `/` | なし | SPA の HTML（メタ情報・JSON-LD・起動前の初期 HTML を含む） |
| GET / HEAD | `/app.js`, `/app.css`, `/manifest.webmanifest`, `/sources.md` | なし | 埋め込みアセット |
| GET / HEAD | `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/icon.svg` | なし | クローラ向け情報とアイコン |
| GET / HEAD | `/og-card.png` | なし | OGP カード。パスは `src/shared/seo.ts` の `OG_IMAGE` だけで定義する |
| GET / HEAD | `/plan` | なし | 合格プランナー（SSR、応用情報だけ）。公表日程・既定の計画・今日の10問。クエリは応答に影響しない |
| GET / HEAD | `/plan.js`, `/plan-og-card.png` | なし | 合格プランナーのスクリプトと OGP カード（応用情報だけ）。カードのパスは `PLAN_OG_IMAGE` で定義する |
| GET / HEAD | `/q/:id` | なし | 問題ページ（SSR）。問題・選択肢・解説・関連問題 |
| GET / HEAD | `/topics/:id` | なし | 分野ページ（SSR）。下位の分野と収録問題の一覧 |
| GET / HEAD | `/guide` | なし | 試験ガイド（SSR）。試験概要・制度の移行・進め方・参考情報。応用情報は公表日程と現在の状態も載せる。`resources.json` がない試験では 404 |
| GET / HEAD | `/q/:id/`, `/topics/:id/`, `/guide/`, `/plan/` | なし | 実在するページだけ 308 で末尾スラッシュなしへ転送。それ以外は 404 |
| GET / HEAD | `/index.html` | なし | 301 で `/` へ転送 |
| GET / HEAD | `/favicon.ico` | なし | 204（アイコンは `/icon.svg`） |
| GET / HEAD | 上記以外の非 API パス | なし | 404 の HTML（`noindex`） |
| GET / HEAD | `/api/health` | なし | `{ok, exam, questionCount, version}` |
| GET / HEAD | `/api/content` | なし | `{exam, syllabus, questions}`（verified のみ） |
| GET | `/api/auth/check` | 要 | トークン検証 |
| POST | `/api/attempts` | 要 | 解答記録（複数可）。SRS 状態を更新して返す |
| GET | `/api/progress` | 要 | 問題ごとの SRS 状態・集計・セッション履歴 |
| POST | `/api/sessions` | 要 | 模擬試験・練習セッション結果を保存 |
| POST | `/api/import` | 要 | localStorage の履歴を一括取り込み |
| DELETE | `/api/progress` | 要 | リセット（確認用ヘッダ `X-Confirm: reset` 必須） |

入力は全て検証（questionId がバンクに存在するか、mode 列挙値、数値範囲）。API と 405 のエラーは JSON `{error}`。
複数選択の `choice` は元の選択肢位置をビットにした整数（`1 << index` の和）。未回答は `null` とし、Worker は範囲と `correct` の一致を検証する。

### 公開ページ（SSR）と外部リンク

- `/q/:id` と `/topics/:id` は Worker に埋め込んだ問題だけで描画し、D1 を使わない。JavaScript なしで読め、解答は `details` で開く。
- サイトマップと `llms.txt` には、トップ・試験ガイド・合格プランナー（応用情報だけ）・1 問以上ある分野・全問題を載せる。0 問の分野は両方から除外し、ページには `noindex, follow` を付ける。
- 構造化データは `BreadcrumbList` と `LearningResource`（試験ガイドは `Article`、合格プランナーは `WebApplication`）だけにする。問題文・選択肢・解説は必ず `escapeHtml` / `safeJsonLd` を通す。
- アプリは起動時に `/#practice?question=<id>`（公開ページ）、`/#practice?section=…&src=plan`（合格プランナー、応用情報だけ）、`/?q=<id>`（外部リンク）、`/?utm_content=<id>`（X の投稿）の順に調べる。合格プランナーの指定なら 10 問を、それ以外は該当する 1 問を元の選択肢の順序で始める。指定は `history.replaceState` で URL から消し、再読み込みによる再出題と履歴の重複を防ぐ。無効な ID は `/` に戻す。
- 公開ページからアプリへのリンクは `#` 形式だけを使う。`/?q=` は同じ内容の URL を増やすため、公開ページとサイトマップには載せない。

### 試験ガイドと参考教材

`content/<exam>/resources.json` が `/guide` の内容になる。成果報酬リンクを承認なしに公開しないため、同じ規則を 3 か所で確かめる。

1. `npm run validate`: スキーマと `scripts/resources.ts` の規則。未承認の商用枠（`pending_human_approval`）に URL があればエラーにする。承認済みの商用枠には `affiliateUrl`・`approvedAt`・`approvedBy` が必要。
2. ビルド: `sanitizeResourcesForBundle` が許可した項目だけを写し直す。未承認の商用枠と承認の記録は Worker に入れない。
3. 描画: `renderGuidePage` がリンクを出す直前に行き先をもう一度確かめる。

- 公的資料のリンクは `OFFICIAL_ALLOWED_HOSTS` と完全に一致するホストの https URL だけを認め、クエリ・認証情報・ポート指定を拒否する。ホストの追加は PR で確認する。
- 承認済みの商用枠が 1 件以上あるときだけ、`h1` の直下の広告表示・「参考教材」の欄・`PR` の印を出し、リンクに `rel="sponsored"` を付ける。アプリからのリンク名も「試験ガイド」から「試験ガイド・参考教材」に変わる。
- アプリは HTML の `data-guide` 属性で導線の有無を判断する。`/api/content` には含めない。

### 合格プランナー（応用情報だけ）

`/plan` は、残り日数・1 日の勉強時間・到達度・苦手分野から、やらないこと・今日の10問・進め方を示す。公開するかどうかは `hasPlanner(content.exam.exam)` だけで決める。

- **日程**: `src/shared/ap-schedule.ts` が、申込受付・科目A・科目B を期間の重なる独立した 3 状態で持つ。現在時刻は引数だけで受け取り、リクエストや環境変数からは変えられない。同じ日程を `content/ap/resources.json` の `examSchedule` にも書き、単体テストで一致を確かめる。日程が変わったら両方を直す。
- **計算と配分**: `src/shared/planner.ts` の純関数を、SSR・`/plan.js`・アプリが共用する。`planDeckSpec` が 10 問の枠を決め、画面の内訳と実際の出題を同じ結果から作る。比率と収録数はビルド時に問題データから数える。比率は本アプリの模擬試験の構成で、本試験の比率ではない。
- **守る条件**: 科目B を含む 10 問には情報セキュリティを必ず 1 問以上入れる。技術要素（情報セキュリティを含む）は「やらないこと」に出さない。記述のセルフ採点は科目B だけで 2 問、両方で 1 問に固定する。
- **表示**: `src/shared/plan-view.ts` の同じ木構造を、SSR は文字列に、ブラウザは DOM にする。URL と `sessionStorage` の値は必ず `parsePlannerQuery` を通し、`innerHTML` には渡さない。JavaScript がなくても、既定の計画と日程を読める。
- **共有 URL**: 許可した 6 項目（`exam`・`date`・`bdate`・`min`・`lvl`・`weak`）だけで作り直す。計測用のクエリは残さない。
- **アプリ側**: `src=plan` の指定は `hashchange` でも処理する（ほかの指定は従来どおり画面を切り替えるだけ）。10 問と大分類に固定し、`count` などほかの値は使わない。解き終えた記録の `detail` に `source: 'plan'` と `answeredAll` を加える。

### 公開 URL と HTTPS

- canonical・`og:url`・JSON-LD・サイトマップの URL は `exam.json` の `publicUrl` だけから作る。リクエストのホストは使わない。`publicUrl` は `npm run validate` で検証する。
- `publicUrl` のホストへの平文 HTTP は、API を含めて 301 で HTTPS へ転送する。同じホストの HTTPS 応答にだけ `Strict-Transport-Security` を付ける。`localhost` などほかのホストは対象外。

### キャッシュ

| 対象 | `Cache-Control` | 備考 |
| --- | --- | --- |
| `/`, `/guide`, `/plan`, `/q/:id`, `/topics/:id`, `/app.js`, `/app.css`, `/plan.js`, `/manifest.webmanifest`, `/sources.md`, `/api/content` | `public, no-cache` | `ETag` が一致すれば 304。版なし URL なので毎回再検証し、問題・画面・採点の版ずれを防ぐ |
| `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/icon.svg`, `/og-card.png`, `/plan-og-card.png` | `public, max-age=3600` | `ETag` が一致すれば 304 |
| `/index.html`・末尾スラッシュの 308 / `/favicon.ico` | `public, max-age=3600` / `public, max-age=86400` | `ETag` なし |
| 上記以外（ヘルス・認証・進捗・書き込み・エラー・HTTPS 転送） | `no-store` | `ETag` なし。認証を通る API は 401 / 503 を含めて `Vary: Authorization` を付ける |

- `/api/content` と `/sources.md` には `X-Robots-Tag: noindex` を付ける。
- `ETag` はビルドハッシュと資源名から作る。応用情報の `/guide` と `/plan` は時刻で内容が変わるため、日本時間の日付と申込状態も加える（例: `"<ハッシュ>-plan-2027-01-27-open"`）。ほかの試験の `/guide` には加えない。ビルドハッシュは Worker を仮のハッシュで一度バンドルした出力の SHA-256 で、問題・画面・Worker のどれを変えても変わる。

### 画面とリンクの制約

- 文字と背景のコントラスト比は、明暗どちらの配色でも 4.5:1 以上にする。白文字の背景は `--brand-fill`・`--danger-fill`、リンクは `--link` を使い、`themeColor` を直接使わない。E2E は各ページの対象要素が 1 件以上あることも確かめる。
- アプリ画面で、ナビの外に新しく置くリンクの名前には、ナビの項目名と「学習」「模擬」「進捗」を含めない（E2E の部分一致ロケーターと衝突するため）。ホームの出典リンクは原典名に「シラバス」を含む既存の例外で、E2E はナビ内に絞って操作する。姉妹アプリ名は `npm run validate` で検証する。
- `exam.json` の SEO・法務項目には、試験実施団体との関係を誤認させる語（`src/shared/seo.ts` の `FORBIDDEN_LEGAL_WORDS`）を使わない。OGP カードの英字も同じ方針とし、色面には `/icon.svg` と同じ略号だけを描く。団体名は、無関係であることを示す小さな文にだけ書く。
- CSP を緩めないため、インラインの `style` と実行可能な `script` は使わない。合格プランナーだけは、同じ Origin の `/plan.js` を読み込む。

## 4. D1 スキーマ

- `attempts(id, exam, question_id, mode, correct, choice, self_score, elapsed_ms, created_at)`
- `srs_state(exam, question_id, ease, interval_days, repetitions, due_at, lapses, last_result, last_seen_at, first_correct_at)` PK(exam, question_id)
- `sessions(id, exam, kind, mock_id, started_at, finished_at, total, correct, score_ratio, passed, detail_json)`
- `retention_checks(id, exam, question_id, gap_days, correct, created_at)`

## 5. 学習ロジック（src/shared）

- **SM-2 簡易版**: 品質 q（0〜5）。不正解=1（自信なし正解=3、正解=4、即答かつ正解=5）。q<3 で repetitions=0・interval=1日・lapses+1。ease は SM-2 式で更新し下限 1.3。間隔は 36,500 日（約 100 年）を上限とする。間違えた問題は翌日に復習キューへ。
- **復習キュー**: due_at <= now の問題。間違い回数・期限超過日数で優先順位付け。
- **定着チェック**: 「最後に正解してから N 日以上（既定 7 日、選択式 3/7/14/30）経過した問題」を、ヒント・解説なしで再出題し、`retention_checks` に記録。定着率 = 再テスト正解率（期間別）。
- **集計の場所**: 弱点分析・スコア推移・定着率はクライアントが `/api/progress` の生データ（またはローカル履歴）から計算する。Worker は保存と SRS 更新のみ（D1 の 1 回の呼び出しあたりクエリ数を抑えるため、読み出し 1 回＋書き込みは batch）。
- **弱点分析**: 小分類/学習目的・中分類・大分類ごとに 解答数・正答率・直近10回正答率・定着率 を集計。正答率が低く解答数が十分なトピックを「弱点」として上位表示し、そのトピックの練習へ1タップで移動。
- **模擬試験**: exam.json の構成比（weight もしくは count）に従い、section と `types`（省略時は mcq/multi、セルフ採点は self）で絞った verified 問題から重複なく抽出。不足分は同じ科目・形式の他分野から補う。タイマー付き、途中で解説は出さず最後に採点、分野別スコア表示、合否目安。AP 科目Bは選択式の `ap-B-case` と記述式の `ap-B-self` を分離する。
- **複数選択（type=multi）**: 4〜5択で正解インデックスを昇順配列で持つ。指定数を選んで解答し、集合が完全一致した場合だけ正解。
- **ブックマーク**: 問題 ID の配列を `cert-study:<exam>:bookmarks` に保存する（端末内のみ。D1 と API には載せない）。別のタブの変更を消さないよう書き込みの直前に読み直す。非公開になった問題の ID は保存値に残し、件数と絞り込みからは除く。
- **セルフ採点（type=self）**: 自由記述 → 模範解答と採点観点を表示 → 自己評価（0/1/2 = できなかった/一部/できた）。q へ変換（0→1, 1→3, 2→4。2 かつ解答 15 秒以内なら 5。選択式も同じ基準）。

### 履歴の書き出し・復元・取り込み

- **書き出し**: `/api/progress` と同じ項目に `schemaVersion`・`exam`・`source`・`bookmarks` を加える。付加情報のない旧形式も復元できる。
- **復元（ローカル保存のみ）**: 検証は `src/shared/backup.ts`。次の 2 段階に分ける。
  - 形式の違反（壊れた JSON、`__proto__` などのキー、別の試験、未知の版、架空の日付、上限超過）は 1 件でも全体を拒否する。上限は 10 MiB・解答 50,000・セッション 10,000・ブックマーク 5,000。
  - 現在の問題と合わない記録（公開終了、正答の修正、未知の模擬試験）は、その記録だけを除き、件数を確認画面と完了後に示す。
- 日時は UTC 表記にそろえる。復習状態はファイルの値を使わず、解答から計算し直す。履歴とブックマークの保存は、片方が失敗したら両方を元に戻す。
- サーバー保存の書き出しには「自信なし」と定着チェックの間隔がない（D1 の解答に列がない）。間隔は `retentionChecks` から補い、「自信なし」は戻せないことを画面で知らせる。
- **サーバーへの取り込み**: `/api/import` は重複を除かないため、クライアントが直前の `/api/progress` との差分だけを送る。差分がなければ送らない。
- **残る制約**
  - 二重送信の防止は同じタブの中だけで働く。複数のタブや端末から同時に取り込むと、両方が同じ差分を送り、履歴が重複しうる。
  - サーバーの最新の記録より古い解答を取り込むと、現在の復習状態にその解答を後から適用する（従来と同じ）。
  - 復元の前から開いていた別のタブは、再読み込みするまで古い履歴を持つ。そのタブで解答すると、復元した履歴を上書きする。

## 6. 画面（日本語・モバイルファースト）

ホーム（今日の復習数、定着率、連続学習日数、各モードへのボタン） / シラバス（ツリー、各ノードの問題数と正答率、そこから練習開始） / 練習（トピック・難易度・未回答のみ等で絞り込み、1問ずつ即時解説） / 復習（SRS 期限到来分） / 定着チェック / 模擬試験（タイマー・見直しフラグ・結果） / 分析（弱点・分野別グラフ・スコア推移） / 設定（トークン、定着チェック間隔、データ書き出し/リセット、出典とバージョン）。応用情報だけは、ホームと設定に合格プランナー（`/plan`）へのリンクを置く。

## 7. 制約・方針

- 無料枠のみ（Workers Free + D1 Free）。外部 API・有料 AI API は使わない。
- 応用情報 科目B は長文記述式のため、短い事例の選択式と記述セルフ採点で練習する（本試験同等ではない）。
- コンテンツは `status: verified` のみ配信。不確実な問題は `flagged` にして除外。
