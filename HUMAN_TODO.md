# HUMAN TODO

- [ ] AGENTS.md の「プロジェクト固有」と README.md の目的・受け入れ条件を記入する #p2 #docs
- [ ] 本番デプロイ前に、IPA・ISTQB®・JSTQB® の商標・著作権ガイドライン原典と `content/{fe,ap,jstqb}/exam.json` の免責・商標表記（権利者名・®表記）、OGP カード（`/og-card.png`）の英字を目視で照合する #p1 #legal
- [ ] 本番 3 Worker をデプロイし、Google Search Console に各サイトマップを登録する #p1 #release
- [ ] デプロイ後、3 サイトの問題ページを 1 件ずつ X の投稿画面に貼り、大きな画像のカードが出ることを確認する #p2 #release
- [ ] 合格プランナーを告知する前に、応用情報の Worker を本番へ反映し、`/plan`・`/guide`・`/plan-og-card.png` が 200 を返すことと、X の投稿画面で専用カードが出ることを読み取りだけで確認する #p1 #release
- [ ] IPA の日程が変わったら `src/shared/ap-schedule.ts` と `content/ap/resources.json` を直し、特別措置試験（2027-03-27）の後に `/plan` の扱いを決める #p2 #content
- [ ] 公開 30 日後に Search Console で 2 問以下の分野ページの未インデックス率を確認し、40% 以上なら 3 問以上への拡充かサイトマップからの除外を判断する #p2 #seo
- [ ] ASP（もしもアフィリエイト / A8.net 等）の審査・承認完了後に、content/{fe,ap,jstqb}/resources.json の pending_human_approval スロットへ承認済み affiliateUrl・approvedAt・approvedBy を登録して /guide の商用枠と PR 表示を有効化する #p2 #monetization
- [ ] 2027年1月上旬以降に公開される IPA 新試験制度シラバス正式版（Ver.2.1.0）を確認し、fe-study の表記差分および ap-study の高度情報技術試験（MG/DA/SY）向け展開方針を判断する #p2 #content
- [ ] 通知を使う場合だけ Discord Webhook を作成し、実行環境の DISCORD_WEBHOOK_URL に設定する（リポジトリには保存しない） #p3 #discord
