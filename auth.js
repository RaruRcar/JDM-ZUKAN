// ===== ログインの仕組み（Firebase Authentication を使う）=====
// app.js から使えるように、window.jdmAuth に機能をまとめて置く。
// ログイン状態が変わるたびに 'jdm-auth-changed' という合図を出す（app.js がそれを聞いて画面を変える）。
// パスワードは Google（Firebase）が預かり、このアプリや中継サーバーは見ない。

import { firebaseConfig } from './firebase-config.js?v=0.29';

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0'; // Firebase の部品（版の番号を固定しておく）
const notify = () => window.dispatchEvent(new CustomEvent('jdm-auth-changed'));

const configured = !!(firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId
  && !String(firebaseConfig.apiKey).startsWith('ここに'));

if (!configured) {
  // まだ Firebase の設定が貼られていない（アカウント機能は準備中として表示する）
  window.jdmAuth = { configured: false, ready: true };
  notify();
} else {
  try {
    const { initializeApp } = await import(`${SDK}/firebase-app.js`);
    const A = await import(`${SDK}/firebase-auth.js`);
    const app = initializeApp(firebaseConfig);
    const auth = A.getAuth(app);
    auth.languageCode = 'ja'; // 確認メールや再設定メールを日本語にする

    window.jdmAuth = {
      configured: true,
      ready: false,
      // 確認メールなどの送り主（Firebase が送る。名前は付けられないので、アプリの画面でこのアドレスを知らせる）
      mailFrom: `noreply@${firebaseConfig.projectId}.firebaseapp.com`,
      get user() { return auth.currentUser; },
      // 新しく作る → 確認メールを送る
      async signUp(email, password) {
        const credential = await A.createUserWithEmailAndPassword(auth, email, password);
        await A.sendEmailVerification(credential.user);
        return credential.user;
      },
      signIn: (email, password) => A.signInWithEmailAndPassword(auth, email, password),
      signOut: () => A.signOut(auth),
      resetPassword: (email) => A.sendPasswordResetEmail(auth, email),
      resendVerification: () => A.sendEmailVerification(auth.currentUser),
      // 確認メールのリンクを押したあと、最新の状態を読み直す（身分証明書も作り直す）
      async refresh() {
        await auth.currentUser.reload();
        await auth.currentUser.getIdToken(true);
        notify();
        return auth.currentUser;
      },
      getToken: () => auth.currentUser.getIdToken(),
      // アカウント削除の前に、本人確認としてパスワードをもう一度確かめる
      reauth: (password) => A.reauthenticateWithCredential(
        auth.currentUser, A.EmailAuthProvider.credential(auth.currentUser.email, password)),
      deleteUser: () => A.deleteUser(auth.currentUser),
    };
    A.onAuthStateChanged(auth, () => {
      window.jdmAuth.ready = true;
      notify();
    });
  } catch (error) {
    window.jdmAuth = { configured: true, ready: true, failed: true, error };
    notify();
  }
}
