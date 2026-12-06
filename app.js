// ===== エラーを画面に表示する仕組み =====
// スマホには開発者ツールがないので、エラーが起きたら内容を画面の赤い枠に出す。
const errorBox = document.getElementById('error-box');

function showError(message) {
  errorBox.textContent = `エラー：${message}`;
  errorBox.hidden = false;
}

// プログラムの書き間違いなど、予想外のエラーを拾う
window.addEventListener('error', (event) => {
  showError(`${event.message}（${event.filename}の${event.lineno}行目）`);
});
// 「await」を使う処理の中で起きたエラーを拾う
window.addEventListener('unhandledrejection', (event) => {
  showError(String(event.reason));
});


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


// ===== ステップ3：撮影と画像の縮小 =====
// スマホの写真はとても大きい（例：4032×3024）ので、長い辺を MAX_SIZE まで縮める。
// 理由：AIに送るデータ量が減り、送信が速くなり、AIの料金も下がるため。
// さらに、canvas で描き直すと写真に埋め込まれた位置情報（GPS）などが消える。
const MAX_SIZE = 1024;

const cameraInput = document.getElementById('camera-input');
const libraryInput = document.getElementById('library-input');
const cameraLabel = document.getElementById('camera-label');
const photoArea = document.getElementById('photo-area');
const photoCanvas = document.getElementById('photo-canvas');
const photoInfo = document.getElementById('photo-info');

// 縮小した後の写真を入れておく箱。ステップ4（ぼかし）とステップ6（AIへ送る）で使う
let currentPhoto = null;
// 写真の出どころ（'camera' か 'library'）。後で「アプリで撮った写真だけ数える」などに使える
let currentSource = null;

// 2つのボタンのどちらでも、写真が来たら同じ処理（handlePhoto）を動かす
cameraInput.addEventListener('change', () => handlePhoto(cameraInput, 'camera'));
libraryInput.addEventListener('change', () => handlePhoto(libraryInput, 'library'));

// 写真が撮られた（選ばれた）ときに動く処理
async function handlePhoto(input, source) {
  const file = input.files[0];
  if (!file) return; // 撮影や選択をキャンセルしたときは何もしない

  // まず「処理中」と表示して、反応があったことがわかるようにする
  photoInfo.textContent = '写真を読み込んでいます…';
  photoArea.hidden = false;

  try {
    // 1. 写真のファイルを画像として読み込む
    const img = await loadImage(file);

    // 2. 縮小後の大きさを計算する
    const size = fitSize(img.naturalWidth, img.naturalHeight, MAX_SIZE);

    // 3. canvas にその大きさで描く（ここで縮小される）
    photoCanvas.width = size.width;
    photoCanvas.height = size.height;
    const ctx = photoCanvas.getContext('2d');
    ctx.drawImage(img, 0, 0, size.width, size.height);

    // 4. canvas の絵を JPEG（画質85%）のデータに変換して保存しておく
    currentPhoto = await canvasToBlob(photoCanvas, 'image/jpeg', 0.85);
    currentSource = source;

    // 5. 結果を画面に表示する（縮小できたか確認するため、前後の大きさも出す）
    const sourceName = source === 'camera' ? 'カメラ' : 'アルバム';
    photoInfo.textContent =
      `【${sourceName}】元の写真：${img.naturalWidth}×${img.naturalHeight}（${formatKB(file.size)}）` +
      ` → 縮小後：${size.width}×${size.height}（${formatKB(currentPhoto.size)}）`;
    cameraLabel.textContent = '撮り直す';
  } catch (error) {
    // 読み込みに失敗したとき（対応していない画像形式など）は、理由と形式を表示する
    photoInfo.textContent =
      `写真を読み込めませんでした：${error.message}（形式：${file.type || '不明'}）`;
  } finally {
    // 同じ写真をもう一度選んでも反応するように、選択状態を空に戻す
    input.value = '';
  }
}

// 写真ファイルを <img> として読み込む関数（読み込みが終わるまで待てるように Promise で包む）
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file); // ファイルを一時的なURLにする
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url); // 使い終わった一時URLを片付ける
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('画像として読み込めない形式です'));
    };
    img.src = url;
  });
}

// 縦横の比率を保ったまま、長い辺が max 以下になる大きさを計算する関数
function fitSize(width, height, max) {
  if (width <= max && height <= max) {
    return { width, height }; // もともと小さければそのまま
  }
  const scale = max / Math.max(width, height); // 例：1024 ÷ 4032 ≒ 0.254
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}

// canvas の絵を画像データ(Blob)に変換する関数
function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('画像の変換に失敗しました'));
      }
    }, type, quality);
  });
}

// バイト数を「○○KB」の表記にする関数
function formatKB(bytes) {
  return `${Math.round(bytes / 1024)}KB`;
}
