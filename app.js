// ===== 画面の切り替え =====
// 下のタブを押すと、対応する画面(section)だけを表示する。

// ページ内のタブと画面をすべて取り出しておく
const tabs = document.querySelectorAll('.tab');
const screens = document.querySelectorAll('.screen');

// 指定したidの画面だけを表示する関数
function showScreen(screenId) {
  // 画面：idが一致するものだけ is-active を付け、それ以外からは外す
  screens.forEach((screen) => {
    screen.classList.toggle('is-active', screen.id === screenId);
  });
  // タブ：押されたタブだけを強調表示する
  tabs.forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.screen === screenId);
  });
}

// 各タブに「押されたら showScreen を呼ぶ」という動きを登録する
tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    showScreen(tab.dataset.screen); // data-screen に書いたidを渡す
  });
});
