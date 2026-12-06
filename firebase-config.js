// ===== Firebase の設定 =====
// Firebase コンソール →（歯車）プロジェクトの設定 →「マイアプリ」のウェブアプリ →「SDK の設定と構成」→「構成」
// に出てくる値を、下の '…' の中にそれぞれ貼り付ける。
// この値は秘密ではない（Firebase の説明でも、コードに書いてよいとされている）。公開リポジトリに入れて大丈夫。
// ※ 中継サーバーの APIキー（ANTHROPIC_API_KEY）や管理者の合言葉は、ここには絶対に書かない。

export const firebaseConfig = {
  apiKey: 'AIzaSyATh2ibjUivDRSPKkQJGq3D164l6tw5UrU',
  authDomain: 'jdm-zukan.firebaseapp.com',
  projectId: 'jdm-zukan',
  appId: '1:770008797390:web:e2a56fb5a9e7989a9ac09f',
};
