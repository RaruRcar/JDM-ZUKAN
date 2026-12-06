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

// ステップ4で使う箱
let baseCanvas = null;     // ぼかす前の元絵（縮小済み）
let blurRects = [];        // ぼかした四角の一覧。{x, y, w, h} の形で入る
let blurConfirmed = false; // 「ぼかしを確定」を押したかどうか。AIに送る前に必ず確認する
const blurStatus = document.getElementById('blur-status');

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

    // 3. 縮小した写真を「元絵」として保存用の canvas に描く（ここで縮小される）
    //    ぼかしは毎回この元絵の上からかけ直すので、元絵は別に取っておく
    baseCanvas = document.createElement('canvas');
    baseCanvas.width = size.width;
    baseCanvas.height = size.height;
    baseCanvas.getContext('2d').drawImage(img, 0, 0, size.width, size.height);

    // 画面に表示する canvas も同じ大きさにして、元絵を写す
    photoCanvas.width = size.width;
    photoCanvas.height = size.height;
    blurRects = []; // 新しい写真なので、ぼかしの記録は空にする
    setConfirmed(false);
    redraw();
    blurStatus.textContent = 'まだぼかしは確定していません。';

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

// ===== ステップ4：ナンバーを手動でぼかす =====
// 指で四角を描く → 離すとその範囲にモザイク → 「ぼかしを確定」でAIに送る写真を作り直す。

let dragStart = null; // 指を置いた位置（なぞっていないときは null）

// 画面上の指の位置を、canvas の中の画素の位置に変換する関数
// （canvas は画面幅に合わせて伸び縮みして表示されているので、比率をかけて戻す）
function toCanvasPoint(event) {
  const box = photoCanvas.getBoundingClientRect();
  return {
    x: (event.clientX - box.left) * (photoCanvas.width / box.width),
    y: (event.clientY - box.top) * (photoCanvas.height / box.height),
  };
}

// 2つの点から、左上の位置と幅・高さの形の四角を作る関数（どの向きになぞっても同じになる）
function makeRect(a, b) {
  // 写真の外まではみ出した分は、写真の端で切りそろえる
  const left = Math.max(0, Math.min(a.x, b.x));
  const top0 = Math.max(0, Math.min(a.y, b.y));
  const right = Math.min(photoCanvas.width, Math.max(a.x, b.x));
  const bottom = Math.min(photoCanvas.height, Math.max(a.y, b.y));
  return {
    x: left,
    y: top0,
    w: Math.max(0, right - left),
    h: Math.max(0, bottom - top0),
  };
}

// 指を置いたとき
photoCanvas.addEventListener('pointerdown', (event) => {
  if (!baseCanvas) return; // 写真がまだないときは何もしない
  photoCanvas.setPointerCapture(event.pointerId); // 指が写真の外に出ても追いかける
  dragStart = toCanvasPoint(event);
});

// 指を動かしているとき：囲んでいる範囲を赤い枠で見せる
photoCanvas.addEventListener('pointermove', (event) => {
  if (!dragStart) return;
  redraw(makeRect(dragStart, toCanvasPoint(event)));
});

// 指を離したとき：その範囲をぼかしの一覧に加える
photoCanvas.addEventListener('pointerup', (event) => {
  if (!dragStart) return;
  const rect = makeRect(dragStart, toCanvasPoint(event));
  dragStart = null;
  if (rect.w > 10 && rect.h > 10) { // 小さすぎる四角は、タップの誤操作とみなして無視
    blurRects.push(rect);
    setConfirmed(false); // ぼかしを足したら、もう一度確定が必要
    blurStatus.textContent = `${blurRects.length}か所を囲みました。終わったら「ぼかしを確定」を押してください。`;
  }
  redraw();
});

// 「1つ戻す」：最後に囲んだ四角を取り消す
document.getElementById('undo-blur').addEventListener('click', () => {
  if (blurRects.length === 0) return;
  blurRects.pop();
  setConfirmed(false);
  blurStatus.textContent = `${blurRects.length}か所を囲んでいます。`;
  redraw();
});

// 「ぼかしを確定」：ぼかした状態の写真を、AIに送る写真として保存し直す
const confirmButton = document.getElementById('confirm-blur');
confirmButton.addEventListener('click', async () => {
  if (!baseCanvas) return;
  redraw(); // 赤い枠が残っていない状態で保存する
  currentPhoto = await canvasToBlob(photoCanvas, 'image/jpeg', 0.85);
  setConfirmed(true);
  blurStatus.textContent = blurRects.length === 0
    ? '確定しました（ぼかしなし）。ナンバーが写っていない写真のときだけ、この状態で使ってください。'
    : `確定しました（${blurRects.length}か所ぼかし済み）。この写真がAIに送られます。`;
  blurStatus.scrollIntoView({ behavior: 'smooth', block: 'center' }); // 確定の文が見える位置まで動かす
});

// 確定ボタンの見た目を切り替える関数（確定済みなら緑色で「確定済み」と表示する）
// あわせて「AIで判定する」ボタンを、確定済みのときだけ押せるようにする
function setConfirmed(done) {
  blurConfirmed = done;
  confirmButton.textContent = done ? '確定済み ✓' : 'ぼかしを確定';
  confirmButton.classList.toggle('is-done', done);
  sendButton.disabled = !done;
  manualButton.disabled = !done;
  sendStatus.textContent = done
    ? '知っている車なら「自分で車種を入力する」、わからなければ「AIで判定する」を選んでください。'
    : 'ナンバーをぼかして「ぼかしを確定」を押すと、次に進めます。';
}


// ===== ステップ7：AIで判定する =====
// ぼかし済みの写真を中継サーバー（Cloudflare Workers）に送り、返ってきた候補を表示する。
// 中継サーバーが Claude API を呼ぶ。APIキーは中継サーバーの中だけにあり、このファイルにはない。
const WORKER_URL = 'https://jdm-zukan-ai.easymicrosoft365.workers.dev/';

// 料金の目安を出すための、モデルごとの値段（100万トークンあたりのドル。[入力, 出力]）
// 出典：Claude API の公式ドキュメント（モデル一覧）。Haiku は「〜から」の最低価格
const PRICES = {
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
  'claude-haiku-5-5': [0.10, 0.50],
};
const YEN_PER_DOLLAR = 155; // 円に直すときの仮のレート

const sendButton = document.getElementById('send-ai');
const sendStatus = document.getElementById('send-status');
const resultEmpty = document.getElementById('result-empty');
const resultPhoto = document.getElementById('result-photo');
const resultNote = document.getElementById('result-note');
const candidatesList = document.getElementById('candidates');
const noneMatchButton = document.getElementById('none-match');
const pickStatus = document.getElementById('pick-status');
const resultUsage = document.getElementById('result-usage');

let selectedCandidate = null; // 「これにする」で選ばれた候補。ステップ8で図鑑に保存する

// 「AIで判定する」を押したとき
sendButton.addEventListener('click', async () => {
  if (!blurConfirmed || !currentPhoto) return; // ぼかし確定前は絶対に送らない

  sendButton.disabled = true;
  sendButton.textContent = '判定中…（10〜20秒ほどかかります）';
  sendStatus.textContent = '';

  // 60秒たっても返事がなければ中止する仕組み
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  try {
    const response = await fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: currentPhoto, // ぼかし済みの写真そのものを送る
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    }
    showResult(data);
    // 中継サーバーが教えてくれる「今日の残り回数」も表示する
    const remaining = response.headers.get('X-Remaining-Today');
    if (remaining !== null) resultUsage.textContent += `／今日の残り回数：${remaining}回`;
    showScreen('screen-result'); // 判定結果の画面に切り替える
  } catch (error) {
    sendStatus.textContent = error.name === 'AbortError'
      ? '時間がかかりすぎたので中止しました。もう一度試してください。'
      : `判定できませんでした：${error.message}`;
  } finally {
    clearTimeout(timer);
    sendButton.textContent = 'わからない車をAIで判定する';
    sendButton.disabled = !blurConfirmed;
  }
});

// 判定結果を画面に並べる関数
function showResult(data) {
  const result = data.result;
  resultEmpty.hidden = true;
  selectedCandidate = null;
  pickStatus.textContent = '';

  // 送った写真も一緒に表示する（前の写真の一時URLは片付ける）
  if (resultPhoto.src) URL.revokeObjectURL(resultPhoto.src);
  resultPhoto.src = URL.createObjectURL(currentPhoto);
  resultPhoto.hidden = false;

  // 候補の一覧を作り直す
  candidatesList.innerHTML = '';
  const candidates = result.is_car ? result.candidates : [];
  if (candidates.length === 0) {
    resultNote.textContent = `車を見つけられませんでした。${result.note || ''}`;
  } else {
    resultNote.textContent = result.note ? `AIのメモ：${result.note}` : '';
  }
  candidates.forEach((candidate, index) => {
    candidatesList.appendChild(makeCandidateCard(candidate, index));
  });
  noneMatchButton.hidden = candidates.length === 0;

  // 使ったトークン数と料金の目安
  resultUsage.textContent = makeUsageText(data.model, data.usage);
}

// 候補1つ分のカードを作る関数
// AIの答えは必ず textContent で入れる（innerHTML に入れると、変な文字列が来たときに危険なため）
function makeCandidateCard(candidate, index) {
  const confidence = Math.max(0, Math.min(100, Number(candidate.confidence) || 0));
  const card = makeElement('li', 'candidate');

  const head = makeElement('div', 'cand-head');
  head.appendChild(makeElement('span', '', `候補${index + 1}`));
  head.appendChild(makeElement('span', '', `確信度 ${confidence}%`));
  card.appendChild(head);

  card.appendChild(makeElement('div', 'cand-name', fullName(candidate.maker, candidate.name)));
  card.appendChild(makeElement('div', 'cand-meta',
    `型式：${candidate.model_code}／${candidate.period}／${candidate.years}`));

  const bar = makeElement('div', 'conf-bar');
  const fill = makeElement('div');
  fill.style.width = `${confidence}%`;
  bar.appendChild(fill);
  card.appendChild(bar);

  card.appendChild(makeElement('p', 'cand-reasons', `根拠：${candidate.reasons}`));
  if (candidate.used_text) {
    card.appendChild(makeElement('span', 'badge', 'エンブレムなどの文字も参考にしています'));
  }

  const pickButton = makeElement('button', 'small-button', 'これにする');
  pickButton.addEventListener('click', () => {
    selectedCandidate = candidate;
    // 選んだ候補の内容を入れた状態で、登録フォームを開く（中身は自分で直せる）
    openRegisterForm('ai', candidate);
  });
  card.appendChild(pickButton);
  return card;
}

// 「どれも違う」を押したとき：空の登録フォームを開いて、自分で入力してもらう
noneMatchButton.addEventListener('click', () => {
  selectedCandidate = null;
  openRegisterForm('manual', null);
});

// 使ったトークン数と料金の目安の文を作る関数
function makeUsageText(model, usage) {
  if (!usage) return '';
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const price = PRICES[model];
  if (!price) return `モデル：${model}／入力 ${input}・出力 ${output} トークン`;
  // 料金(ドル) ＝ 入力トークン数 × 入力単価 ÷ 100万 ＋ 出力トークン数 × 出力単価 ÷ 100万
  const dollars = (input * price[0] + output * price[1]) / 1000000;
  const yen = dollars * YEN_PER_DOLLAR;
  return `モデル：${model}／入力 ${input}・出力 ${output} トークン` +
    `／料金の目安 約${yen.toFixed(2)}円（1ドル${YEN_PER_DOLLAR}円で計算）`;
}

// HTMLの部品を作る小さな関数（タグ名、クラス名、中の文字）
function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// 写真を描き直す関数：元絵 → 各四角にモザイク → （なぞり中なら）赤い枠
function redraw(previewRect) {
  const ctx = photoCanvas.getContext('2d');
  ctx.drawImage(baseCanvas, 0, 0);
  blurRects.forEach((rect) => pixelate(ctx, rect));
  if (previewRect) {
    ctx.strokeStyle = '#e63946';
    ctx.lineWidth = 4;
    ctx.strokeRect(previewRect.x, previewRect.y, previewRect.w, previewRect.h);
  }
}

// 四角の範囲にモザイクをかける関数
// しくみ：範囲をいったん粗い小さな絵に縮め、それを引き伸ばして戻すと、大きなマス目になる
function pixelate(ctx, rect) {
  // マス目の大きさ：最低16画素。四角の短い辺の1/3以上にして、文字が読めないくらい粗くする
  const block = Math.max(16, Math.round(Math.min(rect.w, rect.h) / 3));
  const smallW = Math.max(1, Math.ceil(rect.w / block));
  const smallH = Math.max(1, Math.ceil(rect.h / block));

  const small = document.createElement('canvas');
  small.width = smallW;
  small.height = smallH;
  small.getContext('2d').drawImage(ctx.canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, smallW, smallH);

  ctx.imageSmoothingEnabled = false; // 引き伸ばすときに、なめらかにせずマス目のままにする
  ctx.drawImage(small, 0, 0, smallW, smallH, rect.x, rect.y, rect.w, rect.h);
  ctx.imageSmoothingEnabled = true;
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


// ===== ステップ8：図鑑に保存する =====
// 登録の入口は2つ：
//   ・自分で車種を入力する（AIを使わないので無料。知っている車はこちら）
//   ・AIの候補から「これにする」を選ぶ（中身はフォームで直せる）
// 保存先は IndexedDB（ブラウザの中にある、写真も保存できるデータベース）。

const DB_NAME = 'jdm-zukan';
const STORE_NAME = 'entries';

const manualButton = document.getElementById('manual-entry');
const registerForm = document.getElementById('register-form');
const registerPhoto = document.getElementById('register-photo');
const registerMethod = document.getElementById('register-method');
const zukanList = document.getElementById('zukan-list');
const zukanEmpty = document.getElementById('zukan-empty');
const zukanCount = document.getElementById('zukan-count');

let registerSource = 'manual'; // 'manual'（自分で入力）か 'ai'（AIの候補から）
let registerCandidate = null;  // AIの候補から来たときの、その候補
let detailEntryId = null;      // 詳しいページで表示中の記録の番号
let shownUrls = [];            // 一覧の写真用に作った一時URL（作り直すときに片付ける）

// フォームの入力欄を名前で取り出す関数
// （registerForm.name と書くと、入力欄ではなくフォーム自身の名前が返ってしまうため、この方法を使う）
function field(fieldName) {
  return registerForm.elements.namedItem(fieldName);
}

// 「自分で車種を入力する」を押したとき
manualButton.addEventListener('click', () => {
  if (!blurConfirmed || !currentPhoto) return;
  openRegisterForm('manual', null);
});

// 登録フォームを開く関数。AIの候補から来たときは、その内容を最初から入れておく
function openRegisterForm(source, candidate) {
  registerSource = source;
  registerCandidate = candidate;
  registerForm.reset();
  if (candidate) {
    field('maker').value = candidate.maker || '';
    field('name').value = stripMaker(candidate.maker, candidate.name); // 車名の頭にメーカー名が付いていたら外す
    field('model_code').value = candidate.model_code === '不明' ? '' : (candidate.model_code || '');
    field('period').value = candidate.period || '不明';
    field('years').value = candidate.years === '不明' ? '' : (candidate.years || '');
  }
  registerMethod.textContent = source === 'ai'
    ? 'AIの候補を入れてあります。違うところは直してから登録してください。'
    : '車種を入力してください。メーカーと車名だけでも登録できます。';
  setPhoto(registerPhoto, currentPhoto);
  showScreen('screen-register');
}

// 「やめる」：撮影の画面に戻る
document.getElementById('register-cancel').addEventListener('click', () => {
  showScreen('screen-camera');
});

// 「図鑑に登録」：入力内容と写真を保存する
registerForm.addEventListener('submit', async (event) => {
  event.preventDefault(); // フォームの標準の動き（ページの再読み込み）を止める
  const entry = {
    createdAt: new Date().toISOString(), // 登録した日時
    photo: currentPhoto,                  // ぼかし済みの写真（Blob）
    photoSource: currentSource,           // 'camera' か 'library'
    method: registerSource,               // 'manual' か 'ai'
    maker: field('maker').value.trim(),
    name: field('name').value.trim(),
    model_code: field('model_code').value.trim(),
    period: field('period').value,
    years: field('years').value.trim(),
    place: field('place').value.trim(),
    memo: field('memo').value.trim(),
    // AIの候補から来た場合は、AIの判定内容も一緒に残す（あとで精度を調べるため）
    ai: registerCandidate ? {
      maker: registerCandidate.maker,
      name: registerCandidate.name,
      model_code: registerCandidate.model_code,
      confidence: registerCandidate.confidence,
    } : null,
  };
  try {
    await dbAdd(entry);
    await renderZukan();
    showScreen('screen-zukan');
  } catch (error) {
    showError(`保存できませんでした：${error.message}`);
  }
});

// 図鑑の一覧を作り直す関数
async function renderZukan() {
  const entries = await dbGetAll();
  entries.reverse(); // 新しく登録したものを上にする

  shownUrls.forEach((url) => URL.revokeObjectURL(url)); // 前の一時URLを片付ける
  shownUrls = [];
  zukanList.innerHTML = '';

  zukanEmpty.hidden = entries.length > 0;
  zukanCount.textContent = entries.length > 0 ? `${entries.length}台` : '';

  updateShareBox(); // 公開図鑑のリンクを表示する（公開したことがある人だけ）

  entries.forEach((entry) => {
    const card = makeElement('li', 'zukan-card');
    const img = document.createElement('img');
    img.alt = entry.name;
    img.src = makeUrl(entry.photo);
    card.appendChild(img);

    const text = makeElement('div', 'card-text');
    text.appendChild(makeElement('div', 'card-name', entry.name));
    text.appendChild(makeElement('div', '', entry.maker));
    text.appendChild(makeElement('div', '', formatDate(entry.createdAt)));
    card.appendChild(text);

    card.addEventListener('click', () => openDetail(entry));
    zukanList.appendChild(card);
  });
}

// 1台分の詳しいページを開く関数
function openDetail(entry) {
  detailEntryId = entry.id;
  detailEntry = entry;
  setPhoto(document.getElementById('detail-photo'), entry.photo);
  document.getElementById('detail-title').textContent = fullName(entry.maker, entry.name);
  document.getElementById('detail-sub').textContent =
    [entry.model_code, entry.period !== '不明' ? entry.period : '', entry.years]
      .filter(Boolean).join('／');
  renderSpec(entry); // AIで作った図鑑データがあれば表示する
  renderPublish(entry); // 公開の状態と、公開する／やめるボタン

  const rows = [
    ['型式', entry.model_code || '—'],
    ['前期・中期・後期', entry.period],
    ['年代', entry.years || '—'],
    ['どこで見たか', entry.place || '—'],
    ['登録日', formatDate(entry.createdAt)],
    ['登録のしかた', entry.method === 'ai' ? 'AIの候補から' : '自分で入力'],
    ['写真', entry.photoSource === 'camera' ? 'アプリで撮影' : 'アルバムから'],
    ['メモ', entry.memo || '—'],
  ];
  if (entry.ai) {
    rows.push(['AIの判定', `${fullName(entry.ai.maker, entry.ai.name)}（${entry.ai.model_code}）確信度${entry.ai.confidence}%`]);
  }

  const tbody = document.getElementById('detail-rows');
  tbody.innerHTML = '';
  rows.forEach(([label, value]) => {
    const tr = document.createElement('tr');
    tr.appendChild(makeElement('th', '', label));
    tr.appendChild(makeElement('td', '', value));
    tbody.appendChild(tr);
  });
  showScreen('screen-detail');
}

document.getElementById('detail-back').addEventListener('click', () => {
  showScreen('screen-zukan');
});

// 「この記録を削除」：確認してから消す
document.getElementById('detail-delete').addEventListener('click', async () => {
  if (detailEntryId === null) return;
  if (!window.confirm('この記録を図鑑から削除します。元に戻せません。よろしいですか？')) return;
  await dbDelete(detailEntryId);
  detailEntryId = null;
  await renderZukan();
  showScreen('screen-zukan');
});

// <img> に写真（Blob）を表示する関数（前の一時URLは片付ける）
function setPhoto(img, blob) {
  if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
  const url = URL.createObjectURL(blob);
  img.dataset.url = url;
  img.src = url;
}

// 一覧用の一時URLを作って、あとで片付けられるように覚えておく関数
function makeUrl(blob) {
  const url = URL.createObjectURL(blob);
  shownUrls.push(url);
  return url;
}

// 日時を「2026/12/06」の形にする関数
function formatDate(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}


// ===== IndexedDB（ブラウザ内のデータベース）を使うための関数 =====
// IndexedDB は「待ち」が多い仕組みなので、Promise で包んで await で使えるようにする

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    // 初めて開いたときだけ、保存場所（ストア）を作る。id は自動で 1, 2, 3… と付く
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 1件追加する
async function dbAdd(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).add(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 全件取り出す
async function dbGetAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 1件削除する
async function dbDelete(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ページを開いたときに、保存済みの図鑑を表示する
renderZukan().catch((error) => showError(`図鑑を読み込めませんでした：${error.message}`));

// ブラウザに「このページのデータは消さないで」とお願いする（対応しているブラウザだけ）
if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist();
}


// ===== 追加機能：車名から、図鑑ページのデータをAIで作る =====
// 詳しいページの「AIで図鑑ページを作る」を押すと、中継サーバーの /spec に車名を送り、
// 性能表・特徴・5段階の目安を作ってもらう。写真は送らない（文字だけ）。
// 同じ車種の図鑑データがすでにあれば、AIを使わずにそれを使い回す（0円）。

const SPEC_URL = new URL('spec', WORKER_URL).toString();

const specButton = document.getElementById('spec-make');
const specStatus = document.getElementById('spec-status');
const specContent = document.getElementById('spec-content');
let detailEntry = null; // 詳しいページで表示中の記録

// 表に出す項目：[データの名前, 表の項目名, 一般の人向けの説明]
const SPEC_GROUPS = [
  ['基本のデータ', [
    ['grade', '対象グレード', 'この表の数値がどのグレードのものか'],
    ['sales_period', '販売期間', '新車で売られていた期間'],
    ['price_new', '新車価格', '発売当時の値段'],
    ['production', '生産台数', '作られた台数（少ないほどレア）'],
  ]],
  ['エンジンと走り', [
    ['engine', 'エンジン', 'エンジンの型式と形式'],
    ['displacement', '排気量', 'エンジンの大きさ。大きいほど力を出しやすい'],
    ['power', '最高出力', 'エンジンのパワーの最大値'],
    ['torque', '最大トルク', '加速の力強さ。大きいほど力強く進む'],
    ['@pwr', 'パワーウェイトレシオ', '1馬力あたりの車の重さ。小さいほど速い（車両重量÷最高出力でアプリが計算）'],
    ['drive', '駆動方式', 'どのタイヤを回して走るか（FR＝後輪、FF＝前輪、4WD＝4輪）'],
    ['transmission', '変速機', 'MT＝自分でギアを変える、AT＝自動'],
    ['zero_to_100', '0-100km/h加速', '止まった状態から時速100kmまでの時間（短いほど速い）'],
    ['top_speed', '最高速度', '出せる一番速いスピード'],
    ['fuel_economy', '燃費', '1Lのガソリンで走れる距離（測り方の名前つき）'],
  ]],
  ['大きさと重さ', [
    ['size', 'ボディサイズ', '全長×全幅×全高'],
    ['weight', '車両重量', '車の重さ（軽いほど身軽に走れる）'],
    ['seats', '乗車定員', '乗れる人数'],
  ]],
];

// 5角形グラフの項目：[データの名前, 表示名]
const RATING_AXES = [
  ['speed', '速さ'],
  ['economy', '燃費'],
  ['ease', '運転しやすさ'],
  ['practicality', '実用性'],
  ['rarity', 'めずらしさ'],
];

// 「AIで図鑑ページを作る」（または「作り直す」）を押したとき
specButton.addEventListener('click', () => makeSpec(false));

async function makeSpec(forceAi) {
  const entry = detailEntry;
  if (!entry) return;

  // 1. 同じ車種の図鑑データが、ほかの記録にすでにあれば使い回す（AIを呼ばないので0円）
  if (!forceAi) {
    const all = await dbGetAll();
    const same = all.find((other) => other.id !== entry.id && other.spec && carKey(other) === carKey(entry));
    if (same) {
      entry.spec = { ...same.spec, reused: true };
      await dbPut(entry);
      specStatus.textContent = '同じ車種の図鑑データがあったので、それを使いました（AIは使っていないので0円）。';
      renderSpec(entry);
      return;
    }
  }

  // 2. なければ AI に作ってもらう
  specButton.disabled = true;
  specButton.textContent = '作成中…（10〜20秒ほどかかります）';
  specStatus.textContent = '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(SPEC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        maker: entry.maker,
        name: entry.name,
        model_code: entry.model_code,
        period: entry.period,
        years: entry.years,
      }),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    }
    entry.spec = {
      result: data.result,
      model: data.model,
      usage: data.usage,
      ratingScale: data.ratingScale || 5, // 100点満点か、以前の5段階か
      createdAt: new Date().toISOString(),
    };
    await dbPut(entry); // 作った図鑑データを記録に保存する（次からはAIを呼ばない）
    const remaining = response.headers.get('X-Remaining-Today');
    specStatus.textContent = remaining !== null ? `AIの今日の残り回数：${remaining}回` : '';
    renderSpec(entry);
  } catch (error) {
    specStatus.textContent = error.name === 'AbortError'
      ? '時間がかかりすぎたので中止しました。もう一度試してください。'
      : `作れませんでした：${error.message}`;
  } finally {
    clearTimeout(timer);
    specButton.disabled = false;
    specButton.textContent = 'AIで図鑑ページを作る';
  }
}

// 車種の「見分け用の名前」を作る関数（空白や大文字小文字の違いは同じとみなす）
function carKey(entry) {
  const clean = (value) => String(value || '').replace(/\s/g, '').toLowerCase();
  return [entry.maker, entry.name, entry.model_code, entry.period].map(clean).join('|');
}

// 図鑑データを画面に表示する関数
function renderSpec(entry) {
  specContent.innerHTML = '';
  if (!entry.spec) {
    // まだ作っていない：ボタンだけ見せる
    specButton.hidden = false;
    specContent.hidden = true;
    specStatus.textContent = 'この車の性能や特徴を、AIがまとめます（1回1〜2円ほど）。';
    return;
  }
  specButton.hidden = true;
  specContent.hidden = false;
  const spec = entry.spec.result;

  // 注意書き（AIが作った下書きであること）
  specContent.appendChild(makeElement('p', 'ai-notice',
    'このページの内容はAIが作った下書きです。数値が間違っていることがあります。' +
    '「不明」はAIが確かな情報を持っていなかった項目です。'));

  // ひとことで
  specContent.appendChild(makeElement('h3', 'section-title', 'ひとことで'));
  specContent.appendChild(makeElement('p', 'summary-card', spec.summary));

  // 5角形のグラフ
  specContent.appendChild(makeElement('h3', 'section-title', 'この車の性格'));
  const scale = entry.spec.ratingScale || 5;
  specContent.appendChild(makeRadar(spec.ratings, scale));
  specContent.appendChild(makeElement('p', 'hint small', scale === 100
    ? 'すべての車を同じものさしで採点した100点満点の目安（AIの評価）です。速さは、レーシングカーが100点、高性能スポーツカーが60点くらいになるように採点しています。'
    : '以前の版で作った5段階の評価です。「AIでもう一度作り直す」を押すと、100点満点の評価になります。'));

  // 特徴
  if (spec.highlights && spec.highlights.length > 0) {
    specContent.appendChild(makeElement('h3', 'section-title', 'ここがポイント'));
    const list = makeElement('ul', 'highlight-list');
    spec.highlights.forEach((text) => list.appendChild(makeElement('li', '', text)));
    specContent.appendChild(list);
  }

  // 数字で見る（グループごとの表）
  specContent.appendChild(makeElement('h3', 'section-title', '数字で見る'));
  SPEC_GROUPS.forEach(([groupName, fields]) => {
    specContent.appendChild(makeElement('p', 'group-title', groupName));
    const table = makeElement('table', 'spec-table');
    const tbody = document.createElement('tbody');
    fields.forEach(([key, label, explain]) => {
      // 「@pwr」はAIの答えではなく、アプリが表の数値から計算する項目
      const value = key === '@pwr'
        ? powerWeightText(spec.specs)
        : (spec.specs && spec.specs[key]) || '不明';
      const tr = document.createElement('tr');
      const th = makeElement('th', '', label);
      th.appendChild(makeElement('small', '', explain));
      tr.appendChild(th);
      tr.appendChild(makeElement('td', value === '不明' ? 'unknown' : '', value));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    specContent.appendChild(table);
  });

  // 自信がない項目
  if (spec.uncertain) {
    specContent.appendChild(makeElement('h3', 'section-title', '確かでない点'));
    specContent.appendChild(makeElement('p', 'hint', spec.uncertain));
  }

  // 作った日・料金と、作り直すボタン
  const footer = makeElement('div', 'spec-footer');
  const madeBy = entry.spec.reused ? '同じ車種のデータを使い回し（0円）' : makeUsageText(entry.spec.model, entry.spec.usage);
  footer.appendChild(makeElement('p', 'hint small', `作成：${formatDate(entry.spec.createdAt)}／${madeBy}`));
  const redo = makeElement('button', 'small-button', 'AIでもう一度作り直す');
  redo.addEventListener('click', () => {
    if (window.confirm('AIで作り直します（1〜2円ほどかかります）。よろしいですか？')) makeSpec(true);
  });
  footer.appendChild(redo);
  specContent.appendChild(footer);
}

// 5角形のレーダーチャートを SVG で描く関数
function makeRadar(ratings, scale) {
  const NS = 'http://www.w3.org/2000/svg';
  const size = 340; // 項目名が左右ではみ出さないよう、少し広めの画用紙にする
  const center = size / 2;
  const radius = 90;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'radar');
  svg.setAttribute('role', 'img');

  // i番目の軸の上で、値 value（0〜scale）の位置を計算する
  // 角度は真上（-90度）から時計回りに 360÷5＝72度ずつ
  const point = (i, value) => {
    const angle = (-90 + i * 72) * Math.PI / 180;
    const r = radius * value / scale;
    return [center + r * Math.cos(angle), center + r * Math.sin(angle)];
  };
  const add = (tag, attrs) => {
    const el = document.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    svg.appendChild(el);
    return el;
  };

  // 目盛りの5角形（5本：100点満点なら20・40・60・80・100点）と軸の線
  for (let step = 1; step <= 5; step++) {
    const level = scale * step / 5;
    const pts = RATING_AXES.map((_, i) => point(i, level).join(',')).join(' ');
    add('polygon', { points: pts, fill: 'none', stroke: '#2f3640', 'stroke-width': 1 });
  }
  RATING_AXES.forEach((_, i) => {
    const [x, y] = point(i, scale);
    add('line', { x1: center, y1: center, x2: x, y2: y, stroke: '#2f3640', 'stroke-width': 1 });
  });

  // この車の値の5角形（0〜scale の範囲に収める）
  const values = RATING_AXES.map(([key]) => Math.max(0, Math.min(scale, Number(ratings?.[key]) || 0)));
  const shape = values.map((v, i) => point(i, v).join(',')).join(' ');
  add('polygon', { points: shape, fill: 'rgba(230,57,70,0.35)', stroke: '#e63946', 'stroke-width': 2 });

  // 項目名と数値
  RATING_AXES.forEach(([, label], i) => {
    const [x, y] = point(i, scale * 1.26); // 5角形の少し外側
    const text = add('text', {
      x, y, fill: '#f2f2f2', 'font-size': 13, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
    });
    text.textContent = `${label} ${values[i]}`;
  });
  svg.setAttribute('aria-label', RATING_AXES.map(([, label], i) => `${label}${values[i]}`).join('、'));
  return svg;
}

// 1件を上書き保存する（図鑑データを付け足したとき用）
async function dbPut(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}


// ===== 表示の小さな修正 =====
// AIが車名に「マツダ 787B」のようにメーカー名まで入れてくることがあるので、
// 表示するときに「マツダ マツダ 787B」と二重にならないようにする。

// 車名の先頭がメーカー名なら、その部分を取り除く関数
function stripMaker(maker, name) {
  const m = String(maker || '').trim();
  const n = String(name || '').trim();
  if (m && n.startsWith(m)) return n.slice(m.length).trim() || n;
  return n;
}

// 「メーカー 車名」の形の表示名を作る関数（二重にならない）
function fullName(maker, name) {
  return `${maker} ${stripMaker(maker, name)}`.trim();
}


// ===== パワーウェイトレシオ（1馬力あたりの重さ）を計算する =====
// AIの5段階や100点の評価は「感覚」なので、比べられる数字としてこれも出す。
// 計算：車両重量(kg) ÷ 最高出力(馬力)。例：1,400kg ÷ 280馬力 ＝ 5.0kg/馬力
function powerWeightText(specs) {
  const power = readNumber(specs?.power, /([\d.]+)\s*(馬力|PS|ps)/);
  const weight = readNumber(specs?.weight, /([\d.]+)\s*kg/);
  if (!power || !weight) return '不明';
  const ratio = weight / power;
  return `${ratio.toFixed(1)}kg/馬力（${weight.toLocaleString()}kg÷${power.toLocaleString()}馬力）`;
}

// 「1,410kg」のような文字列から、単位の直前の数字を取り出す関数（カンマは取り除く）
function readNumber(text, pattern) {
  const match = String(text || '').replace(/,/g, '').match(pattern);
  return match ? Number(match[1]) : null;
}



// ===== 機能C：図鑑を他の人に公開する =====
// ・1台ずつ「公開する」を選べる。公開すると、写真（ぼかし済み）と車の情報が中継サーバーに送られる。
// ・初めて公開したとき、サーバーから「公開ID」と「鍵」をもらい、このブラウザに保存する。
//   鍵は公開をやめるときに必要。ブラウザのデータを消すと鍵もなくなるので注意。
// ・場所は都道府県まで（または非公開）。メモは選んだときだけ公開する。
// ・公開図鑑は、リンク（?u=公開ID）を知っている人だけが見られる。表示は24時間後から。

const PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県',
  '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県',
  '大分県', '宮崎県', '鹿児島県', '沖縄県'];
const publishArea = document.getElementById('publish-area');
let justCreatedAccount = false; // 今、初めて公開した（公開IDと鍵ができた）ところか

// 公開ID・鍵・ニックネームを、このブラウザに保存・読み出しする（使えないブラウザでも止まらないように）
function loadAccount() {
  try {
    const saved = JSON.parse(localStorage.getItem('jdmzukan.account') || 'null');
    return saved && saved.userId && saved.token ? saved : null;
  } catch {
    return null;
  }
}
function saveAccount(account) {
  try {
    localStorage.setItem('jdmzukan.account', JSON.stringify(account));
  } catch {
    showError('公開用の鍵をこのブラウザに保存できませんでした（プライベートブラウズでは保存できません）');
  }
}

// 公開図鑑のリンク（今開いているページのアドレス ＋ ?u=公開ID）
function shareUrl(userId) {
  return `${location.origin}${location.pathname}?u=${userId}`;
}

// 図鑑タブの「あなたの公開図鑑」欄を更新する
function updateShareBox() {
  const account = loadAccount();
  const box = document.getElementById('share-box');
  box.hidden = !account;
  if (!account) return;
  document.getElementById('share-name').textContent = account.nickname || '';
  document.getElementById('share-url').value = shareUrl(account.userId);
}

document.getElementById('share-copy').addEventListener('click', async () => {
  const url = document.getElementById('share-url').value;
  try {
    await navigator.clipboard.writeText(url);
    document.getElementById('share-copy').textContent = 'コピーしました';
  } catch {
    document.getElementById('share-url').select(); // コピーできないブラウザでは、選んだ状態にする
  }
});
document.getElementById('share-open').addEventListener('click', () => {
  location.href = document.getElementById('share-url').value;
});

// 詳しいページの「公開」欄を作る
function renderPublish(entry) {
  publishArea.innerHTML = '';
  if (entry.public) {
    // すでに公開している
    const when = new Date(entry.public.publishAt);
    const shown = Date.now() >= entry.public.publishAt;
    publishArea.appendChild(makeElement('span', 'public-badge', shown ? '公開中' : '公開待ち'));
    publishArea.appendChild(makeElement('p', 'hint', shown
      ? `公開図鑑に表示されています（${formatDate(when.toISOString())}から）。`
      : `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')} から公開図鑑に表示されます。`));
    const stop = makeElement('button', 'small-button', '公開をやめる');
    stop.addEventListener('click', () => unpublishEntry(entry));
    publishArea.appendChild(stop);
    if (justCreatedAccount) {
      justCreatedAccount = false;
      publishArea.appendChild(makeHandoverBox(loadAccount(), true));
    }
    return;
  }
  // まだ公開していない：公開するボタン → 押すとフォームを出す
  publishArea.appendChild(makeElement('p', 'hint', 'この記録はあなたのスマホの中だけにあります。'));
  const open = makeElement('button', 'small-button', 'この記録を公開する');
  open.addEventListener('click', () => showPublishForm(entry));
  publishArea.appendChild(open);
}

// 公開するときのフォーム
function showPublishForm(entry) {
  const account = loadAccount();
  publishArea.innerHTML = '';
  const form = makeElement('form', 'publish-form');

  // ニックネーム（初めてのときだけ）
  if (!account) {
    const label = makeElement('label', '', 'ニックネーム（公開図鑑に表示されます。本名は使わない）');
    const input = document.createElement('input');
    input.type = 'text';
    input.name = 'nickname';
    input.maxLength = 20;
    input.placeholder = '例：JDM好きの高専生';
    label.appendChild(input);
    form.appendChild(label);
  }

  // 都道府県（初期設定は「公開しない」）
  const prefLabel = makeElement('label', '', '見た場所（都道府県まで）');
  const select = document.createElement('select');
  select.name = 'prefecture';
  select.appendChild(new Option('公開しない', ''));
  PREFECTURES.forEach((p) => select.appendChild(new Option(p, p)));
  prefLabel.appendChild(select);
  form.appendChild(prefLabel);

  // メモを公開するか（初期設定は公開しない）
  const memoLabel = makeElement('label', 'check');
  const memoCheck = document.createElement('input');
  memoCheck.type = 'checkbox';
  memoCheck.name = 'withMemo';
  memoLabel.appendChild(memoCheck);
  memoLabel.appendChild(makeElement('span', '', 'メモも公開する（個人が特定できることは書かない）'));
  form.appendChild(memoLabel);

  // 確認（チェックしないと公開できない）
  const okLabel = makeElement('label', 'check');
  const okCheck = document.createElement('input');
  okCheck.type = 'checkbox';
  okCheck.name = 'confirmed';
  okCheck.required = true;
  okLabel.appendChild(okCheck);
  okLabel.appendChild(makeElement('span', '',
    '写真のナンバーがぼかされていて、人の顔や家が分かるものが写っていないことを確認しました'));
  form.appendChild(okLabel);

  // 利用規約とプライバシーポリシーへの同意（チェックしないと公開できない）
  const termsLabel = makeElement('label', 'check');
  const termsCheck = document.createElement('input');
  termsCheck.type = 'checkbox';
  termsCheck.name = 'agreed';
  termsCheck.required = true;
  termsLabel.appendChild(termsCheck);
  const termsText = makeElement('span', '');
  const termsLink = makeElement('a', '', '利用規約とプライバシーポリシー');
  termsLink.href = 'terms.html';
  termsLink.target = '_blank';
  termsText.appendChild(termsLink);
  termsText.appendChild(document.createTextNode('に同意します'));
  termsLabel.appendChild(termsText);
  form.appendChild(termsLabel);

  form.appendChild(makeElement('p', 'hint small',
    '公開した車は24時間後に、リンクを知っている人だけが見られるようになります。「公開をやめる」でいつでも消せます。'));

  const row = makeElement('div', 'button-row');
  const cancel = makeElement('button', 'small-button', 'やめる');
  cancel.type = 'button';
  cancel.addEventListener('click', () => renderPublish(entry));
  const submit = makeElement('button', 'small-button is-primary', '公開する');
  submit.type = 'submit';
  row.appendChild(cancel);
  row.appendChild(submit);
  form.appendChild(row);
  const status = makeElement('p', 'hint');
  form.appendChild(status);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '送信中…';
    try {
      const nicknameInput = form.elements.namedItem('nickname');
      const body = {
        userId: account?.userId,
        token: account?.token,
        nickname: nicknameInput ? nicknameInput.value : undefined,
        photo: await blobToBase64(entry.photo),
        entry: {
          maker: entry.maker,
          name: stripMaker(entry.maker, entry.name),
          model_code: entry.model_code,
          period: entry.period,
          years: entry.years,
          prefecture: select.value,
          memo: memoCheck.checked ? entry.memo : '',
        },
      };
      const data = await postJson('publish', body);
      // 初めての公開なら、もらった公開IDと鍵を保存する
      if (data.token) {
        saveAccount({ userId: data.userId, token: data.token, nickname: data.nickname });
        justCreatedAccount = true; // 引き継ぎコードのメモをお願いする
      }
      entry.public = { userId: data.userId, entryId: data.entryId, publishAt: data.publishAt };
      await dbPut(entry);
      renderPublish(entry);
      updateShareBox();
      renderAccountArea();
    } catch (error) {
      status.textContent = `公開できませんでした：${error.message}`;
      submit.disabled = false;
    }
  });
  publishArea.appendChild(form);
}

// 公開をやめる
async function unpublishEntry(entry) {
  const account = loadAccount();
  if (!account) {
    showError('公開用の鍵がこのブラウザに見つかりません。公開をやめられません。');
    return;
  }
  if (!window.confirm('この記録の公開をやめます。公開図鑑から消えます。よろしいですか？')) return;
  try {
    await postJson('unpublish', { userId: account.userId, token: account.token, entryId: entry.public.entryId });
    delete entry.public;
    await dbPut(entry);
    renderPublish(entry);
  } catch (error) {
    showError(`公開をやめられませんでした：${error.message}`);
  }
}

// 中継サーバーにJSONを送って、答えのJSONを受け取る関数
async function postJson(path, body) {
  const response = await fetch(new URL(path, WORKER_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
  return data;
}

// 写真（Blob）を、送れる文字列（Base64）に変える関数
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]); // 「data:image/jpeg;base64,」の後ろだけ使う
    reader.onerror = () => reject(new Error('写真を読み込めませんでした'));
    reader.readAsDataURL(blob);
  });
}


// ===== 他の人の公開図鑑を見る（アドレスに ?u=公開ID が付いているとき）=====
const viewUserId = new URLSearchParams(location.search).get('u');
if (viewUserId) {
  showPublicZukan(viewUserId);
}

async function showPublicZukan(userId) {
  showScreen('screen-public');
  const title = document.getElementById('public-title');
  const status = document.getElementById('public-status');
  const list = document.getElementById('public-list');
  status.textContent = '読み込み中…';
  try {
    const response = await fetch(new URL(`u/${encodeURIComponent(userId)}`, WORKER_URL));
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || '図鑑が見つかりません');
    title.textContent = `${data.nickname}さんの図鑑`;
    status.textContent = data.entries.length > 0
      ? `${data.entries.length}台が公開されています。`
      : 'まだ表示できる車がありません（公開してから24時間後に表示されます）。';
    list.innerHTML = '';
    data.entries.forEach((record) => {
      const card = makeElement('li', 'zukan-card');
      const img = document.createElement('img');
      img.alt = record.name;
      img.loading = 'lazy';
      img.src = new URL(`photo/${userId}/${record.id}`, WORKER_URL).toString();
      card.appendChild(img);
      const text = makeElement('div', 'card-text');
      text.appendChild(makeElement('div', 'card-name', record.name));
      text.appendChild(makeElement('div', '', record.maker));
      if (record.prefecture) text.appendChild(makeElement('div', '', record.prefecture));
      card.appendChild(text);
      card.addEventListener('click', () => openPost(userId, record.id, { ...record, userId }, 'screen-public'));
      list.appendChild(card);
    });
  } catch (error) {
    title.textContent = '公開図鑑';
    status.textContent = `表示できませんでした：${error.message}`;
  }
}

// ===== 投稿1件の詳しい画面（みんなの投稿・公開図鑑から開く）=====
const postContent = document.getElementById('post-content');
const reportForm = document.getElementById('report-form');
const reportOpen = document.getElementById('report-open');
const reportStatus = document.getElementById('report-status');
let currentPost = null;        // 今見ている投稿 { userId, entryId }
let postReturnScreen = 'screen-feed'; // 「戻る」で帰る画面

function photoUrlOf(userId, entryId) {
  return new URL(`photo/${userId}/${entryId}`, WORKER_URL).toString();
}

// summary：すでに手元にある情報（一覧に出ていた分）。先にそれで表示して、続きをサーバーから読む
async function openPost(userId, entryId, summary, fromScreen) {
  currentPost = { userId, entryId };
  postReturnScreen = fromScreen;
  reportForm.hidden = true;
  reportForm.reset();
  reportOpen.hidden = false;
  reportStatus.textContent = '';
  renderPost(summary);
  showScreen('screen-post');
  window.scrollTo(0, 0);
  try {
    const response = await fetch(new URL(`e/${userId}/${entryId}`, WORKER_URL));
    const data = await response.json().catch(() => null);
    if (currentPost?.entryId !== entryId) return; // 読み込み中に別の投稿を開いた
    if (!response.ok || !data) {
      postContent.innerHTML = '';
      postContent.appendChild(makeElement('p', 'hint', data?.error || 'この投稿は見られなくなりました。'));
      reportOpen.hidden = true;
      return;
    }
    renderPost({ ...summary, ...data });
  } catch {
    // 通信できなくても、一覧の情報だけで表示しておく
  }
}

function renderPost(record) {
  postContent.innerHTML = '';
  const img = document.createElement('img');
  img.className = 'result-photo';
  img.alt = record.name;
  img.src = photoUrlOf(record.userId, record.id);
  postContent.appendChild(img);
  postContent.appendChild(makeElement('h2', 'detail-title', fullName(record.maker, record.name)));

  const by = makeElement('p', 'hint');
  const userLink = makeElement('a', '', `${record.nickname || '名無しの車好き'}さんの図鑑を見る`);
  userLink.href = `${location.pathname}?u=${record.userId}`;
  by.appendChild(userLink);
  postContent.appendChild(by);

  const rows = [
    ['型式', record.model_code || '—'],
    ['前期・中期・後期', record.period || '不明'],
    ['年代', record.years || '—'],
    ['見た場所', record.prefecture || '非公開'],
    ['公開', record.publishAt ? timeAgo(record.publishAt) : '—'],
  ];
  if (record.memo) rows.push(['メモ', record.memo]);
  const table = makeElement('table', 'detail-table');
  const tbody = document.createElement('tbody');
  rows.forEach(([label, value]) => {
    const tr = document.createElement('tr');
    tr.appendChild(makeElement('th', '', label));
    tr.appendChild(makeElement('td', '', value));
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  postContent.appendChild(table);
}

document.getElementById('post-back').addEventListener('click', () => showScreen(postReturnScreen));
reportOpen.addEventListener('click', () => {
  reportForm.hidden = false;
  reportOpen.hidden = true;
  reportForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
document.getElementById('report-cancel').addEventListener('click', () => {
  reportForm.hidden = true;
  reportOpen.hidden = false;
});
reportForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = reportForm.querySelector('button[type=submit]');
  submit.disabled = true;
  reportStatus.textContent = '送信中…';
  try {
    const data = await postJson('report', {
      userId: currentPost.userId,
      entryId: currentPost.entryId,
      reason: reportForm.elements.namedItem('reason').value,
      comment: reportForm.elements.namedItem('comment').value,
    });
    reportStatus.textContent = data.hidden
      ? '通報しました。この投稿は非表示になりました。運営者が確認します。'
      : '通報しました。運営者が確認します。ご協力ありがとうございます。';
    if (data.hidden) {
      // みんなの一覧からも消しておく
      document.querySelectorAll(`[data-post="${currentPost.userId}/${currentPost.entryId}"]`).forEach((el) => el.remove());
    }
  } catch (error) {
    reportStatus.textContent = `送れませんでした：${error.message}`;
    submit.disabled = false;
  }
});

// 「3時間前」のような表示にする
function timeAgo(ms) {
  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}日前`;
  return formatDate(new Date(ms).toISOString());
}


// ===== みんなの投稿（新しい順。下までスクロールすると続きを読み込む）=====
const feedList = document.getElementById('feed-list');
const feedStatus = document.getElementById('feed-status');
const feed = { nextOffset: 0, loading: false, started: false };

async function loadFeed(reset) {
  if (feed.loading) return;
  if (reset) {
    feed.nextOffset = 0;
    feedList.innerHTML = '';
  }
  if (feed.nextOffset === null) return; // もう続きはない
  feed.loading = true;
  feed.started = true;
  feedStatus.textContent = '読み込み中…';
  try {
    const response = await fetch(new URL(`feed?offset=${feed.nextOffset}`, WORKER_URL));
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    data.items.forEach((item) => feedList.appendChild(makeFeedCard(item)));
    feed.nextOffset = data.nextOffset;
    if (feedList.children.length === 0) feedStatus.textContent = 'まだ投稿がありません。図鑑から車を公開してみましょう（24時間後にここに出ます）。';
    else feedStatus.textContent = feed.nextOffset === null ? 'ここまでです' : '';
  } catch (error) {
    feedStatus.textContent = `読み込めませんでした：${error.message}`;
  } finally {
    feed.loading = false;
  }
}

function makeFeedCard(item) {
  const card = makeElement('li', 'feed-card');
  card.dataset.post = `${item.userId}/${item.id}`;

  const head = makeElement('div', 'feed-card-head');
  const who = makeElement('a', 'feed-user', item.nickname || '名無しの車好き');
  who.href = `${location.pathname}?u=${item.userId}`;
  head.appendChild(who);
  head.appendChild(makeElement('span', 'feed-meta',
    [item.prefecture, timeAgo(item.publishAt)].filter(Boolean).join('・')));
  card.appendChild(head);

  const img = document.createElement('img');
  img.className = 'feed-photo';
  img.alt = item.name;
  img.loading = 'lazy';
  img.src = photoUrlOf(item.userId, item.id);
  card.appendChild(img);

  card.appendChild(makeElement('div', 'feed-name', fullName(item.maker, item.name)));
  const sub = [item.model_code, item.period !== '不明' ? item.period : ''].filter(Boolean).join('・');
  if (sub) card.appendChild(makeElement('div', 'feed-sub', sub));

  const open = () => openPost(item.userId, item.id, item, 'screen-feed');
  img.addEventListener('click', open);
  card.querySelector('.feed-name').addEventListener('click', open);
  return card;
}

// 「みんな」タブを初めて開いたときに読み込む
document.querySelector('.tab[data-screen="screen-feed"]').addEventListener('click', () => {
  if (!feed.started) loadFeed(true);
});
document.getElementById('feed-reload').addEventListener('click', () => loadFeed(true));

// 一番下（feedStatus）が画面に見えたら、続きを読み込む
if ('IntersectionObserver' in window) {
  new IntersectionObserver((items) => {
    const visible = items.some((i) => i.isIntersecting);
    const onFeed = document.getElementById('screen-feed').classList.contains('is-active');
    if (visible && onFeed && feed.started && feed.nextOffset !== null) loadFeed(false);
  }, { rootMargin: '400px' }).observe(feedStatus);
}


// ===== 公開の引き継ぎ・公開中の記録の管理 =====
// 引き継ぎコード ＝「公開ID-鍵」。別のスマホやブラウザに入力すると、同じ公開図鑑を続けて使える。
const accountArea = document.getElementById('account-area');

function handoverCode(account) {
  return `${account.userId}-${account.token}`;
}

// 引き継ぎコードを見せる箱。first が true なら「必ずメモして」と強く案内する
function makeHandoverBox(account, first) {
  const box = makeElement('div', 'handover-box');
  box.appendChild(makeElement('p', '', first
    ? '初めての公開ありがとうございます。下の「引き継ぎコード」を必ずメモしてください。'
    : 'あなたの引き継ぎコード'));
  box.appendChild(makeElement('p', 'hint small',
    'スマホを変えたり、ブラウザのデータを消したりしても、このコードがあれば公開をやめたり続けたりできます。コードを知っている人はあなたの投稿を消せるので、他の人には見せないでください。'));
  const input = document.createElement('input');
  input.className = 'share-url';
  input.readOnly = true;
  input.value = handoverCode(account);
  box.appendChild(input);
  const copy = makeElement('button', 'small-button', 'コードをコピー');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      copy.textContent = 'コピーしました';
    } catch {
      input.select();
    }
  });
  box.appendChild(copy);
  return box;
}

function renderAccountArea() {
  accountArea.innerHTML = '';
  const account = loadAccount();

  if (account) {
    accountArea.appendChild(makeElement('p', '', `公開中のニックネーム：${account.nickname || ''}`));
    const show = makeElement('button', 'small-button', '引き継ぎコードを表示');
    show.addEventListener('click', () => {
      show.replaceWith(makeHandoverBox(account, false));
    });
    accountArea.appendChild(show);

    const manage = makeElement('button', 'small-button', '公開中の記録を見る');
    const list = makeElement('ul', 'mine-list');
    manage.addEventListener('click', () => loadMine(account, list, manage));
    accountArea.appendChild(manage);
    accountArea.appendChild(list);
  }

  // 引き継ぎコードの入力（別のスマホから引き継ぐとき）
  const form = makeElement('form', 'publish-form handover-form');
  const label = makeElement('label', '', '引き継ぎコードを入力（別のスマホ・ブラウザから引き継ぐとき）');
  const input = document.createElement('input');
  input.type = 'text';
  input.name = 'code';
  input.autocomplete = 'off';
  input.placeholder = '例：abcd123456-xxxxxxxx…';
  label.appendChild(input);
  form.appendChild(label);
  const submit = makeElement('button', 'small-button', '引き継ぐ');
  submit.type = 'submit';
  form.appendChild(submit);
  const status = makeElement('p', 'hint');
  form.appendChild(status);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const match = input.value.trim().match(/^([a-z0-9]{6,20})-([a-z0-9]{16,64})$/);
    if (!match) {
      status.textContent = 'コードの形がちがいます。コピーしたものをそのまま貼り付けてください。';
      return;
    }
    const [, userId, token] = match;
    const current = loadAccount();
    if (current && current.userId !== userId
      && !window.confirm('このブラウザで使っている公開IDを、入力したコードのものに切り替えます。今の公開IDの引き継ぎコードをメモしていないと、今の公開IDの投稿は消せなくなります。よろしいですか？')) return;
    status.textContent = '確認中…';
    try {
      const data = await postJson('mine', { userId, token });
      saveAccount({ userId, token, nickname: data.nickname });
      updateShareBox();
      renderAccountArea();
      accountArea.appendChild(makeElement('p', 'hint', `引き継ぎました（${data.nickname}さん、公開中 ${data.entries.length}台）。`));
    } catch (error) {
      status.textContent = `引き継げませんでした：${error.message}`;
    }
  });
  accountArea.appendChild(form);
}

// 公開中の記録（公開待ち・非表示も含む）を一覧にして、ここから公開をやめられるようにする
async function loadMine(account, list, button) {
  button.disabled = true;
  list.innerHTML = '';
  list.appendChild(makeElement('li', 'hint', '読み込み中…'));
  try {
    const data = await postJson('mine', { userId: account.userId, token: account.token });
    list.innerHTML = '';
    if (data.banned) list.appendChild(makeElement('li', 'hint', 'この公開IDは利用停止されています。'));
    if (data.entries.length === 0) list.appendChild(makeElement('li', 'hint', '公開中の記録はありません。'));
    data.entries.forEach((record) => {
      const li = makeElement('li', 'mine-row');
      const state = record.hidden ? '非表示（運営者が確認中）' : (record.publishAt > Date.now() ? '公開待ち' : '公開中');
      li.appendChild(makeElement('span', '', `${fullName(record.maker, record.name)}（${state}）`));
      const stop = makeElement('button', 'small-button', '公開をやめる');
      stop.addEventListener('click', async () => {
        if (!window.confirm(`「${fullName(record.maker, record.name)}」の公開をやめます。よろしいですか？`)) return;
        try {
          await postJson('unpublish', { userId: account.userId, token: account.token, entryId: record.id });
          await forgetPublicMark(record.id);
          li.remove();
        } catch (error) {
          showError(`公開をやめられませんでした：${error.message}`);
        }
      });
      li.appendChild(stop);
      list.appendChild(li);
    });
  } catch (error) {
    list.innerHTML = '';
    list.appendChild(makeElement('li', 'hint', `読み込めませんでした：${error.message}`));
  } finally {
    button.disabled = false;
  }
}

// このスマホの図鑑の中で、その公開記録に対応するものがあれば「公開中」の印を消す
async function forgetPublicMark(publicEntryId) {
  const entries = await dbGetAll();
  for (const entry of entries) {
    if (entry.public && entry.public.entryId === publicEntryId) {
      delete entry.public;
      await dbPut(entry);
    }
  }
}

renderAccountArea();
