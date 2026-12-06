# JDM図鑑（試作）

車の写真を撮ると、AIが車種を判定して自分の図鑑に登録するWebアプリの試作版。

## ファイル

| ファイル | 役割 |
| --- | --- |
| index.html | 画面の部品（撮影・判定結果・図鑑の3画面と下のタブ） |
| style.css | 見た目（色・大きさ・配置） |
| app.js | 動き（タブ切り替え、撮影と縮小、ナンバーぼかし） |
| terms.html | 利用規約・プライバシーポリシー・お問い合わせ |
| admin.html | 管理ページ（運営者用。合言葉がないと使えない） |
| auth.js | ログインの仕組み（Firebase） |
| firebase-config.js | Firebase の設定（秘密ではない値） |
| worker/worker.js | AI中継サーバー（Claude APIを呼ぶ。Cloudflare Workers に貼り付けて使う。GitHub Pages では動かない） |

## 進み具合

- [x] ステップ2：画面の骨組み
- [x] ステップ3：撮影と画像の縮小
- [x] ステップ4：ナンバーぼかし（手動）
- [ ] ステップ5：車種データ（10車種）
- [x] ステップ6：AIの中継サーバー（Cloudflare Workers + Claude API）
- [x] ステップ7：判定結果の画面
- [x] ステップ8：図鑑に保存（自分で入力／AIの候補から）
- [x] 追加：車種名から、図鑑ページ（ひとことで・5角形グラフ・特徴・性能表）をAIで作る。同じ車種は使い回して0円
- [x] A：AIの回数制限（1人1日30回・全体100回。KV の LIMITS）
- [x] C：図鑑の公開（v0.11）
- [x] 一般公開の準備（v0.12）：みんなタブ・通報・管理ページ・規約
- [ ] アカウント（v0.13）— Firebase と D1 の設定が必要（下の「設定」を見る）
  - メール＋パスワードでログイン（Firebase Authentication）。確認メール・パスワード再設定・アカウント削除あり
  - ログインすると図鑑全体をサーバーにバックアップ（文字は D1、写真は KV）。別のスマホでログインすると戻る
  - 公開・みんなの投稿・通報・管理ページを D1 に移した（引き継ぎコードは廃止）
- [x] 写真の保存方法を変更・写真の圧縮（v0.14）— iPhoneのEdge・Chromeで写真が読めなくなる問題の対策。画質85%→75%

## 設定（Cloudflare の jdm-zukan-ai）

| 名前 | 種類 | 中身 |
|---|---|---|
| ANTHROPIC_API_KEY | Secret | Claude の APIキー |
| ADMIN_TOKEN | Secret | 管理ページの合言葉（64文字） |
| FIREBASE_PROJECT_ID | 変数（Text） | Firebase のプロジェクトID |
| LIMITS | KV | jdm-zukan-limits（AIの回数制限） |
| PUBLIC | KV | jdm-zukan-public（写真） |
| DB | D1 | jdm-zukan-db（アカウント・図鑑・公開・通報。表は自動で作られる） |

アプリ側は firebase-config.js に Firebase の設定を貼る（秘密ではない値）。

## 注意

- APIキーなどの秘密の情報は、このリポジトリに絶対に書かない（公開リポジトリなので誰でも読める）。
