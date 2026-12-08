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
// タブのない画面は、どのタブの中にいるかを決めておく（下のタブで「今どこにいるか」が分かるように）
const TAB_OF_SCREEN = {
  'screen-result': 'screen-camera',
  'screen-register': 'screen-camera',
  'screen-group': 'screen-zukan',
  'screen-detail': 'screen-zukan',
  'screen-public': 'screen-feed',
  'screen-post': 'screen-feed',
  'screen-notice': 'screen-feed',          // 通知は「みんな」の中に置く（v0.30〜）
  'screen-profile-edit': 'screen-account', // プロフィールの編集
};

function showScreen(screenId) {
  // 画面：idが一致するものだけ is-active を付け、それ以外からは外す
  screens.forEach((screen) => {
    screen.classList.toggle('is-active', screen.id === screenId);
  });
  // タブ：今いる場所のタブを強調表示する
  const tabId = TAB_OF_SCREEN[screenId] || screenId;
  tabs.forEach((tab) => {
    const active = tab.dataset.screen === tabId;
    tab.classList.toggle('is-active', active);
    if (active) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  });
}

// ===== 左上のメニュー（三本線） =====
const menuButton = document.getElementById('menu-button');
const sideMenu = document.getElementById('side-menu');
const menuOverlay = document.getElementById('menu-overlay');
function setMenu(open) {
  sideMenu.hidden = !open;
  menuOverlay.hidden = !open;
  menuButton.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('menu-open', open); // 開いている間は後ろの画面をスクロールさせない
  if (open) document.getElementById('menu-close').focus();
}
menuButton.addEventListener('click', () => setMenu(sideMenu.hidden));
menuOverlay.addEventListener('click', () => setMenu(false));
document.getElementById('menu-close').addEventListener('click', () => { setMenu(false); menuButton.focus(); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !sideMenu.hidden) { setMenu(false); menuButton.focus(); }
});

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
// 保存する写真の画質（0〜1）。0.85→0.75 にすると、ファイルが約25〜35%小さくなる（見た目はほぼ同じ）
const JPEG_QUALITY = 0.75;

const cameraInput = document.getElementById('camera-input');
const libraryInput = document.getElementById('library-input');
const photoCanvas = document.getElementById('photo-canvas');
const photoInfo = document.getElementById('photo-info');

// ===== 撮影の段階（撮る → ぼかす → 登録）=====
// 1画面に全部を並べず、今やることだけを見せる。次に押すボタンは画面の下に固定する。
const cameraScreen = document.getElementById('screen-camera');
const STAGE_STEP = { shoot: 1, blur: 2, choose: 3 }; // 段階 → 上の「1 2 3」の番号
function setStage(stage) {
  cameraScreen.dataset.stage = stage;
  // data-show に今の段階が書いてある部品だけ表示する（例：data-show="blur choose"）
  cameraScreen.querySelectorAll('[data-show]').forEach((el) => {
    el.hidden = !el.dataset.show.split(' ').includes(stage);
  });
  // 上の段階表示：済んだ段階・今の段階に印を付ける
  const now = STAGE_STEP[stage];
  cameraScreen.querySelectorAll('.stepper li').forEach((li) => {
    const step = Number(li.dataset.step);
    li.classList.toggle('is-done', step < now);
    li.classList.toggle('is-current', step === now);
    if (step === now) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0); // 段階が変わったら画面の一番上から見せる
}

// 写真を片付けて、最初の「撮る」に戻す（登録が終わったとき・撮り直すとき）
function resetCamera() {
  currentPhoto = null;
  currentSource = null;
  baseCanvas = null;
  blurRects = [];
  setConfirmed(false);
  document.getElementById('shoot-status').textContent = '';
  setStage('shoot');
}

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
  const shootStatus = document.getElementById('shoot-status');
  shootStatus.textContent = '写真を読み込んでいます…';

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
    blurStatus.textContent = '';

    // 4. canvas の絵を JPEG（画質75%）のデータに変換して保存しておく
    currentPhoto = await canvasToBlob(photoCanvas, 'image/jpeg', JPEG_QUALITY);
    currentSource = source;

    // 5. 結果を画面に表示する（縮小できたか確認するため、前後の大きさも出す）
    const sourceName = source === 'camera' ? 'カメラ' : 'アルバム';
    photoInfo.textContent =
      `【${sourceName}】元の写真：${img.naturalWidth}×${img.naturalHeight}（${formatKB(file.size)}）` +
      ` → 縮小後：${size.width}×${size.height}（${formatKB(currentPhoto.size)}）`;
    shootStatus.textContent = '';
    setStage('blur'); // 写真が用意できたら「ぼかす」の段階へ
  } catch (error) {
    // 読み込みに失敗したとき（対応していない画像形式など）は、理由と形式を表示する
    shootStatus.textContent =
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
  if (!baseCanvas || cameraScreen.dataset.stage !== 'blur') return; // ぼかす段階のときだけなぞれる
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
    blurStatus.textContent = `${blurRects.length}か所を囲みました。終わったら下の「ぼかしを確定して次へ」を押してください。`;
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
  currentPhoto = await canvasToBlob(photoCanvas, 'image/jpeg', JPEG_QUALITY);
  setConfirmed(true);
  document.getElementById('blur-summary').textContent = blurRects.length === 0
    ? 'ぼかしなしで進みました。ナンバーが写っていない写真のときだけ、このまま使ってください。'
    : `ナンバーのぼかし：${blurRects.length}か所（この写真が保存されます）`;
  setStage('choose');
});

// 「撮り直す」：今の写真を捨てて「撮る」に戻る
document.getElementById('retake').addEventListener('click', resetCamera);
setStage('shoot'); // 開いたときは「撮る」の段階から
// 「← ぼかしに戻る」：囲みを足したり直したりしたいとき
document.getElementById('back-to-blur').addEventListener('click', () => {
  setConfirmed(false);
  setStage('blur');
});

// 確定ボタンの見た目を切り替える関数（確定済みなら緑色で「確定済み」と表示する）
// あわせて「AIで判定する」ボタンを、確定済みのときだけ押せるようにする
function setConfirmed(done) {
  blurConfirmed = done;
  sendButton.disabled = !done;
  manualButton.disabled = !done;
  sendStatus.textContent = '';
}


// ===== ステップ7：AIで判定する =====
// ぼかし済みの写真を中継サーバー（Cloudflare Workers）に送り、返ってきた候補を表示する。
// 中継サーバーが Claude API を呼ぶ。APIキーは中継サーバーの中だけにあり、このファイルにはない。
const WORKER_URL = 'https://jdm-zukan-ai.easymicrosoft365.workers.dev/';

// ===== エラーの記録 =====
// アプリで思わぬエラーが起きたら、その内容をサーバーに送る（運営者が管理ページで見て直すため）。
// 送るのは、エラーの文・起きた場所・画面・版・ブラウザの種類だけ。文の中の URL とメールアドレスは消してから送る
const appVersion = () => (document.querySelector('.menu-version')?.textContent.match(/v[\d.]+/) || ['?'])[0];
const activeScreen = () => document.querySelector('.screen.is-active')?.id || '';
const sentErrors = new Set(); // 同じエラーは、開いている間に1回だけ送る
function reportError(message, place) {
  const text = String(message || '').replace(/https?:\/\/\S+/g, '[URL]').replace(/[^\s@]+@[^\s@]+/g, '[メール]').slice(0, 300);
  if (!text || text === 'Script error.' || sentErrors.has(text + place) || sentErrors.size >= 10) return;
  sentErrors.add(text + place);
  try {
    fetch(new URL('error', WORKER_URL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, place: String(place || '').slice(0, 200), screen: activeScreen(), version: appVersion(), ua: navigator.userAgent.slice(0, 200) }),
      keepalive: true, // 画面を閉じる直前のエラーでも送れるように
    }).catch(() => {});
  } catch { /* 送れなくても、アプリは続ける */ }
}
window.addEventListener('error', (event) => {
  const file = String(event.filename || '').split('/').pop().split('?')[0];
  reportError(event.message, `${file}:${event.lineno}:${event.colno}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const where = String(reason?.stack || '').split('\n').find((line) => /\.js/.test(line)) || 'promise';
  reportError(reason?.message || String(reason), where.replace(/https?:\/\/[^/]+\//, '').replace(/\?v=[\d.]+/, '').trim());
});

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
let replicaCheck = null;       // AIが返した「レプリカ・仕様車の可能性」（登録フォームの初期値に使う）

// 「AIで判定する」を押したとき
sendButton.addEventListener('click', async () => {
  if (!blurConfirmed || !currentPhoto) return; // ぼかし確定前は絶対に送らない

  sendButton.disabled = true;
  sendButton.textContent = '判定中…';
  sendStatus.textContent = 'AIが判定しています（10〜20秒ほどかかります）。';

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
    sendStatus.textContent = '';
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
    sendButton.textContent = 'AIで判定';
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

  // レプリカ・仕様車が多い車なら、見分けるポイントを出す（写真だけでは決められないので断定しない）
  const check = result.replica_check;
  replicaCheck = check && check.possible ? check : null;
  const box = document.getElementById('result-replica');
  box.innerHTML = '';
  box.hidden = !replicaCheck || candidates.length === 0;
  if (replicaCheck) {
    box.appendChild(makeElement('p', 'replica-title', 'レプリカ・○○仕様の可能性があります'));
    const like = replicaCheck.looks_like && replicaCheck.looks_like !== '不明' ? replicaCheck.looks_like : 'この車';
    const base = replicaCheck.base_guess && replicaCheck.base_guess !== '不明' ? `（元の車の例：${replicaCheck.base_guess}）` : '';
    box.appendChild(makeElement('p', '', `${like}は、見た目だけ似せた車もよくあります${base}。`));
    if (replicaCheck.clues) box.appendChild(makeElement('p', '', `見分けるポイント：${replicaCheck.clues}`));
    box.appendChild(makeElement('p', 'hint small', '写真だけでは本物か決められません。登録の画面で「本物／レプリカ／わからない」を選べます。'));
  }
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

// ===== 短いお知らせ（トースト）=====
// 画面の下に2.5秒だけ出して自動で消える。操作の結果を、説明文を増やさずに伝えるため。
// いくつか続けて来たときは、順番に1つずつ出す（重ねると前のお知らせが読めないため。待ちは3つまで）。
// 次が待っているときは、今のお知らせを1秒で切り上げる（操作の結果が遅れて出ないように）
const TOAST_MS = 2500;
const TOAST_MIN_MS = 1000;
const toastQueue = [];
let toastTimer = null;
let toastShownAt = 0;
function showToast(text) {
  if (toastQueue.length >= 3) toastQueue.shift();
  toastQueue.push(text);
  if (!toastTimer) { nextToast(); return; }
  if (toastShownAt) { // いま表示中：最低1秒は見せてから次へ
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, Math.max(0, TOAST_MIN_MS - (Date.now() - toastShownAt)));
  }
}
function nextToast() {
  const text = toastQueue.shift();
  if (text === undefined) { toastTimer = null; toastShownAt = 0; return; }
  const toast = document.getElementById('toast');
  toast.textContent = text;
  toast.classList.add('is-show');
  toastShownAt = Date.now();
  toastTimer = setTimeout(hideToast, toastQueue.length > 0 ? TOAST_MIN_MS : TOAST_MS);
}
function hideToast() {
  document.getElementById('toast').classList.remove('is-show');
  toastShownAt = 0;
  toastTimer = setTimeout(nextToast, 250); // 消える動きのあとで次を出す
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
  // 本物かレプリカか：AIが「レプリカの可能性あり」と言ったら「わからない」にしておく（決めつけない）
  const check = source === 'ai' ? replicaCheck : null;
  setKind(check ? 'unknown' : 'real');
  field('base').value = check && check.base_guess && check.base_guess !== '不明' ? check.base_guess : '';
  document.getElementById('kind-hint').textContent = check
    ? `AIのメモ：レプリカ・仕様車の可能性があります。${check.clues ? `見分けるポイント：${check.clues}` : ''}`
    : '';
  registerMethod.textContent = source === 'ai'
    ? 'AIの候補を入れてあります。違うところは直してから登録してください。'
    : '車種を入力してください。メーカーと車名だけでも登録できます。';
  setPhoto(registerPhoto, currentPhoto);
  showScreen('screen-register');
}

// 「本物かレプリカか」のどれかを選んだ状態にする（レプリカのときだけ「元の車」の欄を出す）
function setKind(kind) {
  registerForm.querySelectorAll('input[name=kind]').forEach((radio) => { radio.checked = radio.value === kind; });
  document.getElementById('base-label').hidden = kind !== 'replica';
}
registerForm.querySelectorAll('input[name=kind]').forEach((radio) => {
  radio.addEventListener('change', () => setKind(radio.value));
});

// 「やめる」：撮影の画面（段階3：自分で入力／AIで判定を選ぶところ）に戻る
document.getElementById('register-cancel').addEventListener('click', () => {
  showScreen('screen-camera');
});
document.getElementById('result-back').addEventListener('click', () => {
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
    kind: registerForm.querySelector('input[name=kind]:checked')?.value || 'real', // 本物／レプリカ／わからない
    base: '',
    // AIの候補から来た場合は、AIの判定内容も一緒に残す（あとで精度を調べるため）
    ai: registerCandidate ? {
      maker: registerCandidate.maker,
      name: registerCandidate.name,
      model_code: registerCandidate.model_code,
      confidence: registerCandidate.confidence,
    } : null,
  };
  if (entry.kind === 'replica') entry.base = field('base').value.trim();
  try {
    await dbAdd(entry);
    await renderZukan();
    resetCamera();   // 次の1台をすぐ撮れるように、撮影を「撮る」に戻しておく
    showScreen('screen-zukan');
    showToast(`「${fullName(entry.maker, entry.name)}」を図鑑に登録しました`);
    cloudSyncSoon(); // ログインしていれば、サーバーにもバックアップする
  } catch (error) {
    showError(`保存できませんでした：${error.message}`);
  }
});

// 図鑑の一覧を作り直す関数（同じ車種は1枠にまとめる）
async function renderZukan() {
  const entries = await dbGetAll();
  entries.reverse(); // 新しく登録したものを上にする

  shownUrls.forEach((url) => URL.revokeObjectURL(url)); // 前の一時URLを片付ける
  shownUrls = [];
  zukanList.innerHTML = '';

  const groups = groupEntries(entries);
  document.getElementById('profile-stats').textContent = entries.length > 0
    ? `${groups.length}車種・${entries.length}台を記録` : 'まだ記録はありません';
  zukanEmpty.hidden = entries.length > 0;
  zukanCount.textContent = entries.length > 0 ? `${groups.length}車種・${entries.length}台` : '';

  updateShareBox(); // 公開図鑑のリンクを表示する（公開したことがある人だけ）

  renderMakerSections(zukanList, groups, makeZukanCard, 'zukan-maker');
  fillRarity(zukanList); // レア度は通信して数えるので、あとから入れる
  checkBadges(entries);  // 新しく達成した実績があれば知らせる
}

// メーカーごとの見出しと、その下に車種のカードを並べる（自分の図鑑と、他の人の公開図鑑で使う）
// 台数の多いメーカーを上に（同じ台数なら、最近登録したメーカーを上に）
function renderMakerSections(container, groups, makeCard, idPrefix) {
  const makers = groupByMaker(groups);

  // メーカーが3つ以上あるときは、上にメーカーの一覧（押すとそのメーカーまで飛ぶ）を出す
  if (makers.length >= 3) {
    const index = makeElement('nav', 'maker-index');
    index.setAttribute('aria-label', 'メーカーへ移動');
    makers.forEach((maker, i) => {
      const chip = makeElement('a', 'maker-chip');
      chip.href = `#${idPrefix}-${i}`;
      chip.appendChild(makeElement('span', '', maker.name));
      chip.appendChild(makeElement('span', 'maker-chip-count', String(maker.count)));
      chip.addEventListener('click', (event) => {
        event.preventDefault(); // アドレスに #… を付けない
        document.getElementById(`${idPrefix}-${i}`).scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      index.appendChild(chip);
    });
    container.appendChild(index);
  }

  makers.forEach((maker, i) => {
    const section = makeElement('section', 'maker-section');
    section.id = `${idPrefix}-${i}`;
    const head = makeElement('h3', 'maker-head');
    head.appendChild(makeElement('span', 'maker-name', maker.name));
    head.appendChild(makeElement('span', 'maker-count', `${maker.groups.length}車種・${maker.count}台`));
    section.appendChild(head);
    const list = makeElement('ul', 'zukan-list');
    maker.groups.forEach((group) => list.appendChild(makeCard(group)));
    section.appendChild(list);
    container.appendChild(section);
  });
}

// 車種の束を、メーカーごとにまとめる（表記ゆれは normalizeMaker でそろえる）
function groupByMaker(groups) {
  const map = new Map();
  groups.forEach((group, order) => {
    const key = normalizeMaker(group.items[0].maker);
    if (!map.has(key)) map.set(key, { name: displayMaker(group.items[0].maker) || 'メーカー不明', groups: [], count: 0, first: order });
    const maker = map.get(key);
    maker.groups.push(group);
    maker.count += group.items.length;
  });
  // 台数の多い順。同じ台数なら、新しく登録した車があるメーカー（first が小さい）を上に
  return [...map.values()].sort((a, b) => b.count - a.count || a.first - b.first);
}

// 図鑑の一覧の、車種1つ分のカード
function makeZukanCard({ key, items }) {
  const latest = items[0];
  const card = makeElement('li', 'zukan-card');
  const withPhoto = items.find((item) => item.photo) || latest;
  card.appendChild(cardPhoto(withPhoto, shownUrls));
  if (items.length > 1) card.appendChild(makeElement('span', 'count-badge', `×${items.length}`));

  // メーカー名は上の見出しに出ているので、カードには車名と日付だけ
  const text = makeElement('div', 'card-text');
  const nameLine = makeElement('div', 'card-name', stripMaker(latest.maker, latest.name));
  const tag = replicaTag(latest.kind);
  if (tag) nameLine.appendChild(tag);
  text.appendChild(nameLine);
  text.appendChild(rarityPlaceholder(key));
  text.appendChild(makeElement('div', '', items.length > 1
    ? `${items.length}回見た・最後 ${formatDate(latest.createdAt)}`
    : formatDate(latest.createdAt)));
  card.appendChild(text);

  card.addEventListener('click', () => (items.length > 1 ? openGroup(key) : openEntry(latest.id, null)));
  return card;
}

// カードの写真部分（写真が読めないときは「写真が読めません」の枠）
function cardPhoto(entry, urlList) {
  if (!entry.photo) return missingPhoto();
  const img = document.createElement('img');
  img.alt = entry.name;
  img.addEventListener('error', () => img.replaceWith(missingPhoto())); // 中身が壊れていたとき
  const url = URL.createObjectURL(entry.photo);
  urlList.push(url);
  img.src = url;
  return img;
}

// ----- 同じ車種をまとめる -----
// 「メーカー＋車名」が同じなら同じ車種とみなす。型式や前期・後期の違いは、まとめた枠の中で見分ける。
// 表記ゆれ（全角半角、空白、「ヴォ」と「ボ」、「Ⅷ」と「VIII」、「三菱自動車」と「三菱」など）は同じとみなす。
const MAKER_ALIASES = [
  ['トヨタ', ['toyota', 'トヨタ自動車']], ['日産', ['nissan', '日産自動車', 'ニッサン']],
  ['ホンダ', ['honda', '本田', '本田技研', '本田技研工業']], ['マツダ', ['mazda', '東洋工業']],
  ['三菱', ['mitsubishi', '三菱自動車', '三菱自動車工業', 'ミツビシ']], ['スバル', ['subaru', '富士重工', '富士重工業']],
  ['スズキ', ['suzuki']], ['ダイハツ', ['daihatsu', 'ダイハツ工業']], ['レクサス', ['lexus']],
  ['いすゞ', ['isuzu', 'いすず', 'イスズ']], ['光岡', ['mitsuoka', '光岡自動車']],
];

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC') // 全角英数字→半角、「Ⅷ」→「VIII」など
    .toLowerCase()
    .replace(/ヴァ/g, 'バ').replace(/ヴィ/g, 'ビ').replace(/ヴェ/g, 'ベ').replace(/ヴォ/g, 'ボ').replace(/ヴ/g, 'ブ')
    .replace(/[\s・･\-‐－—–_.。、,]/g, '');
}

function normalizeMaker(maker) {
  const m = normalizeText(maker);
  for (const [name, aliases] of MAKER_ALIASES) {
    if (m === normalizeText(name) || aliases.some((alias) => normalizeText(alias) === m)) return normalizeText(name);
  }
  return m;
}

// まとめた枠に出すメーカー名（「MITSUBISHI」「三菱自動車」などは「三菱」にそろえる）
function displayMaker(maker) {
  const m = normalizeText(maker);
  const hit = MAKER_ALIASES.find(([name, aliases]) => m === normalizeText(name) || aliases.some((alias) => normalizeText(alias) === m));
  return hit ? hit[0] : maker;
}

// 車種の見分け用の名前。サーバー（worker.js の modelKeyOf）と同じ作り方にする（レア度の数え方がそろうように）
function groupKey(entry) {
  const key = `${normalizeMaker(entry.maker)}|${normalizeText(stripMaker(entry.maker, entry.name))}`;
  return entry.kind === 'replica' ? `${key}|replica` : key;
}

// 本物かレプリカかの表示
const KIND_LABELS = { real: '本物（ノーマル・純正）', replica: 'レプリカ・仕様車', unknown: 'わからない' };
function kindText(entry) {
  if (entry.kind === 'replica') return entry.base ? `レプリカ・仕様車（元の車：${entry.base}）` : 'レプリカ・仕様車';
  return KIND_LABELS[entry.kind] || KIND_LABELS.real;
}
// カードや見出しに付ける小さな印（レプリカのときだけ）
function replicaTag(kind) {
  return kind === 'replica' ? makeElement('span', 'replica-tag', 'レプリカ') : null;
}

// 新しい順の記録を、車種ごとの束にする（束の並びも、いちばん新しい記録の順）
function groupEntries(entries) {
  const map = new Map();
  entries.forEach((entry) => {
    const key = groupKey(entry);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  });
  return [...map].map(([key, items]) => ({ key, items }));
}

// まとめた枠を開く：同じ車種の記録を並べる
let currentGroupKey = null;
let groupUrls = [];
async function openGroup(key) {
  const items = (await dbGetAll()).reverse().filter((entry) => groupKey(entry) === key);
  if (items.length === 0) { showScreen('screen-zukan'); return; }
  if (items.length === 1) { openDetail(items[0], null); return; } // 1台だけになっていた
  currentGroupKey = key;
  groupUrls.forEach((url) => URL.revokeObjectURL(url));
  groupUrls = [];

  const latest = items[0];
  const groupTitle = document.getElementById('group-title');
  groupTitle.textContent = `${displayMaker(latest.maker)} ${stripMaker(latest.maker, latest.name)}`;
  const groupTag = replicaTag(latest.kind);
  if (groupTag) groupTitle.appendChild(groupTag);
  showRarityLine(document.getElementById('group-rarity'), key);
  const first = items[items.length - 1];
  document.getElementById('group-sub').textContent =
    `${items.length}回見た／はじめて：${formatDate(first.createdAt)}／最後：${formatDate(latest.createdAt)}`;

  const list = document.getElementById('group-list');
  list.innerHTML = '';
  items.forEach((entry) => {
    const card = makeElement('li', 'zukan-card');
    card.appendChild(cardPhoto(entry, groupUrls));
    const text = makeElement('div', 'card-text');
    text.appendChild(makeElement('div', 'card-name', formatDate(entry.createdAt)));
    const detail = [entry.model_code, entry.period !== '不明' ? entry.period : ''].filter(Boolean).join('・');
    if (detail) text.appendChild(makeElement('div', '', detail));
    text.appendChild(makeElement('div', '', entry.place || '場所の記録なし'));
    if (entry.public) text.appendChild(makeElement('div', 'card-public', '公開中'));
    card.appendChild(text);
    card.addEventListener('click', () => openEntry(entry.id, key));
    list.appendChild(card);
  });
  showScreen('screen-group');
}

document.getElementById('group-back').addEventListener('click', () => {
  currentGroupKey = null;
  showScreen('screen-zukan');
});

// 詳しいページから戻る先（まとめた枠から開いたなら、その枠に戻る）
let detailFromGroup = null;
async function leaveDetail() {
  if (detailFromGroup) {
    const key = detailFromGroup;
    detailFromGroup = null;
    await openGroup(key); // 1台だけになっていたら、その1台の詳しいページを開く
    return;
  }
  showScreen('screen-zukan');
}

// 一覧から開くときは、データベースから最新の中身を読み直してから開く（図鑑データを直した直後でも古くならない）
async function openEntry(id, fromGroup) {
  const entry = (await dbGetAll()).find((e) => e.id === id);
  if (entry) openDetail(entry, fromGroup);
  else await renderZukan();
}

// 1台分の詳しいページを開く関数（fromGroup：まとめた枠から開いたときの、その枠の見分け用の名前）
function openDetail(entry, fromGroup) {
  detailFromGroup = fromGroup || null;
  document.getElementById('detail-back').textContent = fromGroup ? '← 同じ車種の一覧に戻る' : '← 図鑑に戻る';
  detailEntryId = entry.id;
  detailEntry = entry;
  setPhoto(document.getElementById('detail-photo'), entry.photo);
  const detailTitle = document.getElementById('detail-title');
  detailTitle.textContent = fullName(entry.maker, entry.name);
  const detailTag = replicaTag(entry.kind);
  if (detailTag) detailTitle.appendChild(detailTag);
  showRarityLine(document.getElementById('detail-rarity'), groupKey(entry));
  renderSameModel(document.getElementById('detail-same'), groupKey(entry), 'screen-detail', cloud.me?.publicId);
  document.getElementById('detail-sub').textContent =
    [entry.model_code, entry.period !== '不明' ? entry.period : '', entry.years]
      .filter(Boolean).join('／');
  renderSpec(entry); // AIで作った図鑑データがあれば表示する
  renderPublish(entry); // 公開の状態と、公開する／やめるボタン

  const rows = [
    ['型式', entry.model_code || '—'],
    ['前期・中期・後期', entry.period],
    ['年代', entry.years || '—'],
    ['本物かレプリカか', kindText(entry)],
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
    const td = makeElement('td', '', value);
    // 「本物かレプリカか」はあとから直せる（見分けるポイントを調べてから決めたいことが多いため）
    if (label === '本物かレプリカか') {
      const fix = makeElement('button', 'link-like', '直す');
      fix.type = 'button';
      fix.addEventListener('click', () => showKindEditor(entry, td));
      td.appendChild(document.createTextNode(' '));
      td.appendChild(fix);
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
  });
  showScreen('screen-detail');
}

// 「本物かレプリカか」を直す小さなフォーム
function showKindEditor(entry, cell) {
  cell.innerHTML = '';
  const form = makeElement('form', 'kind-editor');
  const select = document.createElement('select');
  select.setAttribute('aria-label', '本物かレプリカか');
  Object.entries(KIND_LABELS).forEach(([value, label]) => select.appendChild(new Option(label, value)));
  select.value = entry.kind || 'real';
  const base = document.createElement('input');
  base.placeholder = '元の車（例：スカイラインGT-T）';
  base.setAttribute('aria-label', '元の車（ベース車）');
  base.value = entry.base || '';
  base.hidden = select.value !== 'replica';
  select.addEventListener('change', () => { base.hidden = select.value !== 'replica'; });
  const row = makeElement('div', 'button-row');
  const cancel = makeElement('button', 'small-button', 'やめる');
  cancel.type = 'button';
  cancel.addEventListener('click', () => openDetail(entry, detailFromGroup));
  const save = makeElement('button', 'small-button is-primary', '保存');
  save.type = 'submit';
  row.append(cancel, save);
  form.append(select, base, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    entry.kind = select.value;
    entry.base = select.value === 'replica' ? base.value.trim() : '';
    entry.dirty = true; // サーバーにも送る
    await dbPut(entry);
    cloudSyncSoon();
    await renderZukan();
    detailFromGroup = null; // 車種の束が変わることがあるので、戻り先は図鑑の一覧にする
    openDetail(entry, null);
    showToast('「本物かレプリカか」を保存しました');
  });
  cell.appendChild(form);
}

document.getElementById('detail-back').addEventListener('click', () => {
  leaveDetail();
});

// 「この記録を削除」：確認してから消す
document.getElementById('detail-delete').addEventListener('click', async () => {
  if (detailEntryId === null) return;
  const warning = detailEntry?.public ? '公開も取り消されます。' : '';
  const backup = detailEntry?.serverId ? 'バックアップからも消えます。' : '';
  if (!window.confirm(`この記録を図鑑から削除します。${warning}${backup}元に戻せません。よろしいですか？`)) return;
  // バックアップ済みなら、サーバーにも「消した」と伝える（ログインしていないときは、次の同期で伝える）
  if (detailEntry?.serverId) setPendingDeletes([...pendingDeletes(), detailEntry.serverId]);
  await dbDelete(detailEntryId);
  cloudSyncSoon();
  detailEntryId = null;
  await renderZukan();
  await leaveDetail();
  showToast('記録を削除しました');
});

// 写真が読めない記録のための「写真なし」の枠
function missingPhoto() {
  return makeElement('div', 'photo-missing', '写真が読めません');
}

// <img> に写真（Blob）を表示する関数（前の一時URLは片付ける）
function setPhoto(img, blob) {
  if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
  delete img.dataset.url;
  const note = document.getElementById('detail-photo-missing');
  if (!blob) {
    img.removeAttribute('src');
    img.hidden = true;
    if (note && img.id === 'detail-photo') note.hidden = false;
    return;
  }
  img.hidden = false;
  if (note && img.id === 'detail-photo') note.hidden = true;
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

// ----- 写真のしまい方（v0.14で変更）-----
// iPhone の Safari 以外のブラウザ（Edge・Chrome など）では、IndexedDB にしまった Blob（写真）が
// しばらくすると読めなくなることがある。そこで写真は「ただのバイト列（ArrayBuffer）」に変えてしまい、
// 取り出すときに Blob に戻す。バイト列はデータベースの中に直接入るので、消えにくい。

// Blob → バイト列（読めない写真なら null。固まったときのために5秒で打ち切る）
function readBlobBytes(blob) {
  if (!(blob instanceof Blob)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const reader = new FileReader();
    reader.onload = () => { clearTimeout(timer); resolve(reader.result.byteLength > 0 ? reader.result : null); };
    reader.onerror = () => { clearTimeout(timer); resolve(null); };
    reader.readAsArrayBuffer(blob);
  });
}

// しまう前に、写真をバイト列に変える（トランザクションを開く前に済ませる必要がある）
async function toStored(entry) {
  const record = { ...entry };
  delete record.photo;
  const bytes = await readBlobBytes(entry.photo);
  if (bytes) {
    record.photoBytes = bytes;
    record.photoType = entry.photo.type || 'image/jpeg';
    record.photoBroken = false;
  } else {
    record.photoBroken = true; // 写真が読めない
  }
  return record;
}

// 取り出したあと、バイト列を Blob に戻す（写真が読めない記録は photo = null）
function fromStored(record) {
  const entry = { ...record };
  delete entry.photoBytes;
  delete entry.photoType;
  entry.photo = record.photoBytes ? new Blob([record.photoBytes], { type: record.photoType || 'image/jpeg' }) : null;
  return entry;
}

// 1件追加する
async function dbAdd(entry) {
  const record = await toStored(entry);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).add(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 全件取り出す
async function dbGetAll() {
  const db = await openDb();
  const records = await new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  // v0.13以前の記録（写真が Blob のまま）は、読めるうちにバイト列へ移し替える
  const old = records.filter((r) => !r.photoBytes && !r.photoBroken);
  if (old.length > 0) {
    const fixed = await Promise.all(old.map((r) => toStored(r)));
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      fixed.forEach((r) => tx.objectStore(STORE_NAME).put(r));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const byId = new Map(fixed.map((r) => [r.id, r]));
    return records.map((r) => fromStored(byId.get(r.id) || r));
  }
  return records.map(fromStored);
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
    ['@used', '中古車の相場', '今、中古で買うときの値段の目安'],
    ['production', '生産・販売台数', '作られた（売れた）台数。少ないほどレア'],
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
      entry.dirty = true; // サーバーにも送る
      await dbPut(entry);
      cloudSyncSoon();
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
      // レプリカ・仕様車で元の車が分かっていれば、性能などは元の車のものを作る（見た目は似ていても中身は別の車のため）
      body: JSON.stringify(entry.kind === 'replica' && entry.base ? {
        maker: entry.maker,
        name: entry.base,
        model_code: '',
        period: '不明',
        years: '',
      } : {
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
      specVersion: data.specVersion || 1, // 2＝評価の根拠と中古相場がある版
      createdAt: new Date().toISOString(),
      basedOn: entry.kind === 'replica' && entry.base ? entry.base : '', // 元の車のデータで作ったとき
    };
    entry.dirty = true; // サーバーにも送る
    await dbPut(entry); // 作った図鑑データを記録に保存する（次からはAIを呼ばない）
    cloudSyncSoon();
    const remaining = response.headers.get('X-Remaining-Today');
    specStatus.textContent = remaining !== null ? `AIの今日の残り回数：${remaining}回` : '';
    renderSpec(entry);
    showToast('図鑑ページを作りました');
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
  // レプリカは本物と別（中身の車が違うため）。元の車が同じレプリカどうしは使い回せる
  return [entry.maker, entry.name, entry.model_code, entry.period, entry.kind === 'replica' ? `replica:${entry.base || ''}` : '']
    .map(clean).join('|');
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
  const original = entry.spec.aiResult || null; // 手で直す前のAIの値（直したことがあるときだけ）
  const edited = editedParts(entry.spec);

  // 注意書き（AIが作った下書きであること）
  specContent.appendChild(makeElement('p', 'ai-notice',
    'このページの内容はAIが作った下書きです。数値が間違っていることがあります。' +
    '「不明」はAIが確かな情報を持っていなかった項目です。' +
    (original ? '「✎」の付いた値は、あなたが手で直した値です。' : '')));
  if (entry.spec.basedOn) {
    specContent.appendChild(makeElement('p', 'hint',
      `この車はレプリカ・仕様車なので、性能などは元の車（${entry.spec.basedOn}）のデータです。`));
  }
  if ((entry.spec.specVersion || 1) < 2) {
    specContent.appendChild(makeElement('p', 'hint small',
      '前の版で作ったデータなので、点数の根拠と中古車の相場がありません。下の「AIでもう一度作り直す」で追加されます。'));
  }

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

  // 点数の根拠（v0.15〜のデータだけ）
  if (spec.rating_reasons) {
    specContent.appendChild(makeElement('h3', 'section-title', 'なぜこの点数？'));
    const list = makeElement('ul', 'reason-list');
    RATING_AXES.forEach(([key, label]) => {
      const li = document.createElement('li');
      const head = makeElement('strong', '', `${label} ${spec.ratings?.[key] ?? '—'}点`);
      if (edited.ratings.includes(key)) head.appendChild(makeElement('span', 'edited-mark', ' ✎'));
      li.appendChild(head);
      let reason = spec.rating_reasons[key] || '根拠の説明はありません。';
      if (edited.ratings.includes(key)) reason += `（この説明は、AIが付けた元の点数 ${original.ratings[key]}点 の根拠です）`;
      li.appendChild(makeElement('p', '', reason));
      list.appendChild(li);
    });
    specContent.appendChild(list);
  }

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
      const tr = document.createElement('tr');
      const th = makeElement('th', '', label);
      th.appendChild(makeElement('small', '', explain));
      tr.appendChild(th);
      if (key === '@used') {
        tr.appendChild(usedPriceCell(entry, spec, edited));
      } else {
        // 「@pwr」はAIの答えではなく、アプリが表の数値から計算する項目
        const value = key === '@pwr' ? powerWeightText(spec.specs) : (spec.specs && spec.specs[key]) || '不明';
        const td = makeElement('td', value === '不明' ? 'unknown' : '', value);
        if (edited.specs.includes(key)) td.appendChild(makeElement('span', 'edited-mark', ' ✎'));
        tr.appendChild(td);
      }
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

  // 作った日・料金と、直す／戻す／作り直すボタン
  const footer = makeElement('div', 'spec-footer');
  const madeBy = entry.spec.reused ? '同じ車種のデータを使い回し（0円）' : makeUsageText(entry.spec.model, entry.spec.usage);
  footer.appendChild(makeElement('p', 'hint small', `作成：${formatDate(entry.spec.createdAt)}／${madeBy}` +
    (entry.spec.editedAt ? `／手で直した日：${formatDate(entry.spec.editedAt)}` : '')));
  const row = makeElement('div', 'button-row');
  const editButton = makeElement('button', 'small-button', '数値を手で直す');
  editButton.addEventListener('click', () => showSpecEditor(entry));
  row.appendChild(editButton);
  if (original) {
    const resetButton = makeElement('button', 'small-button', 'AIの値に戻す');
    resetButton.addEventListener('click', async () => {
      if (!window.confirm('手で直した値をすべて消して、AIが作った値に戻します。よろしいですか？')) return;
      const next = { ...entry.spec, result: original };
      delete next.aiResult;
      delete next.editedAt;
      await saveSpecToSameCars(entry, next);
      specStatus.textContent = '';
      showToast('AIの値に戻しました');
    });
    row.appendChild(resetButton);
  }
  const redo = makeElement('button', 'small-button', 'AIでもう一度作り直す');
  redo.addEventListener('click', () => {
    const lost = original ? '手で直した値は消えます。' : '';
    if (window.confirm(`AIで作り直します（1〜2円ほどかかります）。${lost}よろしいですか？`)) makeSpec(true);
  });
  row.appendChild(redo);
  footer.appendChild(row);
  specContent.appendChild(footer);
}

// 中古車の相場の欄（相場、注意書き、最新の相場を調べるリンク）
function usedPriceCell(entry, spec, edited) {
  const td = document.createElement('td');
  if (spec.price_used === undefined) {
    td.className = 'unknown';
    td.textContent = 'この版のデータにはありません';
    return td;
  }
  const value = spec.price_used || '不明';
  const main = makeElement('div', value === '不明' ? 'unknown' : '', value);
  if (edited.specs.includes('price_used')) main.appendChild(makeElement('span', 'edited-mark', ' ✎'));
  td.appendChild(main);
  if (spec.on_sale_new === true) td.appendChild(makeElement('small', 'price-note', '今も新車で買えます（AIの知識の時点）'));
  if (spec.on_sale_new === false) td.appendChild(makeElement('small', 'price-note', '生産終了。今は中古でしか買えません'));
  if (spec.price_used_note) td.appendChild(makeElement('small', 'price-note', spec.price_used_note));
  td.appendChild(makeElement('small', 'price-note', 'AIの知識による目安です。今の相場は必ず中古車サイトで確かめてください。'));
  const link = makeElement('a', 'price-link', '今の相場を検索する');
  link.href = `https://www.google.com/search?q=${encodeURIComponent(`${fullName(entry.maker, entry.name)} 中古車 相場`)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  td.appendChild(link);
  return td;
}

// 手で直した項目の一覧（AIの元の値と比べる）
function editedParts(specData) {
  const original = specData?.aiResult;
  const result = specData?.result;
  if (!original || !result) return { specs: [], ratings: [] };
  const specs = SPEC_EDIT_FIELDS.filter(([key]) => specValue(result, key) !== specValue(original, key)).map(([key]) => key);
  const ratings = RATING_AXES.filter(([key]) => Number(result.ratings?.[key]) !== Number(original.ratings?.[key])).map(([key]) => key);
  return { specs, ratings };
}

// 手で直せる表の項目：[データの名前, 表示名]（price_used・price_used_note は表の外の項目）
const SPEC_EDIT_FIELDS = [
  ...SPEC_GROUPS.flatMap(([, fields]) => fields).filter(([key]) => !key.startsWith('@')).map(([key, label]) => [key, label]),
  ['price_used', '中古車の相場'],
  ['price_used_note', '中古車の相場の注意書き'],
];
const TOP_LEVEL_SPEC_KEYS = ['price_used', 'price_used_note'];

function specValue(result, key) {
  const value = TOP_LEVEL_SPEC_KEYS.includes(key) ? result?.[key] : result?.specs?.[key];
  return String(value ?? '');
}

// 「数値を手で直す」のフォーム
function showSpecEditor(entry) {
  const spec = entry.spec.result;
  const fromFive = (entry.spec.ratingScale || 5) !== 100; // 以前の5段階なら、100点満点に直して編集する
  specContent.innerHTML = '';
  const form = makeElement('form', 'spec-editor');
  form.appendChild(makeElement('p', 'hint', '直したい値だけ書き換えて「保存する」を押してください。同じ車種の記録すべてに反映されます。' +
    'AIが作った元の値は残るので、あとで「AIの値に戻す」もできます。'));

  form.appendChild(makeElement('h3', 'section-title', '点数（0〜100点）'));
  RATING_AXES.forEach(([key, label]) => {
    const start = Math.round((Number(spec.ratings?.[key]) || 0) * (fromFive ? 20 : 1));
    const row = makeElement('label', 'rating-edit');
    row.appendChild(makeElement('span', 'rating-edit-label', label));
    const range = document.createElement('input');
    range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1'; range.value = String(start);
    const number = document.createElement('input');
    number.type = 'number'; number.min = '0'; number.max = '100'; number.step = '1'; number.value = String(start);
    number.name = `rating_${key}`;
    number.inputMode = 'numeric';
    range.addEventListener('input', () => { number.value = range.value; });
    number.addEventListener('input', () => { range.value = String(clampScore(number.value)); });
    row.appendChild(range);
    row.appendChild(number);
    form.appendChild(row);
  });

  form.appendChild(makeElement('h3', 'section-title', '表の値'));
  form.appendChild(makeElement('p', 'hint small', '単位も付けて書いてください（例：280馬力、1,260kg）。パワーウェイトレシオは、車両重量と最高出力から自動で計算します。'));
  SPEC_EDIT_FIELDS.forEach(([key, label]) => {
    const row = makeElement('label', 'spec-edit');
    row.appendChild(makeElement('span', '', label));
    const input = document.createElement('input');
    input.name = `spec_${key}`;
    input.maxLength = 120;
    input.value = specValue(spec, key);
    row.appendChild(input);
    form.appendChild(row);
  });

  const buttons = makeElement('div', 'button-row');
  const cancel = makeElement('button', 'small-button', 'やめる');
  cancel.type = 'button';
  cancel.addEventListener('click', () => renderSpec(entry));
  const save = makeElement('button', 'small-button is-primary', '保存する');
  save.type = 'submit';
  buttons.appendChild(cancel);
  buttons.appendChild(save);
  form.appendChild(buttons);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const read = (name) => form.elements.namedItem(name).value.trim();
    const result = JSON.parse(JSON.stringify(spec)); // 中身を丸ごと写してから書き換える
    result.ratings = { ...(result.ratings || {}) };
    result.specs = { ...(result.specs || {}) };
    RATING_AXES.forEach(([key]) => { result.ratings[key] = clampScore(read(`rating_${key}`)); });
    SPEC_EDIT_FIELDS.forEach(([key]) => {
      const value = read(`spec_${key}`) || (key === 'price_used_note' ? '' : '不明');
      if (TOP_LEVEL_SPEC_KEYS.includes(key)) result[key] = value; else result.specs[key] = value;
    });

    // AIの元の値を、はじめて直すときに取っておく（5段階だったものは100点満点にそろえる）
    let aiResult = entry.spec.aiResult || JSON.parse(JSON.stringify(spec));
    if (fromFive) {
      aiResult = { ...aiResult, ratings: Object.fromEntries(RATING_AXES.map(([key]) => [key, Math.round((Number(aiResult.ratings?.[key]) || 0) * 20)])) };
    }
    const next = { ...entry.spec, result, aiResult, ratingScale: 100, editedAt: new Date().toISOString() };
    if (!editedParts(next).specs.length && !editedParts(next).ratings.length) {
      // 何も変わっていない（AIの値と同じ）なら、元の値を持つ必要はない
      delete next.aiResult;
      delete next.editedAt;
    }
    save.disabled = true;
    await saveSpecToSameCars(entry, next);
    specStatus.textContent = '';
    showToast('図鑑ページの値を保存しました');
  });

  specContent.appendChild(form);
  specContent.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function clampScore(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

// 図鑑データを、この記録と「同じ車種」（使い回しと同じ見分け方）の記録すべてに保存する
async function saveSpecToSameCars(entry, nextSpec) {
  const all = await dbGetAll();
  for (const other of all) {
    if (other.id !== entry.id && !(other.spec && carKey(other) === carKey(entry))) continue;
    other.spec = other.id === entry.id ? nextSpec : { ...nextSpec, reused: true };
    other.dirty = true; // サーバーにも送る
    await dbPut(other);
  }
  entry.spec = nextSpec;
  entry.dirty = true;
  cloudSyncSoon();
  renderSpec(entry);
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
  const record = await toStored(entry);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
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



// ===== アカウント（ログイン）と、図鑑のバックアップ（同期）=====
// ・ログインしていなければ、今までどおりスマホの中だけで使える。
// ・ログインしてメールの確認が済むと、図鑑をサーバーにバックアップする。別のスマホでログインすると図鑑が戻る。
// ・このスマホの図鑑の1台分には、次の印を付けて管理する：
//     serverId … サーバー側の番号（バックアップ済みなら付いている）
//     dirty    … スマホ側で変えたが、まだサーバーに送っていない
//     public   … 公開の状態 { publishAt, prefecture, withMemo, hidden }

const cloud = {
  me: null,        // サーバー上の自分の情報 { publicId, nickname, banned, entryCount, maxEntries }
  syncing: false,
  again: false,    // 同期中にもう一度頼まれたら、終わったあとにもう一度やる
  status: '',
};
const authState = () => window.jdmAuth || { configured: false, ready: false };
const loggedInUser = () => authState().user || null;
const isVerified = () => !!loggedInUser()?.emailVerified;
const cloudReady = () => isVerified() && !!cloud.me;

// ログインが必要な中継サーバーの機能を呼ぶ（身分証明書を付けて送る）
async function callMy(path, body, asBlob) {
  const token = await authState().getToken();
  const response = await fetch(new URL(path, WORKER_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body || {}),
  });
  if (asBlob && response.ok) return response.blob();
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    error.code = data?.code || ''; // 例：storage_full（写真の保存を休止中）
    throw error;
  }
  return data;
}

// ログインしなくても使える中継サーバーの機能を呼ぶ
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
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('写真を読み込めませんでした'));
    reader.readAsDataURL(blob);
  });
}

// サーバーに送る「文字の情報」だけを取り出す
function entryData(entry) {
  return {
    maker: entry.maker, name: entry.name, model_code: entry.model_code, period: entry.period,
    years: entry.years, place: entry.place, memo: entry.memo, method: entry.method,
    photoSource: entry.photoSource, createdAt: entry.createdAt, ai: entry.ai || null,
    kind: entry.kind || 'real', base: entry.base || '',
  };
}

// 削除したけれど、まだサーバーに伝えられていない記録の番号（次の同期で伝える）
function pendingDeletes() {
  try { return JSON.parse(localStorage.getItem('jdmzukan.pendingDeletes') || '[]'); } catch { return []; }
}
function setPendingDeletes(list) {
  try { localStorage.setItem('jdmzukan.pendingDeletes', JSON.stringify(list)); } catch { /* 保存できなくても続ける */ }
}

// 図鑑を変えたあとに呼ぶ。ログインしていれば、少しあとに同期する
let syncTimer = null;
function cloudSyncSoon() {
  if (!cloudReady()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow().catch(() => {}), 300);
}

// 同期：スマホとサーバーの図鑑を同じにする
async function syncNow() {
  if (!cloudReady()) return;
  if (cloud.syncing) { cloud.again = true; return; }
  cloud.syncing = true;
  setSyncStatus('同期中…');
  try {
    // 1. 削除をサーバーに伝える
    const deletes = pendingDeletes();
    for (const id of [...deletes]) {
      await callMy('my/delete', { id });
      setPendingDeletes(pendingDeletes().filter((x) => x !== id));
    }

    // 2. サーバーとスマホの一覧を比べる
    const server = (await callMy('my/list')).entries;
    const serverById = new Map(server.map((s) => [s.id, s]));
    const local = await dbGetAll();
    const localServerIds = new Set(local.map((e) => e.serverId).filter(Boolean));
    let noPhoto = 0; // 写真が読めず、バックアップもないので送れない記録の数
    let paused = 0;  // 写真の保存を休止中のため、送れなかった新しい記録の数（あとで自動で送る）

    for (const entry of local) {
      if (entry.serverId) {
        const remote = serverById.get(entry.serverId);
        if (!remote) {
          // 別のスマホで削除された
          await dbDelete(entry.id);
          continue;
        }
        if (!entry.photo) {
          // スマホの写真が読めなくなっていたら、バックアップから取り戻す
          setSyncStatus(`写真を取り戻しています…（${entry.name}）`);
          entry.photo = await callMy('my/photo', { id: entry.serverId }, true).catch(() => null);
        }
        if (entry.dirty) {
          const saved = await callMy('my/save', { id: entry.serverId, data: entryData(entry), spec: entry.spec || null });
          entry.dirty = false;
          entry.syncedAt = saved.updatedAt;
        } else if (remote.updatedAt > (entry.syncedAt || 0)) {
          // 別のスマホで変えられていたら、こちらに取り込む
          Object.assign(entry, remote.data, { spec: remote.spec || entry.spec || null, syncedAt: remote.updatedAt });
        }
        entry.public = remote.public;
        await dbPut(entry);
      } else if (!entry.photo) {
        // 写真が読めない記録はサーバーに送れない（ほかの記録の同期は続ける）
        noPhoto += 1;
      } else {
        // まだバックアップしていない → 写真ごと送る
        setSyncStatus(`バックアップ中…（${entry.name}）`);
        let saved;
        try {
          saved = await callMy('my/save', { data: entryData(entry), spec: entry.spec || null, photo: await blobToBase64(entry.photo) });
        } catch (error) {
          if (error.code !== 'storage_full') throw error;
          paused += 1; // スマホの中には残っているので、ほかの記録の同期は続ける
          continue;
        }
        entry.serverId = saved.id;
        entry.syncedAt = saved.updatedAt;
        entry.dirty = false;
        await dbPut(entry);
      }
    }

    // 3. サーバーにだけある記録（別のスマホで登録したもの）をスマホに取り込む
    const skip = new Set(pendingDeletes());
    for (const remote of server) {
      if (localServerIds.has(remote.id) || skip.has(remote.id)) continue;
      setSyncStatus(`図鑑を戻しています…（${remote.data.name}）`);
      const photo = await callMy('my/photo', { id: remote.id }, true);
      await dbAdd({
        ...remote.data,
        photo,
        spec: remote.spec || null,
        serverId: remote.id,
        syncedAt: remote.updatedAt,
        dirty: false,
        public: remote.public,
      });
    }

    const count = (await dbGetAll()).length - noPhoto - paused;
    const notes = [];
    if (noPhoto > 0) notes.push(`写真が読めない${noPhoto}台はバックアップできません（削除して登録し直してください）`);
    if (paused > 0) notes.push(`いまは写真の保存を休止しているため、新しい${paused}台はこのスマホの中だけにあります（再開したら自動でバックアップします）`);
    if (cloud.me) cloud.me.photosPaused = paused > 0 || cloud.me.photosPaused;
    setSyncStatus(`バックアップ済み（${count}台）${notes.length > 0 ? `。${notes.join('。')}` : ''}`);
    await renderZukan();
    if (detailEntry) {
      const fresh = (await dbGetAll()).find((e) => e.id === detailEntry.id);
      if (fresh && document.getElementById('screen-detail').classList.contains('is-active')) renderPublish(fresh);
    }
  } catch (error) {
    setSyncStatus(`同期できませんでした：${error.message}`);
  } finally {
    cloud.syncing = false;
    updateNoticeDot();
    if (cloud.again) {
      cloud.again = false;
      syncNow().catch(() => {});
    }
  }
}

function setSyncStatus(text) {
  cloud.status = text;
  const el = document.getElementById('sync-status');
  if (el) el.textContent = text;
  const el2 = document.getElementById('account-sync');
  if (el2) el2.textContent = text;
}

// ログイン状態が変わったとき
window.addEventListener('jdm-auth-changed', async () => {
  const user = loggedInUser();
  // 別の人がログインした（前の人のバックアップ済みの記録は、このスマホから片付ける）
  let lastUid = '';
  try { lastUid = localStorage.getItem('jdmzukan.uid') || ''; } catch { /* なくてもよい */ }
  if (user && lastUid && lastUid !== user.uid) await clearBackedUpEntries();
  try {
    if (user) localStorage.setItem('jdmzukan.uid', user.uid);
  } catch { /* なくてもよい */ }

  cloud.me = null;
  if (user && user.emailVerified) {
    try {
      let nickname = '';
      try { nickname = localStorage.getItem('jdmzukan.pendingNickname') || ''; } catch { /* なくてもよい */ }
      cloud.me = await callMy('me', { nickname });
      try { localStorage.removeItem('jdmzukan.pendingNickname'); } catch { /* なくてもよい */ }
    } catch (error) {
      setSyncStatus(`サーバーにつながりませんでした：${error.message}`);
    }
  }
  if (cloud.me) await loadBlocks();
  else { blockedUsers.clear(); saveBlocks(); } // ブロックはアカウントごとなので、ログアウトしたら外す
  await loadFollowing(); // フォローしている人（ログアウトしたら空にする）
  updateHeaderButton();
  updateShareBox();
  renderAccount();
  if (detailEntry && document.getElementById('screen-detail').classList.contains('is-active')) renderPublish(detailEntry);
  if (cloudReady()) syncNow();
  else setSyncStatus(user ? 'メールアドレスの確認が済むと、バックアップが始まります' : 'ログインしていないので、図鑑はこのスマホの中だけにあります');
});

// バックアップ済みの記録を、このスマホから消す（サーバーには残る）
async function clearBackedUpEntries() {
  for (const entry of await dbGetAll()) {
    if (entry.serverId) await dbDelete(entry.id);
  }
  setPendingDeletes([]);
  await renderZukan();
}


// ===== アカウントの画面 =====
const accountContent = document.getElementById('account-content');
let accountMode = 'login'; // 'login' | 'signup' | 'reset'
let accountNote = '';      // 画面を作り直しても残しておきたいお知らせ

// プロフィールのタブ（読み上げ用の名前に、ログインの状態を入れる）。以前は右上のボタンだった
function updateHeaderButton() {
  const tab = document.querySelector('.tab[data-screen="screen-account"]');
  const user = loggedInUser();
  tab.setAttribute('aria-label', !user ? 'プロフィール（ログインしていません）' : `プロフィール（${cloud.me?.nickname || 'ログイン中'}）`);
  updateNoticeDot();
}
document.querySelector('.tab[data-screen="screen-account"]').addEventListener('click', () => {
  renderAccount();
});

// ===== 通知 =====
// サーバーからお知らせを送る仕組みはまだないので、この端末にある記録（公開の状態など）からお知らせを作る。
// 「新しいお知らせ」の赤い点は、最後に通知を開いた時刻より新しいものがあるときに出す。
const NOTICE_SEEN_KEY = 'jdmzukan.noticeSeen';
const NOTICE_FIRST_KEY = 'jdmzukan.noticeFirst';

function readStore(key, fallback) {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function writeStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 保存できなくても続ける */ }
}
// はじめて使うときは「今」を既読にする（前からある公開で、いきなり赤い点が出ないように）
if (readStore(NOTICE_SEEN_KEY, null) === null) writeStore(NOTICE_SEEN_KEY, Date.now());

// 時刻のないお知らせは、はじめて見つけた時刻を覚えておく
function firstSeen(key) {
  const map = readStore(NOTICE_FIRST_KEY, {});
  if (!map[key]) { map[key] = Date.now(); writeStore(NOTICE_FIRST_KEY, map); }
  return map[key];
}

async function buildNotices() {
  const notices = [];
  const user = loggedInUser();
  if (!user) {
    notices.push({ time: 0, text: 'ログインすると、図鑑がバックアップされ、「みんな」に公開できるようになります。', action: ['ログインする', 'screen-account'] });
  } else if (!user.emailVerified) {
    notices.push({ time: 0, text: 'メールアドレスの確認がまだです。届いたメールのリンクを押してから、プロフィールの「確認した」を押してください。', action: ['プロフィールを開く', 'screen-account'] });
  }
  const now = Date.now();
  const entries = await dbGetAll();
  entries.forEach((entry) => {
    const name = fullName(entry.maker, entry.name);
    const p = entry.public;
    if (p && p.hidden) {
      notices.push({ time: firstSeen(`hidden:${entry.serverId}`), text: `「${name}」は通報を受けたため、確認が終わるまで「みんな」に表示されません。`, entry });
    } else if (p && p.publishAt <= now) {
      notices.push({ time: p.publishAt, text: `「${name}」が「みんな」に表示されました。`, entry });
      // いいね！の数が変わるたびに、新しいお知らせとして出す（同期したときに分かる）
      if (p.likes > 0) notices.push({ time: firstSeen(`likes:${entry.serverId}:${p.likes}`), text: `「${name}」にいいね！が${p.likes}件ついています。`, entry });
    } else if (p) {
      const when = new Date(p.publishAt);
      notices.push({ time: firstSeen(`wait:${entry.serverId}`), text: `「${name}」は ${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')} に「みんな」に表示されます。`, entry, quiet: true });
    }
    if (!entry.photo && !entry.serverId) {
      notices.push({ time: firstSeen(`nophoto:${entry.id}`), text: `「${name}」の写真が読めません。削除して登録し直してください。`, entry });
    }
  });
  // 実績（この端末で達成したもの。アップデート前から達成していた分は時刻なし）
  const earned = readStore(BADGE_KEY, {});
  BADGES.forEach((badge) => {
    if (earned[badge.id] > 1) notices.push({ time: earned[badge.id], text: `実績「${badge.name}」を達成しました。`, action: ['実績を見る', 'screen-badges'] });
  });
  notices.sort((a, b) => b.time - a.time);
  return notices;
}

// 新しいお知らせがあれば、「みんな」タブと、みんなの画面のベルの両方に赤い点を出す
async function updateNoticeDot() {
  const seen = readStore(NOTICE_SEEN_KEY, 0);
  const unread = (await buildNotices()).some((n) => n.time > seen && !n.quiet);
  document.getElementById('notice-dot').hidden = !unread;
  document.getElementById('notice-bell-dot').hidden = !unread;
}

async function renderNotices() {
  const seen = readStore(NOTICE_SEEN_KEY, 0);
  const notices = await buildNotices();
  const list = document.getElementById('notice-list');
  list.innerHTML = '';
  document.getElementById('notice-empty').hidden = notices.length > 0;
  notices.forEach((notice) => {
    const li = makeElement('li', `notice-item${notice.time > seen && !notice.quiet ? ' is-new' : ''}`);
    li.appendChild(makeElement('p', 'notice-text', notice.text));
    if (notice.time > 0) li.appendChild(makeElement('p', 'notice-time', timeAgo(notice.time)));
    if (notice.action) {
      const button = makeElement('button', 'small-button', notice.action[0]);
      button.addEventListener('click', () => { if (notice.action[1] === 'screen-account') renderAccount(); showScreen(notice.action[1]); window.scrollTo(0, 0); });
      li.appendChild(button);
    } else if (notice.entry) {
      const button = makeElement('button', 'small-button', '記録を開く');
      button.addEventListener('click', () => openEntry(notice.entry.id, null));
      li.appendChild(button);
    }
    list.appendChild(li);
  });
  writeStore(NOTICE_SEEN_KEY, Date.now()); // 開いたので既読にする
  document.getElementById('notice-dot').hidden = true;
  document.getElementById('notice-bell-dot').hidden = true;
}

// 通知は「みんな」の画面の右上のベルから開く（v0.30 で、下のタブの「通知」を「実績」に変えた）
document.getElementById('notice-open').addEventListener('click', async () => {
  showScreen('screen-notice');
  window.scrollTo(0, 0);
  await renderNotices();
  if (cloudReady()) { await syncNow().catch(() => {}); await renderNotices(); } // 最新の公開の状態を取りにいく
});
document.getElementById('notice-back').addEventListener('click', () => showScreen('screen-feed'));

// Firebase のエラーを、分かりやすい日本語にする
function authErrorText(error) {
  const messages = {
    'auth/email-already-in-use': 'そのメールアドレスは、もう登録されています。ログインしてください。',
    'auth/invalid-email': 'メールアドレスの形がおかしいです。',
    'auth/weak-password': 'パスワードが弱すぎます。8文字以上で、英字と数字をまぜてください。',
    'auth/password-does-not-meet-requirements': 'パスワードの条件を満たしていません。8文字以上で、英字と数字をまぜてください。',
    'auth/invalid-credential': 'メールアドレスかパスワードがちがいます。',
    'auth/wrong-password': 'パスワードがちがいます。',
    'auth/user-not-found': 'そのメールアドレスのアカウントはありません。',
    'auth/too-many-requests': '何度も失敗したので、しばらく待ってからもう一度試してください。',
    'auth/network-request-failed': 'インターネットにつながりませんでした。',
    'auth/requires-recent-login': '安全のため、もう一度パスワードを入れてください。',
  };
  return messages[error?.code] || `うまくいきませんでした（${error?.code || error?.message || '不明なエラー'}）`;
}

// 入力欄を作る小さな部品
function inputField(labelText, type, name, extra = {}) {
  const label = makeElement('label', '', labelText);
  const input = document.createElement('input');
  input.type = type;
  input.name = name;
  Object.assign(input, extra);
  label.appendChild(input);
  return label;
}
function linkButton(text, onClick) {
  const button = makeElement('button', 'text-button', text);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function renderAccount() {
  accountContent.innerHTML = '';
  renderProfileCard();
  const state = authState();
  if (!state.configured) {
    accountContent.appendChild(makeElement('p', 'hint', 'アカウント機能は準備中です。今はログインしなくても、図鑑はこのスマホの中で使えます。'));
    return;
  }
  if (state.failed) {
    accountContent.appendChild(makeElement('p', 'hint', 'ログインの仕組みを読み込めませんでした。インターネットにつながっているか確かめて、ページを開き直してください。'));
    return;
  }
  if (!state.ready) {
    accountContent.appendChild(makeElement('p', 'hint', '読み込み中…'));
    return;
  }
  const user = loggedInUser();
  if (!user) renderLoggedOut();
  else if (!user.emailVerified) renderUnverified(user);
  else renderLoggedIn(user);
}

// ログインしていないとき：ログイン／新規登録／パスワード再設定
function renderLoggedOut() {
  accountContent.appendChild(makeElement('p', 'hint',
    'ログインしなくても図鑑は使えます。アカウントを作ると、機種変更しても図鑑が残り、他の人に公開することもできます。'));
  const form = makeElement('form', 'publish-form account-form');
  const status = makeElement('p', 'hint');

  if (accountMode === 'signup') {
    form.appendChild(makeElement('h3', '', '新しくアカウントを作る'));
    form.appendChild(inputField('ニックネーム（公開したときに表示されます。本名は使わない）', 'text', 'nickname', { maxLength: 20, required: true, placeholder: '例：JDM好きの高専生' }));
    form.appendChild(inputField('メールアドレス', 'email', 'email', { required: true, autocomplete: 'email' }));
    form.appendChild(inputField('パスワード（8文字以上。英字と数字をまぜる）', 'password', 'password', { required: true, minLength: 8, autocomplete: 'new-password' }));
    form.appendChild(inputField('パスワード（確認のためもう一度）', 'password', 'password2', { required: true, minLength: 8, autocomplete: 'new-password' }));
    const terms = makeElement('label', 'check');
    const termsCheck = document.createElement('input');
    termsCheck.type = 'checkbox';
    termsCheck.required = true;
    terms.appendChild(termsCheck);
    const termsText = makeElement('span', '');
    const link = makeElement('a', '', '利用規約とプライバシーポリシー');
    link.href = 'terms.html';
    link.target = '_blank';
    termsText.appendChild(link);
    termsText.appendChild(document.createTextNode('に同意します。13歳以上で、18歳未満の場合は保護者の同意を得ています'));
    terms.appendChild(termsText);
    form.appendChild(terms);
    const submit = makeElement('button', 'big-button', 'アカウントを作る');
    submit.type = 'submit';
    form.appendChild(submit);
    form.appendChild(status);
    form.appendChild(linkButton('アカウントを持っている人はこちら（ログイン）', () => { accountMode = 'login'; renderAccount(); }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const f = (name) => form.elements.namedItem(name).value;
      const nickProblem = nicknameProblem(f('nickname'));
      if (nickProblem) { status.textContent = `${nickProblem}。`; return; }
      if (f('password') !== f('password2')) { status.textContent = '2つのパスワードが同じではありません。'; return; }
      if (!/[A-Za-z]/.test(f('password')) || !/[0-9]/.test(f('password'))) { status.textContent = 'パスワードは英字と数字をまぜてください。'; return; }
      submit.disabled = true;
      status.textContent = '作成中…';
      try {
        localStorage.setItem('jdmzukan.pendingNickname', f('nickname').trim());
      } catch { /* なくてもよい */ }
      try {
        await authState().signUp(f('email').trim(), f('password'));
        // 画面は「確認メールを送りました」に自動で変わる
      } catch (error) {
        status.textContent = authErrorText(error);
        submit.disabled = false;
      }
    });
  } else if (accountMode === 'reset') {
    form.appendChild(makeElement('h3', '', 'パスワードを忘れたとき'));
    form.appendChild(makeElement('p', 'hint small', '登録したメールアドレスに、パスワードを決め直すためのメールを送ります。'));
    form.appendChild(inputField('メールアドレス', 'email', 'email', { required: true, autocomplete: 'email' }));
    const submit = makeElement('button', 'big-button', '再設定のメールを送る');
    submit.type = 'submit';
    form.appendChild(submit);
    form.appendChild(status);
    form.appendChild(linkButton('ログインに戻る', () => { accountMode = 'login'; renderAccount(); }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await authState().resetPassword(form.elements.namedItem('email').value.trim());
        status.textContent = 'メールを送りました（届かないときは迷惑メールのフォルダも見てください）。';
        if (!form.querySelector('.mail-from')) status.after(mailFromBox());
      } catch (error) {
        status.textContent = authErrorText(error);
        submit.disabled = false;
      }
    });
  } else {
    form.appendChild(makeElement('h3', '', 'ログイン'));
    form.appendChild(inputField('メールアドレス', 'email', 'email', { required: true, autocomplete: 'email' }));
    form.appendChild(inputField('パスワード', 'password', 'password', { required: true, autocomplete: 'current-password' }));
    const submit = makeElement('button', 'big-button', 'ログイン');
    submit.type = 'submit';
    form.appendChild(submit);
    form.appendChild(status);
    form.appendChild(linkButton('パスワードを忘れた', () => { accountMode = 'reset'; renderAccount(); }));
    form.appendChild(linkButton('新しくアカウントを作る', () => { accountMode = 'signup'; renderAccount(); }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      status.textContent = 'ログイン中…';
      try {
        await authState().signIn(form.elements.namedItem('email').value.trim(), form.elements.namedItem('password').value);
      } catch (error) {
        status.textContent = authErrorText(error);
        submit.disabled = false;
      }
    });
  }
  accountContent.appendChild(form);
}

// 確認メールなどの送り主を知らせる枠（「noreply@…」だけだと、車図鑑からのメールだと気づきにくいため）
function mailFromBox() {
  const box = makeElement('div', 'mail-from');
  box.appendChild(makeElement('p', 'mail-from-label', '車図鑑からのメールは、この送り主から届きます'));
  box.appendChild(makeElement('p', 'mail-from-address', authState().mailFrom || 'noreply@（プロジェクトID）.firebaseapp.com'));
  box.appendChild(makeElement('p', 'hint small', '迷惑メールに入ることがあります。見つからないときは、このアドレスで検索してください。'));
  return box;
}

// ログインしたが、メールの確認がまだのとき
function renderUnverified(user) {
  accountContent.appendChild(makeElement('p', '', `${user.email} に確認メールを送りました。`));
  accountContent.appendChild(mailFromBox());
  accountContent.appendChild(makeElement('p', 'hint',
    'メールの中のリンクを押してから、下の「確認した」を押してください。届かないときは迷惑メールのフォルダも見てください。'));
  const status = makeElement('p', 'hint', accountNote);
  const setNote = (text) => {
    accountNote = text;
    status.textContent = text;
    renderAccount(); // 確認の状態が変わっていれば、画面を切り替える
  };
  const row = makeElement('div', 'button-row');
  const done = makeElement('button', 'small-button is-primary', '確認した');
  done.addEventListener('click', async () => {
    status.textContent = '確認中…';
    try {
      const fresh = await authState().refresh();
      setNote(fresh.emailVerified ? '' : 'まだ確認が済んでいないようです。メールのリンクを押しましたか？');
    } catch (error) {
      setNote(authErrorText(error));
    }
  });
  const resend = makeElement('button', 'small-button', '確認メールを送り直す');
  resend.addEventListener('click', async () => {
    try {
      await authState().resendVerification();
      setNote('送り直しました。');
    } catch (error) {
      setNote(authErrorText(error));
    }
  });
  row.appendChild(done);
  row.appendChild(resend);
  accountContent.appendChild(row);
  accountContent.appendChild(status);
  accountContent.appendChild(logoutButton());
}

// ログインしていて、メールの確認も済んでいるとき
function renderLoggedIn(user) {
  const me = cloud.me;
  accountContent.appendChild(makeElement('p', '', `ログイン中：${user.email}`));
  if (!me) {
    accountContent.appendChild(makeElement('p', 'hint', cloud.status || 'サーバーにつないでいます…'));
    accountContent.appendChild(logoutButton());
    return;
  }
  if (me.banned) accountContent.appendChild(makeElement('p', 'hint', 'このアカウントは、利用規約に反したため公開が停止されています。'));
  if (me.photosPaused) {
    accountContent.appendChild(makeElement('p', 'warn-box',
      'いまは、新しい写真のバックアップを休止しています（保存できる量の上限に近づいたため）。図鑑への登録はこれまでどおりでき、記録はこのスマホの中に残ります。再開したら自動でバックアップします。'));
  }
  if (me.nameHidden) {
    accountContent.appendChild(makeElement('p', 'warn-box',
      'ニックネームが通報されたため、運営者が確認するまで、ほかの人には「（確認中のアカウント）」と表示されます。本名や連絡先が入っていたら、変えてください。'));
  }

  // ニックネーム・自己紹介・アイコンは、上のプロフィールのカードの「プロフィールを編集」で変える（v0.30〜）

  // バックアップ
  accountContent.appendChild(makeElement('h3', 'section-title', 'バックアップ'));
  accountContent.appendChild(makeElement('p', 'hint small',
    `図鑑はサーバーにも保存され、別のスマホでログインすると戻ります（1人${me.maxEntries}台まで）。`));
  const sync = makeElement('p', 'hint');
  sync.id = 'account-sync';
  sync.textContent = cloud.status;
  accountContent.appendChild(sync);
  const syncButton = makeElement('button', 'small-button', '今すぐ同期する');
  syncButton.addEventListener('click', () => syncNow());
  accountContent.appendChild(syncButton);

  // 公開図鑑のリンク
  accountContent.appendChild(makeElement('h3', 'section-title', 'あなたの公開図鑑'));
  const link = makeElement('a', '', shareUrl(me.publicId));
  link.href = shareUrl(me.publicId);
  accountContent.appendChild(link);

  // ブロックしたアカウント
  accountContent.appendChild(makeElement('h3', 'section-title', 'ブロックしたアカウント'));
  const blockList = makeElement('ul', 'user-list');
  blockList.id = 'block-list';
  accountContent.appendChild(blockList);
  renderBlockList();

  accountContent.appendChild(logoutButton());

  // アカウントの削除
  const del = makeElement('details', 'account-box');
  del.appendChild(makeElement('summary', '', 'アカウントを削除する'));
  del.appendChild(makeElement('p', 'hint small',
    'サーバーに保存した図鑑・写真・公開した投稿と、アカウント（メールアドレスとパスワード）をすべて削除します。元に戻せません。このスマホの中の図鑑は残ります。'));
  const delForm = makeElement('form', 'publish-form');
  delForm.appendChild(inputField('確認のため、パスワードを入れてください', 'password', 'password', { required: true, autocomplete: 'current-password' }));
  const delButton = makeElement('button', 'small-button danger', 'アカウントを削除する');
  delButton.type = 'submit';
  delForm.appendChild(delButton);
  const delStatus = makeElement('p', 'hint');
  delForm.appendChild(delStatus);
  delForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!window.confirm('本当にアカウントを削除しますか？サーバーの図鑑と公開した投稿がすべて消えます。')) return;
    delButton.disabled = true;
    delStatus.textContent = '削除中…';
    try {
      await authState().reauth(delForm.elements.namedItem('password').value); // 本人確認
      await callMy('my/delete-account');
      // このスマホの記録から、サーバーの印を外す（スマホの中の図鑑は残す）
      for (const entry of await dbGetAll()) {
        delete entry.serverId;
        delete entry.public;
        delete entry.syncedAt;
        entry.dirty = false;
        await dbPut(entry);
      }
      setPendingDeletes([]);
      await authState().deleteUser();
      try { localStorage.removeItem('jdmzukan.uid'); } catch { /* なくてもよい */ }
      accountMode = 'login';
      window.alert('アカウントを削除しました。');
    } catch (error) {
      delStatus.textContent = authErrorText(error);
      delButton.disabled = false;
    }
  });
  del.appendChild(delForm);
  accountContent.appendChild(del);
}

function logoutButton() {
  const button = makeElement('button', 'small-button logout-button', 'ログアウト');
  button.addEventListener('click', async () => {
    const unsynced = (await dbGetAll()).filter((e) => !e.serverId || e.dirty).length;
    const message = unsynced > 0
      ? `まだバックアップされていない記録が${unsynced}台あります。ログアウトしても、それらはこのスマホに残ります。ログアウトしますか？`
      : 'ログアウトします。バックアップ済みの図鑑は、このスマホからは消えます（もう一度ログインすると戻ります）。よろしいですか？';
    if (!window.confirm(message)) return;
    await clearBackedUpEntries();
    try { localStorage.removeItem('jdmzukan.uid'); } catch { /* なくてもよい */ }
    await authState().signOut();
  });
  return button;
}


// ===== 公開（図鑑の詳しいページの「公開」欄）=====
const PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県',
  '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県',
  '大分県', '宮崎県', '鹿児島県', '沖縄県'];
const publishArea = document.getElementById('publish-area');

function shareUrl(publicId) {
  return `${location.origin}${location.pathname}?u=${publicId}`;
}

// 図鑑タブの「あなたの公開図鑑」欄
function updateShareBox() {
  const box = document.getElementById('share-box');
  box.hidden = !cloudReady();
  if (!cloudReady()) return;
  document.getElementById('share-name').textContent = cloud.me.nickname;
  document.getElementById('share-url').value = shareUrl(cloud.me.publicId);
}
document.getElementById('share-copy').addEventListener('click', async () => {
  const url = document.getElementById('share-url').value;
  try {
    await navigator.clipboard.writeText(url);
    showToast('リンクをコピーしました');
  } catch {
    document.getElementById('share-url').select();
  }
});
document.getElementById('share-open').addEventListener('click', () => {
  location.href = document.getElementById('share-url').value;
});

// 公開するまでの時間の選び方（サーバーの PUBLISH_DELAY_HOURS と同じ値）
const DELAY_CHOICES = [[0, 'すぐ'], [1, '1時間後'], [6, '6時間後'], [24, '24時間後（おすすめ）'], [72, '3日後']];
function delaySelect(selected = 24) {
  const select = document.createElement('select');
  DELAY_CHOICES.forEach(([hours, label]) => select.appendChild(new Option(label, String(hours))));
  select.value = String(selected);
  return select;
}
function delayLabel(hours) {
  return (DELAY_CHOICES.find(([h]) => h === Number(hours)) || [0, ''])[1].replace('（おすすめ）', '');
}
function whenText(ms) {
  const when = new Date(ms);
  return `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
}

function renderPublish(entry) {
  publishArea.innerHTML = '';
  if (!cloudReady()) {
    publishArea.appendChild(makeElement('p', 'hint', '公開するには、アカウントを作ってログインしてください（メールアドレスの確認まで必要です）。'));
    const go = makeElement('button', 'small-button', 'ログイン・新規登録');
    go.addEventListener('click', () => { renderAccount(); showScreen('screen-account'); });
    publishArea.appendChild(go);
    return;
  }
  if (entry.public) {
    const p = entry.public;
    const shown = Date.now() >= p.publishAt;
    publishArea.appendChild(makeElement('span', 'public-badge', p.hidden ? '非表示（運営者が確認中）' : (shown ? '公開中' : '公開待ち')));
    const when = new Date(p.publishAt);
    publishArea.appendChild(makeElement('p', 'hint', p.hidden
      ? '通報があったため、運営者が確認するまで表示されません。'
      : (shown ? 'みんなの投稿と公開図鑑に表示されています。' : `${whenText(when)} から表示されます。`)));
    if (shown && !p.hidden) {
      // ほかの人からの数（自分のいいね！は入れない。実績と同じ数え方）
      publishArea.appendChild(makeElement('p', 'like-total', `♥ いいね！ ${p.likes || 0}件${p.selfLiked ? '（このほかに自分のいいね！1件。実績には数えません）' : ''}`));
    }
    if (!p.hidden) publishArea.appendChild(captionEditor(entry));
    if (shown && !p.hidden) {
      publishArea.appendChild(shareButton({
        id: entry.serverId, maker: entry.maker, name: entry.name, caption: p.caption || '', nickname: cloud.me?.nickname, modelKey: groupKey(entry),
      }));
    }
    // まだ表示されていなければ、表示する時間を変えられる（今から○時間後にする）
    if (!shown && !p.hidden) {
      const row = makeElement('div', 'reschedule-row');
      const label = makeElement('label', '', '時間を変える：今から');
      const select = delaySelect(24);
      label.appendChild(select);
      const change = makeElement('button', 'small-button', '変える');
      change.addEventListener('click', async () => {
        change.disabled = true;
        try {
          const data = await callMy('my/reschedule', { id: entry.serverId, delayHours: Number(select.value) });
          entry.public = { ...entry.public, publishAt: data.publishAt };
          await dbPut(entry);
          resetRarity();
          renderPublish(entry);
          showToast(Number(select.value) === 0 ? '今すぐ表示されるようにしました' : `${whenText(data.publishAt)} に表示されるようにしました`);
        } catch (error) {
          showError(`時間を変えられませんでした：${error.message}`);
          change.disabled = false;
        }
      });
      row.append(label, change);
      publishArea.appendChild(row);
    }
    const stop = makeElement('button', 'small-button', '公開をやめる');
    stop.addEventListener('click', () => unpublishEntry(entry));
    publishArea.appendChild(stop);
    return;
  }
  publishArea.appendChild(makeElement('p', 'hint', 'この記録は公開していません（あなただけが見られます）。'));
  const open = makeElement('button', 'small-button', 'この記録を公開する');
  open.addEventListener('click', () => showPublishForm(entry));
  publishArea.appendChild(open);
}

function showPublishForm(entry) {
  publishArea.innerHTML = '';
  const form = makeElement('form', 'publish-form');

  const prefLabel = makeElement('label', '', '見た場所（都道府県まで）');
  const select = document.createElement('select');
  select.name = 'prefecture';
  select.appendChild(new Option('公開しない', ''));
  PREFECTURES.forEach((p) => select.appendChild(new Option(p, p)));
  prefLabel.appendChild(select);
  form.appendChild(prefLabel);

  // 公開するまでの時間。すぐ出すと「今この近くにいる」ことが分かってしまうので、選べるようにしてある
  const delayLabelEl = makeElement('label', '', '「みんな」に出るまでの時間');
  const delay = delaySelect(24);
  delay.name = 'delayHours';
  delayLabelEl.appendChild(delay);
  form.appendChild(delayLabelEl);
  const delayHint = makeElement('p', 'hint small');
  const updateDelayHint = () => {
    delayHint.textContent = delay.value === '0'
      ? 'すぐ公開すると、今この近くにいることや、車が今どこにあるかが分かってしまうことがあります。家や学校の近くで撮った車は、時間をあけるのがおすすめです。'
      : '時間をあけると、あなたや車の持ち主が今どこにいるか分かりにくくなります。';
  };
  updateDelayHint();
  delay.addEventListener('change', updateDelayHint);
  form.appendChild(delayHint);

  // ひとこと（v0.31〜）。みんなの投稿で、車名の下に出る。自分用のメモとは別（メモは公開しない）
  const captionLabel = makeElement('label', '', `ひとこと（${CAPTION_MAX}文字まで・なくてもよい）`);
  const captionInput = document.createElement('input');
  captionInput.name = 'caption';
  captionInput.maxLength = CAPTION_MAX;
  captionInput.placeholder = '例：雨上がりでボディがきれいだった';
  captionLabel.appendChild(captionInput);
  form.appendChild(captionLabel);
  form.appendChild(makeElement('p', 'hint small', 'みんなの投稿で、車名の下に表示されます。ナンバー・場所が細かく分かること・人の悪口は書かないでください。'));

  const okLabel = makeElement('label', 'check');
  const okCheck = document.createElement('input');
  okCheck.type = 'checkbox';
  okCheck.name = 'confirmed';
  okCheck.required = true;
  okLabel.appendChild(okCheck);
  okLabel.appendChild(makeElement('span', '',
    '写真のナンバーがぼかされていて、人の顔や家が分かるものが写っていないことを確認しました'));
  form.appendChild(okLabel);

  form.appendChild(makeElement('p', 'hint small',
    `「${cloud.me.nickname}」の名前で公開されます。表示は選んだ時間のあとからです。「公開をやめる」でいつでも消せます。`));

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
    const caption = captionInput.value.trim();
    const captionIssue = textProblem(caption, 'ひとこと');
    if (captionIssue) { status.textContent = `${captionIssue}。`; return; }
    submit.disabled = true;
    status.textContent = '送信中…';
    try {
      // まだバックアップしていなければ、先にサーバーへ送る
      if (!entry.serverId) {
        if (!entry.photo) throw new Error('この記録は写真が読めないため公開できません。削除して登録し直してください');
        const saved = await callMy('my/save', { data: entryData(entry), spec: entry.spec || null, photo: await blobToBase64(entry.photo) });
        entry.serverId = saved.id;
        entry.syncedAt = saved.updatedAt;
        entry.dirty = false;
      }
      const data = await callMy('my/publish', {
        id: entry.serverId, prefecture: select.value, withMemo: false, delayHours: Number(delay.value), caption,
      });
      entry.public = { publishAt: data.publishAt, prefecture: select.value, withMemo: false, caption: data.caption || '', hidden: false, likes: 0 };
      await dbPut(entry);
      resetRarity();
      renderPublish(entry);
      showToast(delay.value === '0' ? '公開しました' : `公開しました（${delayLabel(delay.value)}に表示）`);
    } catch (error) {
      status.textContent = `公開できませんでした：${error.message}`;
      submit.disabled = false;
    }
  });
  publishArea.appendChild(form);
}

// 公開中の「ひとこと」を見る・書き直す
function captionEditor(entry) {
  const box = makeElement('div', 'caption-edit');
  const show = () => {
    box.innerHTML = '';
    const current = entry.public.caption || '';
    box.appendChild(makeElement('p', current ? 'caption-now' : 'hint small', current ? `ひとこと：${current}` : 'ひとことは書いていません。'));
    const edit = makeElement('button', 'small-button', current ? 'ひとことを書き直す' : 'ひとことを書く');
    edit.addEventListener('click', editMode);
    box.appendChild(edit);
  };
  const editMode = () => {
    box.innerHTML = '';
    const form = makeElement('form', 'caption-form');
    const input = document.createElement('input');
    input.maxLength = CAPTION_MAX;
    input.value = entry.public.caption || '';
    input.setAttribute('aria-label', `ひとこと（${CAPTION_MAX}文字まで）`);
    input.placeholder = `ひとこと（${CAPTION_MAX}文字まで。空にすると消えます）`;
    const row = makeElement('div', 'button-row');
    const cancel = makeElement('button', 'small-button', 'やめる');
    cancel.type = 'button';
    cancel.addEventListener('click', show);
    const save = makeElement('button', 'small-button is-primary', '保存');
    save.type = 'submit';
    row.append(cancel, save);
    const status = makeElement('p', 'hint small');
    form.append(input, row, status);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const caption = input.value.trim();
      const issue = textProblem(caption, 'ひとこと');
      if (issue) { status.textContent = `${issue}。`; return; }
      save.disabled = true;
      try {
        const data = await callMy('my/caption', { id: entry.serverId, caption });
        entry.public = { ...entry.public, caption: data.caption };
        await dbPut(entry);
        show();
        showToast(data.caption ? 'ひとことを保存しました' : 'ひとことを消しました');
      } catch (error) {
        status.textContent = `保存できませんでした：${error.message}`;
        save.disabled = false;
      }
    });
    box.appendChild(form);
    input.focus();
  };
  show();
  return box;
}

async function unpublishEntry(entry) {
  if (!window.confirm('この記録の公開をやめます。みんなの投稿と公開図鑑から消えます（あなたの図鑑には残ります）。よろしいですか？')) return;
  try {
    await callMy('my/unpublish', { id: entry.serverId });
    delete entry.public;
    await dbPut(entry);
    resetRarity();
    renderPublish(entry);
    showToast('公開をやめました');
  } catch (error) {
    showError(`公開をやめられませんでした：${error.message}`);
  }
}


// ===== レア度 =====
// 「みんな」に表示されている中で、その車種を公開している人の数から★を決める（同じ人の何台目かは数えない）。
// 公開している人がまだ少ないうちは、どの車も「幻」になってしまうので「集計中」にする（人数はサーバーが決める）。
const RARITY_LEVELS = [ // [この人数まで, ★の数, 呼び名]
  [1, 5, '幻'], [3, 4, '激レア'], [9, 3, 'レア'], [29, 2, 'ちょっと珍しい'], [Infinity, 1, 'よく見る'],
];
const RARITY_TTL = 5 * 60 * 1000; // 5分たったら数え直す
const rarity = { counts: new Map(), total: null, min: 5, fetchedAt: 0, fresh: false };
// 自分が公開・時間変更・公開をやめたあとは、数え直す（ブラウザに残っている古い答えも使わない）
function resetRarity() {
  rarity.counts.clear();
  rarity.fetchedAt = 0;
  rarity.fresh = true;
  fillRarity(zukanList); // 図鑑の一覧の★も入れ直す
}

async function loadRarity(keys) {
  if (Date.now() - rarity.fetchedAt > RARITY_TTL) rarity.counts.clear();
  const missing = [...new Set(keys)].filter((key) => key && !rarity.counts.has(key));
  for (let i = 0; i < missing.length; i += 60) { // 1回に60車種まで
    const url = new URL('rarity', WORKER_URL);
    url.searchParams.set('keys', missing.slice(i, i + 60).join(','));
    const response = await fetch(url, rarity.fresh ? { cache: 'no-cache' } : {});
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error('レア度を読み込めませんでした');
    rarity.fresh = false;
    Object.entries(data.counts).forEach(([key, n]) => rarity.counts.set(key, n));
    rarity.total = data.totalUsers;
    rarity.min = data.minUsers;
    rarity.fetchedAt = Date.now();
  }
}

function rarityInfo(key) {
  if (rarity.total === null || !rarity.counts.has(key)) return null;
  if (rarity.total < rarity.min) return { pending: true };
  const n = rarity.counts.get(key);
  const [, stars, label] = RARITY_LEVELS.find(([max]) => n <= max);
  return { n, stars, label };
}
const starText = (stars) => '★'.repeat(stars) + '☆'.repeat(5 - stars);

// カードに入れる、レア度の入れ物（あとで fillRarity が中身を入れる）
function rarityPlaceholder(key) {
  const el = makeElement('div', 'rarity');
  el.dataset.rarityKey = key;
  return el;
}
async function fillRarity(root) {
  const els = [...root.querySelectorAll('[data-rarity-key]')];
  if (els.length === 0) return;
  try { await loadRarity(els.map((el) => el.dataset.rarityKey)); } catch { return; } // 通信できないときは出さない
  els.forEach((el) => {
    const info = rarityInfo(el.dataset.rarityKey);
    if (!info || info.pending) { el.textContent = ''; return; }
    el.textContent = `${starText(info.stars)} ${info.label}`;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', `レア度 5段階の${info.stars}、${info.label}`);
    el.className = `rarity rarity-${info.stars}`;
  });
}
// 詳しいページなどの1行の説明
async function showRarityLine(el, key) {
  el.textContent = '';
  el.dataset.for = key;
  try { await loadRarity([key]); } catch { return; }
  if (el.dataset.for !== key) return; // 待っている間に別の車を開いた
  const info = rarityInfo(key);
  if (!info) return;
  el.textContent = info.pending
    ? 'レア度：集計中（「みんな」に公開している人がまだ少ないため）'
    : `レア度 ${starText(info.stars)} ${info.label}（この車種を公開している人：${info.n > 0 ? `${info.n}人` : 'まだいません'}）`;
}

// 公開された1台の、車種の見分け用の名前（サーバーが返すもの。古いサーバーなら自分で作る）
const recordKey = (record) => record.modelKey || groupKey(record);


// ===== 他の人の公開図鑑を見る =====
// アドレスに ?u=公開ID が付いているとき（共有リンク）と、アプリの中（検索・投稿のニックネーム）から開く
const viewUserId = new URLSearchParams(location.search).get('u');
let publicReturnScreen = 'screen-feed';
if (viewUserId) showPublicZukan(viewUserId, null);

let publicFollowCounts = { followers: 0, following: 0 };
async function showPublicZukan(publicId, fromScreen) {
  publicReturnScreen = fromScreen || 'screen-feed';
  document.getElementById('public-start').hidden = Boolean(fromScreen); // リンクから来た人にだけ「自分も作る」を出す
  showScreen('screen-public');
  window.scrollTo(0, 0);
  const title = document.getElementById('public-title');
  const status = document.getElementById('public-status');
  const list = document.getElementById('public-list');
  list.innerHTML = '';
  document.getElementById('public-actions').innerHTML = '';
  const profileBox = document.getElementById('public-profile');
  profileBox.innerHTML = '';
  title.textContent = '公開図鑑';
  status.textContent = '読み込み中…';
  try {
    const response = await fetch(new URL(`u/${encodeURIComponent(publicId)}`, WORKER_URL));
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || '図鑑が見つかりません');
    title.textContent = `${data.nickname}さんの図鑑`;
    renderPublicActions(publicId, data.nickname);
    if (!isBlocked(publicId)) {
      // プロフィール（アイコン・自己紹介・飾った実績）。どれもなければ、アイコンとニックネームだけ
      profileBox.appendChild(profileCard({
        publicId, nickname: data.nickname, bio: data.bio, showcase: data.showcase, avatarAt: data.avatarAt || 0,
        followers: data.followers || 0, following: data.following || 0,
      }, false));
      publicFollowCounts = { followers: data.followers || 0, following: data.following || 0 };
    }
    if (isBlocked(publicId)) {
      status.textContent = 'ブロックしているアカウントです。図鑑は表示していません。';
      return;
    }
    // 同じ車種をまとめて、自分の図鑑と同じようにメーカーごとに並べる
    const map = new Map();
    data.entries.forEach((record) => {
      const key = recordKey(record);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(record);
    });
    const groups = [...map].map(([key, items]) => ({ key, items }));
    status.textContent = data.entries.length > 0 ? `${groups.length}車種・${data.entries.length}台が公開されています。` : 'まだ表示できる車がありません。';
    renderMakerSections(list, groups, makePublicCard, 'public-maker');
    fillRarity(list);
  } catch (error) {
    status.textContent = `表示できませんでした：${error.message}`;
  }
}

// 他の人の図鑑のカード（押すと、その車種のいちばん新しい投稿を開く）
function makePublicCard({ key, items }) {
  const latest = items[0];
  const card = makeElement('li', 'zukan-card');
  const img = document.createElement('img');
  img.alt = latest.name;
  img.loading = 'lazy';
  img.src = photoUrlOf(latest.id);
  card.appendChild(img);
  if (items.length > 1) card.appendChild(makeElement('span', 'count-badge', `×${items.length}`));
  const text = makeElement('div', 'card-text');
  const nameLine = makeElement('div', 'card-name', stripMaker(latest.maker, latest.name));
  const tag = replicaTag(latest.kind);
  if (tag) nameLine.appendChild(tag);
  text.appendChild(nameLine);
  if (latest.caption) text.appendChild(makeElement('div', 'card-caption', latest.caption)); // ひとこと（1行で切る）
  text.appendChild(rarityPlaceholder(key));
  if (latest.prefecture) text.appendChild(makeElement('div', '', latest.prefecture));
  card.appendChild(text);
  card.addEventListener('click', () => openPost(latest.id, latest, 'screen-public'));
  return card;
}
document.getElementById('public-back').addEventListener('click', () => {
  if (viewUserId && publicReturnScreen === 'screen-feed' && !feed.started) loadFeed(true);
  showScreen(publicReturnScreen);
});

// ニックネームを押したら、アプリの中でその人の図鑑を開く（リンクとしても残すので、長押しで共有もできる）
function userLinkTo(publicId, nickname, fromScreen, className = '') {
  const link = makeElement('a', className, nickname || '名無しの車好き');
  link.href = `${location.pathname}?u=${publicId}`;
  link.addEventListener('click', (event) => {
    event.preventDefault();
    showPublicZukan(publicId, fromScreen);
  });
  return link;
}


// ===== いいね！ =====
// ログインした人だけが押せる（1つの投稿に1回）。誰が押したかは出さず、数だけを出す。
// 自分の投稿にも押せる（v0.31〜）。数には入るが、実績（人気者など）と通知には数えない（サーバーが分けて数える）
const likedIds = new Set(); // 自分がいいね！した投稿の番号（この端末で覚えておく）

function likeButton(record) {
  const own = cloud.me && record.publicId === cloud.me.publicId;
  const button = makeElement('button', 'like-button');
  button.type = 'button';
  button.dataset.like = record.id;
  button.dataset.count = String(record.likes || 0);
  // 自分の投稿にも押せる（v0.31〜）。ただし、自分のいいね！は実績には数えない
  if (own) {
    button.dataset.own = '1';
    button.title = '自分の投稿です（自分のいいね！は実績に数えません）';
  }
  paintLike(button);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleLike(record.id);
  });
  return button;
}

// ハートの形と数を、今の状態に合わせて描き直す
function paintLike(button) {
  const liked = likedIds.has(button.dataset.like);
  const count = Number(button.dataset.count) || 0;
  button.textContent = `${liked ? '♥' : '♡'} ${count}`;
  button.classList.toggle('is-liked', liked);
  button.setAttribute('aria-pressed', String(liked));
  button.setAttribute('aria-label', button.dataset.own ? `いいね！ ${count}件（自分の投稿。自分のいいね！は実績に数えません）` : `いいね！ ${count}件`);
}
function paintAllLikes(id, count) {
  document.querySelectorAll(`[data-like="${id}"]`).forEach((button) => {
    if (count !== undefined) button.dataset.count = String(count);
    paintLike(button);
  });
}

async function toggleLike(id) {
  if (!cloudReady()) {
    showToast('いいね！するには、ログインしてください（プロフィールから）');
    return;
  }
  const like = !likedIds.has(id);
  const button = document.querySelector(`[data-like="${id}"]`);
  const before = Number(button?.dataset.count) || 0;
  // 先に見た目を変える（通信を待たない）。だめだったら元に戻す
  if (like) likedIds.add(id); else likedIds.delete(id);
  paintAllLikes(id, Math.max(0, before + (like ? 1 : -1)));
  try {
    const data = await callMy('my/like', { id, like });
    paintAllLikes(id, data.likes);
    if (like && button?.dataset.own) showToast('いいね！しました（自分の投稿へのいいね！は、実績には数えません）');
  } catch (error) {
    if (like) likedIds.delete(id); else likedIds.add(id);
    paintAllLikes(id, before);
    showToast(`いいね！できませんでした：${error.message}`);
  }
}

// 表示した投稿のうち、自分がいいね！したものを調べる
async function loadLiked(ids) {
  try {
    const data = await callMy('my/liked', { ids });
    // 調べた投稿は、サーバーの答えに合わせる（相手にブロックされて外れたいいね！の塗りも消す）
    ids.forEach((id) => likedIds.delete(id));
    data.liked.forEach((id) => likedIds.add(id));
    ids.forEach((id) => paintAllLikes(id));
  } catch { /* 調べられなくても、数は出ているので続ける */ }
}


// ===== 同じ車種を公開している人 =====
// excludePublicId：自分の図鑑から開いたときは、自分を一覧に出さない
async function renderSameModel(container, key, fromScreen, excludePublicId) {
  container.innerHTML = '';
  container.dataset.for = key;
  let users;
  try {
    const url = new URL('same', WORKER_URL);
    url.searchParams.set('key', key);
    const response = await fetch(url);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) return; // 古いサーバーや通信できないときは、何も出さない
    users = data.users.filter((user) => user.publicId !== excludePublicId && !isBlocked(user.publicId));
  } catch { return; }
  if (container.dataset.for !== key) return; // 待っている間に別の車を開いた
  container.appendChild(makeElement('h3', 'section-title', `同じ車種を公開している人（${users.length}人）`));
  if (users.length === 0) {
    container.appendChild(makeElement('p', 'hint', fromScreen === 'screen-detail'
      ? 'まだほかに公開している人はいません。'
      : 'まだいません。'));
    return;
  }
  const list = makeElement('ul', 'user-list');
  users.forEach((user) => {
    const li = makeElement('li', 'user-row');
    li.appendChild(userLinkTo(user.publicId, user.nickname, fromScreen, 'user-name'));
    li.appendChild(makeElement('span', 'user-count', `${user.count}台・${timeAgo(user.lastAt)}`));
    list.appendChild(li);
  });
  container.appendChild(list);
}


// ===== ブロック =====
// ブロックすると、その人の投稿・図鑑・検索結果があなたの画面に出なくなり、相手はあなたの投稿にいいね！できなくなる。
// 相手には知らせない。ブロックの一覧はサーバーにあり（別のスマホでも同じ）、この端末にも写しを置く
const BLOCKS_KEY = 'jdmzukan.blocks';
const blockedUsers = new Map(readStore(BLOCKS_KEY, [])); // 公開ID → ニックネーム
const isBlocked = (publicId) => blockedUsers.has(publicId);
function saveBlocks() { writeStore(BLOCKS_KEY, [...blockedUsers]); }

async function loadBlocks() {
  try {
    const data = await callMy('my/blocks');
    blockedUsers.clear();
    data.blocks.forEach((b) => blockedUsers.set(b.publicId, b.nickname));
    saveBlocks();
  } catch { /* 読めなくても、前に覚えた一覧で続ける */ }
}

async function setBlock(publicId, nickname, block) {
  if (!cloudReady()) {
    showToast('ブロックするには、ログインしてください（プロフィールから）');
    return false;
  }
  if (block && !window.confirm(`「${nickname}」さんをブロックしますか？\n・この人の投稿や図鑑が、あなたの画面に出なくなります\n・この人は、あなたの投稿にいいね！できなくなります\n・おたがいのフォローが外れます\n・相手には知らされません`)) return false;
  try {
    await callMy('my/block', { publicId, block });
    if (block) {
      blockedUsers.set(publicId, nickname);
      followChanges += 1;
      followingIds.delete(publicId); // フォローも外れる（サーバーでも、おたがいに外している）
      renderFollowingList();
      document.querySelectorAll(`[data-user="${publicId}"]`).forEach((el) => el.remove()); // 「みんな」から消す
    } else {
      blockedUsers.delete(publicId);
    }
    saveBlocks();
    renderBlockList();
    showToast(block ? `「${nickname}」さんをブロックしました` : `「${nickname}」さんのブロックを解除しました`);
    return true;
  } catch (error) {
    showError(`できませんでした：${error.message}`);
    return false;
  }
}

// プロフィールの「ブロックしたアカウント」
function renderBlockList() {
  const list = document.getElementById('block-list');
  if (!list) return;
  list.innerHTML = '';
  if (blockedUsers.size === 0) {
    list.appendChild(makeElement('li', 'hint', 'ブロックしているアカウントはありません。'));
    return;
  }
  blockedUsers.forEach((nickname, publicId) => {
    const li = makeElement('li', 'user-row');
    li.appendChild(makeElement('span', 'user-name', nickname));
    const undo = makeElement('button', 'small-button', '解除');
    undo.addEventListener('click', () => setBlock(publicId, nickname, false));
    li.appendChild(undo);
    list.appendChild(li);
  });
}

// 他の人の図鑑の上に出す「ブロック」「通報」（自分の図鑑のときは出さない）
const USER_REPORT_REASONS = [
  ['name', 'ニックネーム・自己紹介・アイコンが不適切（悪口・本名・連絡先・顔写真など）'],
  ['harass', '嫌がらせ・つきまとい'],
  ['impersonate', 'なりすまし'],
  ['spam', '宣伝・荒らし'],
  ['other', 'その他'],
];
function renderPublicActions(publicId, nickname) {
  const box = document.getElementById('public-actions');
  box.innerHTML = '';
  if (cloud.me && cloud.me.publicId === publicId) return;
  const row = makeElement('div', 'button-row');
  // フォロー（ブロックしている人はフォローしない）
  if (!isBlocked(publicId)) {
    const followRow = makeElement('div', 'button-row follow-row');
    followRow.appendChild(followButton(publicId, nickname, (followers) => {
      publicFollowCounts.followers = followers;
      const line = document.querySelector('#public-profile .follow-count');
      if (line) line.textContent = `フォロワー ${followers}人・フォロー中 ${publicFollowCounts.following}人`;
    }));
    box.appendChild(followRow);
  }
  const block = makeElement('button', 'small-button', isBlocked(publicId) ? 'ブロックを解除' : 'ブロック');
  block.addEventListener('click', async () => {
    const done = await setBlock(publicId, nickname, !isBlocked(publicId));
    if (done) showPublicZukan(publicId, publicReturnScreen); // 図鑑を出す・隠すを切り替える
  });
  const report = makeElement('button', 'small-button danger', 'アカウントを通報');
  row.append(block, report);
  box.appendChild(row);

  const form = makeElement('form', 'publish-form');
  form.hidden = true;
  form.appendChild(makeElement('p', '', 'アカウントを通報する理由'));
  USER_REPORT_REASONS.forEach(([value, label], i) => {
    const option = makeElement('label', 'check');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'reason';
    radio.value = value;
    if (i === 0) radio.required = true;
    option.append(radio, makeElement('span', '', label));
    form.appendChild(option);
  });
  const comment = inputField('くわしく（なくてもよい）', 'text', 'comment', { maxLength: 300 });
  form.appendChild(comment);
  form.appendChild(makeElement('p', 'hint small', '「ニックネーム・自己紹介・アイコンが不適切」の通報は、運営者が確認するまで、それらをすぐ隠します。'));
  const buttons = makeElement('div', 'button-row');
  const cancel = makeElement('button', 'small-button', 'やめる');
  cancel.type = 'button';
  const submit = makeElement('button', 'small-button is-primary', '通報する');
  submit.type = 'submit';
  buttons.append(cancel, submit);
  form.appendChild(buttons);
  const status = makeElement('p', 'hint');
  form.appendChild(status);
  box.appendChild(form);

  report.addEventListener('click', () => { form.hidden = false; report.hidden = true; });
  cancel.addEventListener('click', () => { form.hidden = true; report.hidden = false; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '送信中…';
    try {
      const data = await postJson('report-user', {
        publicId,
        reason: form.querySelector('input[name=reason]:checked')?.value,
        comment: form.elements.namedItem('comment').value,
      });
      status.textContent = data.nameHidden
        ? '通報しました。運営者が確認するまで、このニックネーム・自己紹介・アイコンを隠します。'
        : '通報しました。運営者が確認します。ご協力ありがとうございます。';
      if (data.nameHidden) {
        document.getElementById('public-title').textContent = '（確認中のアカウント）さんの図鑑';
        const profileBox = document.getElementById('public-profile');
        profileBox.innerHTML = '';
        profileBox.appendChild(profileCard({ publicId, nickname: '（確認中のアカウント）', bio: '', showcase: [], avatarAt: 0 }, false));
      }
      showToast('通報しました');
    } catch (error) {
      status.textContent = `送れませんでした：${error.message}`;
      submit.disabled = false;
    }
  });
}

// ニックネームとして使えるか（サーバーの worker.js の nicknameProblem と同じ確認。最後はサーバーが決める）
const NG_NICKNAME_WORDS = ['死ね', '殺す', 'ころす', 'fuck', 'shit', 'セックス', 'ちんこ', 'まんこ',
  '運営', 'うんえい', '公式', '管理者', '車図鑑'];
function nicknameProblem(name) {
  const lower = String(name || '').normalize('NFKC').toLowerCase();
  const flat = lower.replace(/[\s・._\-]/g, '');
  if (!flat) return 'ニックネームを入れてください';
  if ((flat.match(/[0-9]/g) || []).length >= 10) return '電話番号のような長い数字は使えません';
  if (/@|https?:|www\.|\.(com|jp|net|org|io)\b/.test(lower)) return 'メールアドレスやURLは使えません';
  const ng = NG_NICKNAME_WORDS.some((word) => flat.includes(word.normalize('NFKC').toLowerCase())) || /^admin|admin$/.test(flat);
  if (ng) return 'そのニックネームは使えません（悪口や、運営者と間違えやすい言葉は使えません）';
  return null;
}


// ===== 検索（アカウントと、公開された車）=====
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchResults = document.getElementById('search-results');
const searchStatus = document.getElementById('search-status');
let searchSerial = 0; // 古い検索の答えがあとから来ても無視するための番号

searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  searchInput.blur(); // スマホのキーボードを閉じる
  runSearch(searchInput.value);
});
document.getElementById('search-clear').addEventListener('click', clearSearch);

async function runSearch(text) {
  const q = text.trim();
  if (!q) { clearSearch(); return; }
  const serial = ++searchSerial;
  searchResults.hidden = false;
  document.getElementById('feed-area').hidden = true;
  searchStatus.textContent = '探しています…';
  const users = document.getElementById('search-users');
  const cars = document.getElementById('search-cars');
  users.innerHTML = '';
  cars.innerHTML = '';
  try {
    const url = new URL('search', WORKER_URL);
    url.searchParams.set('q', q);
    const response = await fetch(url);
    const data = await response.json().catch(() => null);
    if (serial !== searchSerial) return;
    if (!response.ok || !data) throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    data.users = data.users.filter((user) => !isBlocked(user.publicId));
    data.entries = data.entries.filter((record) => !isBlocked(record.publicId));
    data.users.forEach((user) => {
      const li = makeElement('li', 'user-row');
      li.appendChild(userLinkTo(user.publicId, user.nickname, 'screen-feed', 'user-name'));
      li.appendChild(makeElement('span', 'user-count', `${user.count}台を公開`));
      users.appendChild(li);
    });
    data.entries.forEach((record) => cars.appendChild(makeSearchCard(record)));
    document.getElementById('search-users-title').hidden = data.users.length === 0;
    document.getElementById('search-cars-title').hidden = data.entries.length === 0;
    searchStatus.textContent = data.users.length + data.entries.length === 0
      ? `「${q}」は見つかりませんでした（公開されている車とアカウントだけを探します）。`
      : `「${q}」：アカウント${data.users.length}件・車${data.entries.length}台`;
    fillRarity(cars);
  } catch (error) {
    if (serial === searchSerial) searchStatus.textContent = `探せませんでした：${error.message}`;
  }
}

function clearSearch() {
  searchSerial += 1;
  searchInput.value = '';
  searchResults.hidden = true;
  document.getElementById('feed-area').hidden = false;
  if (!feed.started) loadFeed(true);
}

function makeSearchCard(record) {
  const card = makeElement('li', 'zukan-card');
  const img = document.createElement('img');
  img.alt = record.name;
  img.loading = 'lazy';
  img.src = photoUrlOf(record.id);
  card.appendChild(img);
  const text = makeElement('div', 'card-text');
  const nameLine = makeElement('div', 'card-name', fullName(record.maker, record.name));
  const tag = replicaTag(record.kind);
  if (tag) nameLine.appendChild(tag);
  text.appendChild(nameLine);
  text.appendChild(rarityPlaceholder(recordKey(record)));
  text.appendChild(makeElement('div', '', `${record.nickname || '名無しの車好き'}さん`));
  card.appendChild(text);
  card.addEventListener('click', () => openPost(record.id, record, 'screen-feed'));
  return card;
}


// ===== 投稿1件の詳しい画面（みんなの投稿・公開図鑑から開く）=====
const postContent = document.getElementById('post-content');
const reportForm = document.getElementById('report-form');
const reportOpen = document.getElementById('report-open');
const reportStatus = document.getElementById('report-status');
let currentPostId = null;
let postReturnScreen = 'screen-feed';

function photoUrlOf(entryId) {
  return new URL(`photo/${entryId}`, WORKER_URL).toString();
}

async function openPost(entryId, summary, fromScreen) {
  currentPostId = entryId;
  postReturnScreen = fromScreen;
  reportForm.hidden = true;
  reportForm.reset();
  reportForm.querySelector('button[type=submit]').disabled = false; // 前の投稿を通報したあとでも、次の投稿は通報できるように
  reportOpen.hidden = false;
  reportStatus.textContent = '';
  if (summary.name) renderPost(summary);
  else { postContent.innerHTML = ''; postContent.appendChild(makeElement('p', 'hint', '読み込み中…')); } // シェアのリンクから来たとき
  showScreen('screen-post');
  window.scrollTo(0, 0);
  try {
    const response = await fetch(new URL(`e/${entryId}`, WORKER_URL));
    const data = await response.json().catch(() => null);
    if (currentPostId !== entryId) return;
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
  img.src = photoUrlOf(record.id);
  postContent.appendChild(img);
  postContent.appendChild(makeElement('h2', 'detail-title', fullName(record.maker, record.name)));
  const postTag = replicaTag(record.kind);
  if (postTag) postContent.lastChild.appendChild(postTag);
  if (record.caption) postContent.appendChild(makeElement('p', 'post-caption', record.caption)); // ひとこと
  const actions = makeElement('div', 'post-actions');
  actions.append(likeButton(record), shareButton(record));
  postContent.appendChild(actions);
  const rarityLine = makeElement('p', 'rarity-line');
  postContent.appendChild(rarityLine);
  showRarityLine(rarityLine, recordKey(record));
  const by = makeElement('p', 'hint');
  const userLink = userLinkTo(record.publicId, `${record.nickname || '名無しの車好き'}さんの図鑑を見る`, 'screen-post');
  by.appendChild(userLink);
  postContent.appendChild(by);
  const rows = [
    ['型式', record.model_code || '—'],
    ['前期・中期・後期', record.period || '不明'],
    ['年代', record.years || '—'],
    ['本物かレプリカか', kindText(record)],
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
  const same = makeElement('div');
  postContent.appendChild(same);
  renderSameModel(same, recordKey(record), 'screen-post', null);
  if (cloudReady()) loadLiked([record.id]);
}

document.getElementById('post-back').addEventListener('click', () => {
  if (postReturnScreen === 'screen-feed' && !feed.started && feed.mode !== 'ranking') loadFeed(true); // シェアのリンクから来たとき
  showScreen(postReturnScreen);
});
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
      entryId: currentPostId,
      reason: reportForm.elements.namedItem('reason').value,
      comment: reportForm.elements.namedItem('comment').value,
    });
    reportStatus.textContent = data.hidden
      ? '通報しました。この投稿は非表示になりました。運営者が確認します。'
      : '通報しました。運営者が確認します。ご協力ありがとうございます。';
    if (data.hidden) document.querySelectorAll(`[data-post="${currentPostId}"]`).forEach((el) => el.remove());
    showToast('通報しました');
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
const feed = { next: '', loading: false, started: false, done: false, mode: 'all', stale: false }; // mode：all（新着）・following（フォロー中）・ranking

async function loadFeed(reset) {
  if (feed.loading) return;
  if (reset) {
    feed.next = '';
    feed.done = false;
    feedList.innerHTML = '';
  }
  if (feed.done) return;
  if (feed.mode === 'following' && !cloudReady()) {
    feedStatus.textContent = 'ログインすると、フォローしている人の投稿だけを見られます（プロフィールから）。';
    feed.done = true;
    return;
  }
  feed.loading = true;
  feed.started = true;
  feed.stale = false;
  const mode = feed.mode;
  feedStatus.textContent = '読み込み中…';
  try {
    let data;
    if (mode === 'following') {
      data = await callMy('my/feed-following', { before: feed.next || '' });
    } else {
      const url = new URL('feed', WORKER_URL);
      if (feed.next) url.searchParams.set('before', feed.next);
      const response = await fetch(url);
      data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    }
    if (mode !== feed.mode) return; // 待っている間に切り替えた
    data.items.filter((item) => !isBlocked(item.publicId)).forEach((item) => feedList.appendChild(makeFeedCard(item)));
    fillRarity(feedList);
    if (cloudReady()) loadLiked(data.items.map((item) => item.id)); // 自分が押したものはハートを塗る
    feed.next = data.next;
    feed.done = !data.next;
    if (feedList.children.length === 0) {
      feedStatus.textContent = mode === 'following'
        ? (followingIds.size === 0
          ? 'まだ誰もフォローしていません。気に入った人の図鑑を開いて「フォローする」を押してみましょう。'
          : 'フォローしている人の投稿は、まだありません。')
        : 'まだ投稿がありません。図鑑から車を公開してみましょう（選んだ時間のあとに、ここに出ます）。';
    }
    else feedStatus.textContent = feed.done ? 'ここまでです' : '';
  } catch (error) {
    feedStatus.textContent = `読み込めませんでした：${error.message}`;
  } finally {
    feed.loading = false;
  }
}

function makeFeedCard(item) {
  const card = makeElement('li', 'feed-card');
  card.dataset.post = item.id;
  card.dataset.user = item.publicId; // ブロックしたときに、その人のカードをまとめて消すため
  const head = makeElement('div', 'feed-card-head');
  head.appendChild(avatarNode(item.publicId, item.avatarAt || 0, item.nickname, 'small'));
  head.appendChild(userLinkTo(item.publicId, item.nickname, 'screen-feed', 'feed-user'));
  head.appendChild(makeElement('span', 'feed-meta', [item.prefecture, timeAgo(item.publishAt)].filter(Boolean).join('・')));
  card.appendChild(head);
  const img = document.createElement('img');
  img.className = 'feed-photo';
  img.alt = item.name;
  img.loading = 'lazy';
  img.src = photoUrlOf(item.id);
  card.appendChild(img);
  const name = makeElement('div', 'feed-name', fullName(item.maker, item.name));
  const tag = replicaTag(item.kind);
  if (tag) name.appendChild(tag);
  card.appendChild(name);
  if (item.caption) card.appendChild(makeElement('p', 'post-caption', item.caption)); // ひとこと（車名の下）
  card.appendChild(rarityPlaceholder(recordKey(item)));
  card.appendChild(likeButton(item));
  const sub = [item.model_code, item.period !== '不明' ? item.period : ''].filter(Boolean).join('・');
  if (sub) card.appendChild(makeElement('div', 'feed-sub', sub));
  const open = () => openPost(item.id, item, 'screen-feed');
  img.addEventListener('click', open);
  name.addEventListener('click', open);
  return card;
}

document.querySelector('.tab[data-screen="screen-feed"]').addEventListener('click', () => {
  if (feed.mode === 'ranking') loadRanking(false);
  else if (!feed.started || feed.stale) loadFeed(true);
});
document.getElementById('feed-reload').addEventListener('click', () => {
  if (feed.mode === 'ranking') loadRanking(true);
  else loadFeed(true);
});
if ('IntersectionObserver' in window) {
  new IntersectionObserver((items) => {
    const visible = items.some((i) => i.isIntersecting);
    const onFeed = document.getElementById('screen-feed').classList.contains('is-active');
    if (visible && onFeed && feed.started && !feed.done) loadFeed(false);
  }, { rootMargin: '400px' }).observe(feedStatus);
}

// ===== フォロー（v0.32〜）=====
// フォローしている人は、サーバーから一覧をもらって、この端末で覚えておく（ボタンの形を決めるため）
const followingIds = new Map(); // 公開ID → { nickname, avatarAt }
let followingLoaded = false;
let followChanges = 0; // 一覧を読んでいる間に、フォローやブロックをしたら、古い一覧で上書きしないため
async function loadFollowing() {
  if (!cloudReady()) { followingIds.clear(); followingLoaded = false; paintFollowButtons(); return; }
  const startedAt = followChanges;
  try {
    const data = await callMy('my/following', {});
    if (startedAt !== followChanges) return;
    followingIds.clear();
    data.following.forEach((u) => followingIds.set(u.publicId, u));
    followingLoaded = true;
    paintFollowButtons();
    renderFollowingList();
  } catch {
    // 通信できないときは、前の一覧のまま
  }
}
// 画面にあるフォローのボタンを、今の状態に合わせて描き直す
function paintFollowButtons() {
  document.querySelectorAll('.follow-button[data-follow]').forEach((button) => {
    const on = isFollowing(button.dataset.follow);
    button.textContent = on ? 'フォロー中' : 'フォローする';
    button.classList.toggle('is-following', on);
    button.setAttribute('aria-pressed', String(on));
  });
}
const isFollowing = (publicId) => followingIds.has(publicId);

// フォローする・やめる。答えは相手のフォロワーの数（失敗したら null）
async function setFollow(publicId, nickname, follow) {
  if (!cloudReady()) {
    showToast('フォローするには、ログインしてください（プロフィールから）');
    return null;
  }
  try {
    followChanges += 1;
    const data = await callMy('my/follow', { publicId, follow });
    followChanges += 1;
    if (follow) followingIds.set(publicId, { publicId, nickname }); else followingIds.delete(publicId);
    paintFollowButtons();
    showToast(follow ? `${nickname}さんをフォローしました` : `${nickname}さんのフォローをやめました`);
    if (feed.mode === 'following') feed.stale = true; // フォロー中の投稿は、次に開いたときに読み直す
    renderFollowingList();
    return data.followers;
  } catch (error) {
    showToast(`できませんでした：${error.message}`);
    return null;
  }
}

function followButton(publicId, nickname, onChange) {
  const button = makeElement('button', 'small-button follow-button');
  button.dataset.follow = publicId;
  const paint = () => {
    const on = isFollowing(publicId);
    button.textContent = on ? 'フォロー中' : 'フォローする';
    button.classList.toggle('is-following', on);
    button.setAttribute('aria-pressed', String(on));
  };
  paint();
  button.addEventListener('click', async () => {
    const on = isFollowing(publicId);
    if (on && !window.confirm(`${nickname}さんのフォローをやめますか？`)) return;
    button.disabled = true;
    const followers = await setFollow(publicId, nickname, !on);
    button.disabled = false;
    paint();
    if (followers !== null && onChange) onChange(followers);
  });
  return button;
}

// プロフィールタブの「フォロー中の人」（開け閉めできる一覧）
function renderFollowingList() {
  const box = document.getElementById('following-box');
  if (!box) return;
  box.innerHTML = '';
  if (!cloudReady() || !followingLoaded) return;
  const details = makeElement('details', 'following-details');
  details.appendChild(makeElement('summary', '', `フォロー中の人（${followingIds.size}人）`));
  if (followingIds.size === 0) {
    details.appendChild(makeElement('p', 'hint', 'まだ誰もフォローしていません。気に入った人の図鑑を開いて「フォローする」を押すと、「みんな」の「フォロー中」にその人の投稿が並びます。'));
  } else {
    const ul = makeElement('ul', 'user-list');
    followingIds.forEach((u, publicId) => {
      const li = makeElement('li', 'user-row');
      li.appendChild(avatarNode(publicId, u.avatarAt || 0, u.nickname, 'small'));
      li.appendChild(userLinkTo(publicId, u.nickname, 'screen-account'));
      ul.appendChild(li);
    });
    details.appendChild(ul);
  }
  box.appendChild(details);
}

// ===== 「みんな」の切り替え：新着・フォロー中・今週のランキング（v0.32〜）=====
function setFeedMode(mode) {
  feed.mode = mode;
  document.querySelectorAll('.feed-mode').forEach((b) => {
    const on = b.dataset.mode === mode;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.getElementById('feed-area').hidden = mode === 'ranking';
  document.getElementById('ranking-area').hidden = mode !== 'ranking';
  document.getElementById('feed-hint').textContent = mode === 'following'
    ? 'フォローしている人の投稿が、新しい順に並びます。'
    : '公開した人が選んだ時間のあとに、新しい順に並びます。ナンバーが読めるなど問題のある投稿は「通報」してください。';
  if (mode === 'ranking') loadRanking(false);
  else { feed.loading = false; loadFeed(true); } // 読み込み中の古い方は、切り替えに気づいて止まる
}
document.querySelectorAll('.feed-mode').forEach((b) => b.addEventListener('click', () => setFeedMode(b.dataset.mode)));

// ----- 今週のランキング -----
const ranking = { data: null, at: 0 };
async function loadRanking(force) {
  const area = document.getElementById('ranking-list');
  const status = document.getElementById('ranking-status');
  if (!force && ranking.data && Date.now() - ranking.at < 5 * 60 * 1000) { renderRanking(); return; }
  status.textContent = '読み込み中…';
  try {
    const response = await fetch(new URL('ranking', WORKER_URL));
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || `サーバーの返事が読めませんでした（${response.status}）`);
    ranking.data = data;
    ranking.at = Date.now();
    status.textContent = '';
    renderRanking();
  } catch (error) {
    area.innerHTML = '';
    status.textContent = `読み込めませんでした：${error.message}`;
  }
}

function renderRanking() {
  const area = document.getElementById('ranking-list');
  const data = ranking.data;
  area.innerHTML = '';
  if (!data) return;
  const notBlocked = (item) => !isBlocked(item.publicId);
  const section = (title, note) => {
    const box = makeElement('section', 'ranking-section');
    box.appendChild(makeElement('h3', 'section-title', title));
    if (note) box.appendChild(makeElement('p', 'hint small', note));
    area.appendChild(box);
    return box;
  };
  // 投稿の行（順位・写真・車名・ひとこと・持ち主・右の数字）
  const postRow = (item, rank, right) => {
    const li = makeElement('li', 'rank-row');
    li.appendChild(makeElement('span', `rank-no${rank <= 3 ? ` is-top${rank}` : ''}`, String(rank)));
    const img = document.createElement('img');
    img.className = 'rank-photo';
    img.alt = '';
    img.loading = 'lazy';
    img.src = photoUrlOf(item.id);
    li.appendChild(img);
    const text = makeElement('div', 'rank-text');
    text.appendChild(makeElement('p', 'rank-name', fullName(item.maker, item.name)));
    if (item.caption) text.appendChild(makeElement('p', 'rank-caption', item.caption));
    text.appendChild(makeElement('p', 'rank-user', `${item.nickname}さん`));
    li.appendChild(text);
    li.appendChild(makeElement('span', 'rank-value', right));
    li.addEventListener('click', () => openPost(item.id, item, 'screen-feed'));
    return li;
  };
  const days = data.days || 7;
  // いいね！
  const likeBox = section('♥ 今週いいね！が多い車', `この${days}日間に、ほかの人から付いたいいね！の数で並べています（自分のいいね！は数えません）。`);
  const likes = data.likes.filter(notBlocked);
  if (likes.length === 0) likeBox.appendChild(makeElement('p', 'hint', 'まだありません。気に入った投稿に、いいね！してみましょう。'));
  else {
    const ul = makeElement('ul', 'rank-list');
    likes.forEach((item, i) => ul.appendChild(postRow(item, i + 1, `♥ ${item.weekLikes}`)));
    likeBox.appendChild(ul);
  }
  // 激レア
  const rareBox = section('★ 今週見つかった激レア車', `この${days}日間に公開された車のうち、その車種を公開している人が3人以下のものです。`);
  if (!data.rarityReady) {
    rareBox.appendChild(makeElement('p', 'hint', `「みんな」に公開している人が${data.minUsers}人以上になると出ます。`));
  } else {
    const rare = data.rare.filter(notBlocked);
    if (rare.length === 0) rareBox.appendChild(makeElement('p', 'hint', '今週はまだ見つかっていません。'));
    else {
      const ul = makeElement('ul', 'rank-list');
      rare.forEach((item, i) => {
        const [, stars, label] = RARITY_LEVELS.find(([max]) => item.owners <= max);
        ul.appendChild(postRow(item, i + 1, `${'★'.repeat(stars)} ${label}`));
      });
      rareBox.appendChild(ul);
    }
  }
  // たくさん見つけた人
  const hunterBox = section('📷 今週たくさん見つけた人', `この${days}日間に公開した車の数です。`);
  const hunters = data.hunters.filter(notBlocked);
  if (hunters.length === 0) hunterBox.appendChild(makeElement('p', 'hint', 'まだいません。'));
  else {
    const ul = makeElement('ul', 'rank-list');
    hunters.forEach((u, i) => {
      const li = makeElement('li', 'rank-row is-user');
      li.appendChild(makeElement('span', `rank-no${i < 3 ? ` is-top${i + 1}` : ''}`, String(i + 1)));
      li.appendChild(avatarNode(u.publicId, u.avatarAt || 0, u.nickname));
      li.appendChild(makeElement('p', 'rank-name rank-text', `${u.nickname}さん`));
      li.appendChild(makeElement('span', 'rank-value', `${u.count}台`));
      li.addEventListener('click', () => showPublicZukan(u.publicId, 'screen-feed'));
      ul.appendChild(li);
    });
    hunterBox.appendChild(ul);
  }
  area.appendChild(makeElement('p', 'hint small', '5分ごとに新しくなります。'));
}

// ===== 投稿のシェア（v0.32〜）=====
// 写真・車名・レア度・ひとことを、1200×1200 の1枚の画像にまとめる。
// スマホの「共有」が使えればそれで送る。使えなければ、画像の保存・X・LINE・リンクのコピーを選べる画面を出す
const postLink = (id) => new URL(`${location.pathname}?p=${encodeURIComponent(id)}`, location.origin).toString();

async function makeShareImage(record) {
  const W = 1200;
  const H = 1200;
  const PHOTO_H = 840;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#111418';
  ctx.fillRect(0, 0, W, H);
  // 写真（まん中を、枠いっぱいに切り抜く）
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.crossOrigin = 'anonymous'; // サーバーの写真を、画像として書き出せるようにする
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error('写真を読み込めませんでした'));
    i.src = photoUrlOf(record.id);
  });
  const scale = Math.max(W / img.width, PHOTO_H / img.height);
  const sw = W / scale;
  const sh = PHOTO_H / scale;
  ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, W, PHOTO_H);
  // 写真の下に赤い線
  ctx.fillStyle = '#e63946';
  ctx.fillRect(0, PHOTO_H, W, 6);
  const sans = getComputedStyle(document.body).fontFamily;
  const serif = '"Shippori Mincho B1", "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", "Noto Serif CJK JP", serif';
  const fit = (text, max, size, weight, family) => {
    let s = size;
    do { ctx.font = `${weight} ${s}px ${family}`; s -= 2; } while (ctx.measureText(text).width > max && s > 20);
  };
  const pad = 56;
  ctx.textBaseline = 'alphabetic';
  // 車名
  const name = fullName(record.maker, record.name);
  ctx.fillStyle = '#f2f2f2';
  fit(name, W - pad * 2 - 260, 64, 'bold', sans);
  ctx.fillText(name, pad, PHOTO_H + 100);
  // レア度（分かるときだけ）とひとこと
  let y = PHOTO_H + 160;
  const info = rarityInfo(recordKey(record));
  if (info && !info.pending) {
    ctx.fillStyle = '#d9b85c';
    ctx.font = `bold 40px ${sans}`;
    ctx.fillText(`${starText(info.stars)}  ${info.label}`, pad, y);
    y += 62;
  }
  if (record.caption) {
    ctx.fillStyle = '#c9d1d9';
    fit(`「${record.caption}」`, W - pad * 2 - 260, 34, 'normal', sans);
    ctx.fillText(`「${record.caption}」`, pad, y);
  }
  // 右下に「車図鑑」（車だけ赤く大きく）と、見つけた人
  ctx.textAlign = 'right';
  ctx.font = `800 64px ${serif}`;
  const zw = ctx.measureText('図鑑').width;
  ctx.fillStyle = '#f2f2f2';
  ctx.fillText('図鑑', W - pad, H - 64);
  ctx.fillStyle = '#e63946';
  ctx.font = `800 82px ${serif}`;
  ctx.fillText('車', W - pad - zw - 4, H - 64);
  ctx.fillStyle = '#8b949e';
  ctx.textAlign = 'left';
  fit(`${record.nickname || '名無しの車好き'}さんが見つけた`, 600, 30, 'normal', sans);
  ctx.fillText(`${record.nickname || '名無しの車好き'}さんが見つけた`, pad, H - 64);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を作れませんでした'))), 'image/jpeg', 0.9));
}

const shareDialog = document.getElementById('share-dialog');
let shareUrlObject = '';
async function shareRecord(record) {
  const text = `${fullName(record.maker, record.name)}を見つけた！ #車図鑑`;
  const url = postLink(record.id);
  shareDialog.hidden = false;
  document.body.classList.add('has-dialog');
  const preview = document.getElementById('share-preview');
  const status = document.getElementById('share-status');
  preview.removeAttribute('src');
  status.textContent = '画像を作っています…';
  document.getElementById('share-buttons').hidden = true;
  try {
    await loadRarity([recordKey(record)]).catch(() => {});
    const blob = await makeShareImage(record);
    if (shareUrlObject) URL.revokeObjectURL(shareUrlObject);
    shareUrlObject = URL.createObjectURL(blob);
    preview.src = shareUrlObject;
    status.textContent = '';
    const file = new File([blob], 'kuruma-zukan.jpg', { type: 'image/jpeg' });
    const native = document.getElementById('share-native');
    const canFiles = Boolean(navigator.canShare && navigator.canShare({ files: [file] }));
    native.hidden = !canFiles;
    native.onclick = async () => {
      try { await navigator.share({ files: [file], text: `${text}\n${url}` }); } catch { /* やめたときは何もしない */ }
    };
    const save = document.getElementById('share-save');
    save.href = shareUrlObject;
    save.download = 'kuruma-zukan.jpg';
    document.getElementById('share-x').href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
    document.getElementById('share-line').href = `https://social-plugins.line.me/lineit/share?url=${encodeURIComponent(url)}`;
    document.getElementById('share-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(url); showToast('リンクをコピーしました'); } catch { window.prompt('このリンクをコピーしてください', url); }
    };
    document.getElementById('share-buttons').hidden = false;
  } catch (error) {
    status.textContent = `画像を作れませんでした：${error.message}`;
  }
}
function closeShare() {
  shareDialog.hidden = true;
  document.body.classList.remove('has-dialog');
}
document.getElementById('share-close').addEventListener('click', closeShare);
shareDialog.addEventListener('click', (event) => { if (event.target === shareDialog) closeShare(); });

function shareButton(record) {
  const button = makeElement('button', 'small-button share-button', 'シェア');
  button.type = 'button';
  button.addEventListener('click', (event) => { event.stopPropagation(); shareRecord(record); });
  return button;
}

// アドレスに ?p=投稿の番号 が付いているとき（シェアしたリンク）は、その投稿を開く
const viewPostId = new URLSearchParams(location.search).get('p');
if (viewPostId && !viewUserId) openPost(viewPostId, { id: viewPostId }, 'screen-feed');


// ===== 実績バッジ =====
// この端末の図鑑から数える（サーバーは使わない）。一度達成したら、記録を消しても達成のまま
// mark（丸の中の印）の書き方：
//   ふつうの文字 … そのまま（3文字以上は小さく）
//   「1日\n10台」 … \n で2行に分ける（㍿のような組み文字ふう）
//   「tri:ロ」   … 同じ字を「品」の形に3つ並べる
//   「svg:rotor」… ロータリーエンジン（おむすび形のローターとハウジング）の絵
const BADGE_KEY = 'jdmzukan.badges';
const BADGES = [
  // ----- 登録の数 -----
  { id: 'first', cat: 'count', mark: '初', name: 'はじめの1台', desc: '1台を登録する', need: 1, have: (s) => s.total },
  { id: 'ten', cat: 'count', mark: '10', name: '10台', desc: '10台を登録する', need: 10, have: (s) => s.total },
  { id: 'fifty', cat: 'count', mark: '50', name: '50台', desc: '50台を登録する', need: 50, have: (s) => s.total },
  { id: 'hundred', cat: 'count', mark: '100', name: '100台', desc: '100台を登録する', need: 100, have: (s) => s.total },
  { id: 'day10', cat: 'count', mark: '1日\n10台', name: '1日に10台', desc: '同じ日に10台を登録する', need: 10, have: (s) => s.bestDay },
  { id: 'again', cat: 'count', mark: '再会', name: 'また会えた', desc: '同じ車種を5回登録する', need: 5, have: (s) => s.maxSame },
  // ----- 名車コレクション：ロータリー -----
  { id: 'rotary1', cat: 'rotary', mark: 'svg:rotor', name: 'ロータリー発見！', desc: 'ロータリーエンジンの車を1台登録する', need: 1, have: (s) => s.rotary },
  { id: 'rotary', cat: 'rotary', mark: 'tri:ロ', name: 'ロータリー3台', desc: 'ロータリーエンジンの車を3台登録する', need: 3, have: (s) => s.rotary },
  { id: 'rx7all', cat: 'rotary', mark: 'tri:7', name: 'RX-7 三世代', desc: 'RX-7 の SA・FC・FD をそろえる（車名か型式の欄で判断）', need: 3, have: (s) => s.rx7All },
  { id: 'rx8', cat: 'rotary', mark: '8', name: '最後のロータリー', desc: 'RX-8 を登録する', need: 1, have: (s) => s.rx8 },
  { id: 'cosmo', cat: 'rotary', mark: '初ロ', name: 'はじまりのロータリー', desc: 'コスモスポーツを登録する', need: 1, have: (s) => s.cosmo },
  // ----- 名車コレクション：GT-R -----
  { id: 'gtr', cat: 'gtr', mark: 'GTR', name: 'なんでもGT-R3台', desc: 'どの世代でもよいので、GT-R（レプリカ以外）を3台登録する', need: 3, have: (s) => s.gtr },
  { id: 'gen2gtr', cat: 'gtr', mark: 'R', name: '第2世代GT-R', desc: 'GT-R の R32・R33・R34 をそろえる（車名か型式の欄で判断）', need: 3, have: (s) => s.gen2GTR },
  { id: 'hakoken', cat: 'gtr', mark: '箱', name: 'ハコスカとケンメリ', desc: '初代（ハコスカ）と2代目（ケンメリ）の GT-R を両方登録する', need: 2, have: (s) => s.hakoKen },
  { id: 'r35', cat: 'gtr', mark: '35', name: 'NISSAN GT-R', desc: 'R35 GT-R を登録する（型式の欄か、2007年以降の「GT-R」で判断）', need: 1, have: (s) => s.r35 },
  { id: 'gtrall', cat: 'gtr', mark: '全', name: 'GT-R 全世代', desc: 'ハコスカ・ケンメリ・R32・R33・R34・R35 の6世代をそろえる', need: 6, have: (s) => s.gtrAll },
  // ----- 名車コレクション：時代 -----
  { id: 'nineties', cat: 'era', mark: '90', name: '90年代ヒーロー', desc: '1990年代の車を10台登録する（年代の欄から数える）', need: 10, have: (s) => s.nineties },
  { id: 'era280', cat: 'era', mark: '280', name: '280馬力の時代', desc: '1989〜2004年の車を10台登録する（年代の欄から数える）', need: 10, have: (s) => s.era280 },
  { id: 'showa', cat: 'era', mark: '昭', name: '昭和の名車', desc: '1988年までに出た車を10台登録する（年代の欄から数える）', need: 10, have: (s) => s.showa },
  { id: 'oldtimer', cat: 'era', mark: '旧', name: '旧車ハンター', desc: '1979年までに出た車を5台登録する（年代の欄から数える）', need: 5, have: (s) => s.oldtimer },
  { id: 'reiwa', cat: 'era', mark: '令', name: '令和の新車', desc: '2019年以降に出た車を10台登録する（年代の欄から数える）', need: 10, have: (s) => s.reiwa },
  // ----- 名車コレクション：シリーズ（同じ名前の車の世代や兄弟をそろえる）-----
  { id: 'heiseiabc', cat: 'series', mark: 'ABC', name: '平成ABC', desc: 'マツダ AZ-1・ホンダ ビート・スズキ カプチーノの3台をそろえる', need: 3, have: (s) => s.heiseiABC },
  { id: 'supragens', cat: 'series', mark: 'A', name: 'スープラ新旧', desc: 'スープラの A80 と A90 を両方登録する（型式の欄か「GRスープラ」で判断）', need: 2, have: (s) => s.supraGens },
  { id: 'hachiroku', cat: 'series', mark: '86', name: 'ハチロク兄弟', desc: 'AE86 のレビンとトレノを両方登録する', need: 2, have: (s) => s.hachiroku },
  { id: 'hachiroku2', cat: 'series', mark: '86\n新旧', name: 'ハチロク新旧', desc: 'AE86 と、新しい 86（ZN6）か GR86（ZN8）を両方登録する', need: 2, have: (s) => s.hachiroku2 },
  { id: 'silvia', cat: 'series', mark: 'S', name: 'シルビア三代', desc: 'シルビアの S13・S14・S15 をそろえる（車名か型式の欄で判断）', need: 3, have: (s) => s.silvia },
  { id: 'roadster', cat: 'series', mark: 'MX', name: 'ロードスター全世代', desc: 'ロードスターの NA・NB・NC・ND をそろえる（車名か型式の欄で判断）', need: 4, have: (s) => s.roadster },
  { id: 'nsx', cat: 'series', mark: 'NSX', name: 'NSX 新旧', desc: '初代（NA1・NA2）と2代目（NC1）の NSX を両方登録する', need: 2, have: (s) => s.nsx },
  { id: 'typer3', cat: 'series', mark: 'TR', name: 'タイプR三兄弟', desc: 'シビック・インテグラ・NSX の「タイプR」をそろえる', need: 3, have: (s) => s.typeR3 },
  { id: 'evogens', cat: 'series', mark: 'エボ', name: 'ランエボ三世代', desc: 'ランサーエボリューションを3つの世代そろえる（型式か「エボIV」のような書き方で判断）', need: 3, have: (s) => s.evoGens },
  { id: 'zgens', cat: 'series', mark: 'Z', name: 'フェアレディZ 三世代', desc: 'フェアレディZ を3つの世代そろえる（S30・S130・Z31・Z32・Z33・Z34・RZ34 の型式で判断）', need: 3, have: (s) => s.zGens },
  { id: 'mr2', cat: 'series', mark: 'MR', name: 'MR2 三世代', desc: 'MR2 の AW11・SW20 と、MR-S（ZZW30）をそろえる', need: 3, have: (s) => s.mr2 },
  { id: 'hondas', cat: 'series', mark: 'エス', name: 'ホンダ「S」の系譜', desc: 'S500・S600・S800 のどれかと、S2000、S660 をそろえる', need: 3, have: (s) => s.hondaS },
  { id: 'grfamily', cat: 'series', mark: 'GR', name: 'GR の4兄弟', desc: 'GRヤリス・GRカローラ・GR86・GRスープラ をそろえる', need: 4, have: (s) => s.grFamily },
  // ----- 名車コレクション：ライバル（競い合った車をそろえる。外国の車も）-----
  { id: 'wrcrivals', cat: 'rival', mark: 'WRC', name: 'WRCの宿敵', desc: 'ランサーエボリューションとインプレッサWRX を両方登録する', need: 2, have: (s) => s.wrcRivals },
  { id: 'hakosavanna', cat: 'rival', mark: '箱\n対RX', name: 'ハコスカとサバンナ', desc: 'レースで競い合った、ハコスカ GT-R とサバンナ（RX-3）を両方登録する', need: 2, have: (s) => s.hakoSavanna },
  { id: 'gtr911', cat: 'rival', mark: '911', name: 'GT-R と 911', desc: 'R35 GT-R と、ポルシェ 911 を両方登録する', need: 2, have: (s) => s.gtr911 },
  { id: 'italy', cat: 'rival', mark: '伊', name: '跳ね馬と猛牛', desc: 'フェラーリとランボルギーニを両方登録する', need: 2, have: (s) => s.italy },
  { id: 'lemans', cat: 'rival', mark: 'LM', name: 'ル・マンの宿敵', desc: 'フォード GT（GT40）とフェラーリを両方登録する', need: 2, have: (s) => s.leMans },
  { id: 'german3', cat: 'rival', mark: '独', name: 'ドイツ御三家', desc: 'メルセデス・ベンツ、BMW、アウディの車をそろえる', need: 3, have: (s) => s.german3 },
  { id: 'pony', cat: 'rival', mark: '米', name: 'マスタングとカマロ', desc: 'フォード マスタングとシボレー カマロを両方登録する', need: 2, have: (s) => s.pony },
  // ----- スーパーカー・ハイパーカー -----
  { id: 'super1', cat: 'super', mark: 'SC', name: 'スーパーカー発見', desc: 'スーパーカーを1台登録する（フェラーリ・ランボルギーニ・マクラーレンや、LFA・NSX など）', need: 1, have: (s) => s.superCars },
  { id: 'super10', cat: 'super', mark: 'SC\n10台', name: 'スーパーカー10台', desc: 'スーパーカーを10台登録する', need: 10, have: (s) => s.superCars },
  { id: 'superbrands', cat: 'super', mark: 'SC\n3社', name: 'スーパーカー3ブランド', desc: 'フェラーリ・ランボルギーニ・マクラーレン・ブガッティ・パガーニ・ケーニグセグ・リマックのうち3つ', need: 3, have: (s) => s.superBrands },
  { id: 'hyper', cat: 'super', mark: 'HC', name: 'ハイパーカー', desc: 'ハイパーカーを1台登録する（ブガッティ・パガーニ・ケーニグセグや、ラ フェラーリ・P1・918 など）', need: 1, have: (s) => s.hyperCars },
  { id: 'lfa', cat: 'super', mark: 'LFA', name: '天使の咆哮', desc: 'レクサス LFA を登録する', need: 1, have: (s) => s.lfa },
  { id: 'v12', cat: 'super', mark: 'V12', name: '12気筒', desc: 'V型12気筒エンジンの車を登録する（図鑑ページのエンジンの欄で判断）', need: 1, have: (s) => s.v12 },
  // ----- コンセプトカー -----
  { id: 'concept1', cat: 'concept', mark: '夢', name: '夢の車', desc: 'コンセプトカーを1台登録する（車名に「コンセプト」「Concept」「VISION」などがあるもの）', need: 1, have: (s) => s.concepts },
  { id: 'concept5', cat: 'concept', mark: '夢\n5台', name: '夢の車5台', desc: 'コンセプトカーを5台登録する', need: 5, have: (s) => s.concepts },
  { id: 'conceptmakers', cat: 'concept', mark: '未来', name: '3社の未来', desc: '3つのメーカーのコンセプトカーを登録する', need: 3, have: (s) => s.conceptMakers },
  { id: 'rotarydream', cat: 'concept', mark: '夢ロ', name: 'ロータリーの夢', desc: 'マツダの RX-VISION か ICONIC SP を登録する', need: 1, have: (s) => s.rotaryDream },
  // ----- メーカー -----
  { id: 'makers', cat: 'maker', mark: '社', name: '5つのメーカー', desc: '5つのメーカーの車を登録する', need: 5, have: (s) => s.makers },
  { id: 'big8', cat: 'maker', mark: '8', name: '大手8社制覇', desc: 'トヨタ・日産・ホンダ・マツダ・三菱・スバル・スズキ・ダイハツの車を全部登録する（レクサスはトヨタとして数える）', need: 8, have: (s) => s.big8 },
  { id: 'mitsuoka', cat: 'maker', mark: '光', name: '光岡を見た', desc: '光岡の車を1台登録する', need: 1, have: (s) => s.mitsuoka },
  // ----- レプリカ -----
  { id: 'replica', cat: 'replica', mark: '仕', name: 'そっくりさん', desc: 'レプリカ・仕様車を1台登録する', need: 1, have: (s) => s.replica },
  { id: 'replicahunter', cat: 'replica', mark: '狩', name: 'レプリカハンター', desc: 'レプリカ・仕様車を5台登録する', need: 5, have: (s) => s.replica },
  // ----- 図鑑ページ（P はページの数）-----
  { id: 'pages1', cat: 'pages', mark: '1P', name: 'はじめての図鑑ページ', desc: '1車種の図鑑ページを作る', need: 1, have: (s) => s.pages },
  { id: 'pages', cat: 'pages', mark: '10P', name: '図鑑ページ10枚', desc: '10車種の図鑑ページを作る', need: 10, have: (s) => s.pages },
  { id: 'pages50', cat: 'pages', mark: '50P', name: '図鑑ページ50枚', desc: '50車種の図鑑ページを作る', need: 50, have: (s) => s.pages },
  { id: 'pages100', cat: 'pages', mark: '100P', name: '図鑑ページ100枚', desc: '100車種の図鑑ページを作る', need: 100, have: (s) => s.pages },
  // ----- みんなと -----
  { id: 'publish', cat: 'social', mark: '公', name: '公開デビュー', desc: '1台を「みんな」に公開する', need: 1, have: (s) => s.published },
  // いいね！は3段階（♥の数で段階が分かるようにする）
  // 自分で押したいいね！は数えない（サーバーが「ほかの人からの数」だけを返す。v0.31〜）
  { id: 'popular', cat: 'social', mark: '♥', name: '人気者', desc: '公開した車に、ほかの人からのいいね！が合計10件つく（自分で押したいいね！は数えません）', need: 10, have: (s) => s.likes },
  { id: 'popular50', cat: 'social', mark: '♥♥', name: '大人気', desc: '公開した車に、ほかの人からのいいね！が合計50件つく（自分で押したいいね！は数えません）', need: 50, have: (s) => s.likes },
  { id: 'popular100', cat: 'social', mark: '♥♥♥', name: 'スーパースター', desc: '公開した車に、ほかの人からのいいね！が合計100件つく（自分で押したいいね！は数えません）', need: 100, have: (s) => s.likes },
  { id: 'local', cat: 'social', mark: '県', name: 'ご当地', desc: '5つの都道府県で見た車を公開する（都道府県を選んで公開したものだけ）', need: 5, have: (s) => s.prefectures },
  // ----- いろいろ -----
  { id: 'night', cat: 'misc', mark: '夜', name: '夜ふかし', desc: '夜10時〜朝4時に1台登録する', need: 1, have: (s) => s.night },
  { id: 'earlybird', cat: 'misc', mark: '朝', name: '早起き', desc: '朝5時台に1台登録する', need: 1, have: (s) => s.early },
];
const badgeById = (id) => BADGES.find((badge) => badge.id === id);

// 実績のカテゴリ（実績タブでは、この順に、開け閉めできる箱にして並べる）
// 3つ目は大きなまとまり（名車コレクション）。同じまとまりのカテゴリは、まとまりの箱の中に入れる
const BADGE_CATEGORIES = [
  ['count', '登録の数'],
  ['rotary', 'ロータリー', '名車コレクション'],
  ['gtr', 'GT-R', '名車コレクション'],
  ['era', '時代', '名車コレクション'],
  ['series', 'シリーズ', '名車コレクション'],
  ['rival', 'ライバル', '名車コレクション'],
  ['super', 'スーパーカー・ハイパーカー'],
  ['concept', 'コンセプトカー'],
  ['maker', 'メーカー'],
  ['replica', 'レプリカ'],
  ['pages', '図鑑ページ'],
  ['social', 'みんなと'],
  ['misc', 'いろいろ'],
];

// 車名と型式をまとめて、書き方の違いをそろえた文字にする（例：「スカイラインGT-R」「BNR32」→「スカイラインgtr bnr32」）
const carText = (entry) => `${normalizeText(entry.name)} ${normalizeText(entry.model_code)}`;
const isMaker = (entry, maker) => normalizeMaker(entry.maker) === normalizeMaker(maker);
const BIG8 = ['トヨタ', '日産', 'ホンダ', 'マツダ', '三菱', 'スバル', 'スズキ', 'ダイハツ'].map(normalizeMaker);

// 外国のメーカー（ブランド）の書き方の違い。レア度の「見分け用の名前」（normalizeMaker）は変えずに、実績の判断だけで使う
// （normalizeMaker を変えると、サーバーにある前からの記録と名前がずれて、レア度が分かれてしまうため）
const BRAND_ALIASES = Object.fromEntries(Object.entries({
  ferrari: ['フェラーリ', 'ferrari'],
  lamborghini: ['ランボルギーニ', 'lamborghini', 'ランボ'],
  mclaren: ['マクラーレン', 'mclaren'],
  bugatti: ['ブガッティ', 'bugatti'],
  pagani: ['パガーニ', 'pagani'],
  koenigsegg: ['ケーニグセグ', 'ケーニッグセグ', 'koenigsegg'],
  rimac: ['リマック', 'rimac'],
  porsche: ['ポルシェ', 'porsche'],
  mercedes: ['メルセデス・ベンツ', 'メルセデス', 'ベンツ', 'メルセデスAMG', 'mercedes-benz', 'mercedes', 'mercedes-amg', 'benz'],
  bmw: ['BMW', 'ビーエムダブリュー'],
  audi: ['アウディ', 'audi'],
  ford: ['フォード', 'ford'],
  chevrolet: ['シボレー', 'chevrolet', 'chevy'],
  aston: ['アストンマーティン', 'アストンマーチン', 'aston martin'],
  acura: ['アキュラ', 'acura'],
}).map(([key, names]) => [key, names.map(normalizeText)]));
function brandOf(entry) {
  const m = normalizeText(entry.maker);
  return Object.keys(BRAND_ALIASES).find((key) => BRAND_ALIASES[key].includes(m)) || null;
}
const SUPER_BRANDS = ['ferrari', 'lamborghini', 'mclaren', 'bugatti', 'pagani', 'koenigsegg', 'rimac'];
const HYPER_BRANDS = ['bugatti', 'pagani', 'koenigsegg', 'rimac'];
const word = (t, w) => new RegExp(`(^|\\s)${w}(\\s|$)`).test(t); // 「gt」「f1」「86」のような短い名前は、前後が区切りのときだけ
const isFordGT = (e, t) => brandOf(e) === 'ford' && (word(t, 'gt') || /fordgt|gt40/.test(t));

// ハイパーカー：ブガッティ・パガーニ・ケーニグセグ・リマックと、ラ フェラーリ・P1・918 などの限られた車
function isHyper(e) {
  if (e.kind === 'replica') return false;
  const t = carText(e);
  const brand = brandOf(e);
  if (HYPER_BRANDS.includes(brand)) return true;
  if (brand === 'ferrari') return /laferrari|ラフェラーリ|enzo|エンツォ/.test(t);
  if (brand === 'mclaren') return /(^|\s)p1|senna|セナ/.test(t) || word(t, 'f1');
  if (brand === 'porsche') return /918/.test(t);
  if (brand === 'aston') return /valkyrie|バルキリー/.test(t);
  if (brand === 'mercedes') return /amgone|amgワン/.test(t);
  return false;
}
// スーパーカー：決まったブランドの車と、LFA・NSX・918・カレラGT・フォード GT・R8 などの車（ハイパーカーも入る）
function isSuper(e) {
  if (e.kind === 'replica') return false;
  if (isHyper(e) || SUPER_BRANDS.includes(brandOf(e))) return true;
  const t = carText(e);
  const brand = brandOf(e);
  if (isMaker(e, 'レクサス')) return t.includes('lfa');
  if (isMaker(e, 'ホンダ') || brand === 'acura') return t.includes('nsx');
  if (brand === 'porsche') return /918|カレラgt|carreragt|959/.test(t);
  if (brand === 'audi') return word(t, 'r8') || /^r8/.test(t);
  if (brand === 'mercedes') return /slr|sls/.test(t);
  if (isFordGT(e, t)) return true;
  return false;
}
// コンセプトカー：車名か型式に「コンセプト」「Concept」「VISION」などが入っているもの
const CONCEPT_RE = /コンセプト|concept|ショーカー|showcar|プロトタイプ|prototype|vision|ビジョン|iconicsp|アイコニックsp/;
const isConcept = (e) => e.kind !== 'replica' && CONCEPT_RE.test(carText(e));

// GT-R の6世代の見分け方（車名か型式の欄）。ハコスカ・ケンメリは「GT-R」と書いてあるものだけ（GT や GT-X は数えない）
const GTR_GENS = [
  ['hako', (e, t) => t.includes('gtr') && /kpgc10(?!\d)|pgc10(?!\d)|ハコスカ/.test(t)],
  ['kenmeri', (e, t) => t.includes('gtr') && /kpgc110|ケンメリ/.test(t)],
  ['r32', (e, t) => t.includes('gtr') && t.includes('r32')],
  ['r33', (e, t) => t.includes('gtr') && t.includes('r33')],
  ['r34', (e, t) => t.includes('gtr') && t.includes('r34')],
  ['r35', (e, t) => t.includes('gtr') && (t.includes('r35') || (!t.includes('スカイライン') && firstYear(e) >= 2007))],
];
const nissanGen = (index) => (e, t) => isMaker(e, '日産') && GTR_GENS[index][1](e, t);

// ロードスターの世代（NA・NB・NC・ND）。型式（例：NA6CE、NB8C、NCEC、ND5RC）か、「ロードスター NA」のような書き方で判断
function roadsterGen(t) {
  if (/na[68]/.test(t)) return 'a';
  if (/nb[68]/.test(t)) return 'b';
  if (/ncec/.test(t)) return 'c';
  if (/nd5|nde/.test(t)) return 'd';
  const found = t.match(/(?:^|[^a-z])n([abcd])(?:[^a-z]|$)/); // 「ロードスター(nd)」「ロードスター nd」
  return found ? found[1] : null;
}

// ランエボの世代（I〜X）。型式（CD9A＝I、CE9A＝II・III、CN9A＝IV、CP9A＝V・VI、CT9A＝VII〜IX、CZ4A＝X）か「エボIV」「Evo 9」
const EVO_CODES = { cd9a: 1, ce9a: 2, cn9a: 4, cp9a: 5, ct9a: 7, cz4a: 10 };
const ROMAN = { x: 10, ix: 9, viii: 8, vii: 7, vi: 6, v: 5, iv: 4, iii: 3, ii: 2, i: 1 };
function evoGen(t) {
  const code = Object.keys(EVO_CODES).find((c) => t.includes(c));
  if (code) return EVO_CODES[code];
  const m = t.match(/(?:evolution|evo|エボリューション|エボ)(x|ix|viii|vii|vi|v|iv|iii|ii|i|10|[1-9])(?![a-z0-9])/);
  if (!m) return null;
  return ROMAN[m[1]] || Number(m[1]);
}
// フェアレディZ の世代（型式で判断。HS30・GS130 なども含む）
function zGen(t) {
  if (t.includes('rz34')) return 'rz34';
  return ['s130', 's30', 'z31', 'z32', 'z33'].find((c) => t.includes(c)) || (/(?<!r)z34/.test(t) ? 'z34' : null);
}

// 「そろえる」実績のために、見つかった種類を数える（同じ種類を何台登録しても1つ）
function collectKinds(entries, rules) {
  const found = new Set();
  entries.filter((e) => e.kind !== 'replica').forEach((entry) => {
    rules.forEach(([kind, test]) => { if (test(entry, carText(entry))) found.add(kind); });
  });
  return found.size;
}
// 世代などの「値」を出す関数で、ちがう値がいくつあるかを数える
function countValues(entries, valueOf) {
  return new Set(entries.filter((e) => e.kind !== 'replica').map((e) => valueOf(e, carText(e))).filter((v) => v !== null && v !== undefined)).size;
}

// ロータリー車：マツダ系の「RX-7」「RX-8」「コスモ」「サバンナ」など、または図鑑ページのエンジン欄に「ロータリー」
// （レクサスの「RX」を数えないように、名前で見るのはマツダ系だけ）
const MAZDA_FAMILY = ['マツダ', 'ユーノス', 'アンフィニ', 'eunos', 'efini'].map(normalizeText);
const isMazda = (e) => MAZDA_FAMILY.includes(normalizeMaker(e.maker));
function isRotary(entry) {
  if (/ロータリー/.test(entry.spec?.result?.specs?.engine || '')) return true;
  return isMazda(entry) && /rx[2-8]|rx500|コスモ|サバンナ|ロータリー/.test(normalizeText(entry.name));
}
// 「1991〜2002」のような年代の欄の、はじめの年
function firstYear(entry) {
  const match = String(entry.years || '').normalize('NFKC').match(/(19|20)\d{2}/);
  return match ? Number(match[0]) : null;
}

function badgeStats(entries) {
  const perDay = new Map();
  const perModel = new Map();
  const pages = new Set();
  entries.forEach((entry) => {
    const day = new Date(entry.createdAt).toDateString();
    perDay.set(day, (perDay.get(day) || 0) + 1);
    const key = groupKey(entry);
    perModel.set(key, (perModel.get(key) || 0) + 1);
    if (entry.spec) pages.add(key);
  });
  const year = (entry) => firstYear(entry);
  const real = entries.filter((e) => e.kind !== 'replica');
  const concepts = real.filter(isConcept);
  const typeR = (re) => (e, t) => (isMaker(e, 'ホンダ') || brandOf(e) === 'acura') && /タイプr|typer/.test(t) && re.test(t);
  return {
    total: entries.length,
    bestDay: Math.max(0, ...perDay.values()),
    makers: new Set(entries.map((e) => normalizeMaker(e.maker))).size,
    rotary: entries.filter(isRotary).length,
    gtr: real.filter((e) => normalizeText(e.name).includes('gtr')).length,
    nineties: entries.filter((e) => year(e) >= 1990 && year(e) <= 1999).length,
    maxSame: Math.max(0, ...perModel.values()),
    replica: entries.filter((e) => e.kind === 'replica').length,
    night: entries.filter((e) => { const h = new Date(e.createdAt).getHours(); return h >= 22 || h < 4; }).length,
    pages: pages.size,
    published: entries.filter((e) => e.public).length,
    heiseiABC: collectKinds(entries, [
      ['A', (e, t) => t.includes('az1')],
      ['B', (e, t) => isMaker(e, 'ホンダ') && (t.includes('ビート') || t.includes('beat'))],
      ['C', (e, t) => t.includes('カプチーノ') || t.includes('cappuccino')],
    ]),
    gen2GTR: collectKinds(entries, [2, 3, 4].map((i) => [i, nissanGen(i)])),
    wrcRivals: collectKinds(entries, [
      ['evo', (e, t) => isMaker(e, '三菱') && (t.includes('エボ') || t.includes('evo'))],
      ['wrx', (e, t) => isMaker(e, 'スバル') && (t.includes('wrx') || (t.includes('インプレッサ') && t.includes('sti')))],
    ]),
    supraGens: collectKinds(entries, [
      ['a80', (e, t) => isMaker(e, 'トヨタ') && /スープラ|supra/.test(t) && /a80/.test(t)],
      ['a90', (e, t) => isMaker(e, 'トヨタ') && /スープラ|supra/.test(t) && /a90|db\d\d|grスープラ|grsupra/.test(t)],
    ]),
    era280: entries.filter((e) => year(e) >= 1989 && year(e) <= 2004).length,
    showa: entries.filter((e) => year(e) && year(e) <= 1988).length,
    oldtimer: entries.filter((e) => year(e) && year(e) <= 1979).length,
    reiwa: entries.filter((e) => year(e) >= 2019).length,
    rx7All: collectKinds(entries, [['sa', /sa22/], ['fc', /fc/], ['fd', /fd/]].map(([gen, re]) => [gen,
      (e, t) => isMazda(e) && t.includes('rx7') && re.test(t)])),
    rx8: real.filter((e) => isMazda(e) && carText(e).includes('rx8')).length,
    cosmo: real.filter((e) => isMazda(e) && /コスモスポーツ|l10[ab]/.test(carText(e))).length,
    hakoKen: collectKinds(entries, [0, 1].map((i) => [i, nissanGen(i)])),
    r35: collectKinds(entries, [[5, nissanGen(5)]]),
    gtrAll: collectKinds(entries, GTR_GENS.map((_, i) => [i, nissanGen(i)])),
    hachiroku: collectKinds(entries, [
      ['levin', (e, t) => isMaker(e, 'トヨタ') && t.includes('ae86') && /レビン|levin/.test(t)],
      ['trueno', (e, t) => isMaker(e, 'トヨタ') && t.includes('ae86') && /トレノ|trueno/.test(t)],
    ]),
    hachiroku2: collectKinds(entries, [
      ['old', (e, t) => isMaker(e, 'トヨタ') && t.includes('ae86')],
      ['new', (e, t) => isMaker(e, 'トヨタ') && !t.includes('ae86') && (/zn6|zn8|gr86/.test(t) || word(t, '86'))],
    ]),
    silvia: collectKinds(entries, ['s13', 's14', 's15'].map((gen) => [gen,
      (e, t) => isMaker(e, '日産') && /シルビア|silvia/.test(t) && t.includes(gen)])),
    roadster: collectKinds(entries, ['a', 'b', 'c', 'd'].map((gen) => [gen,
      (e, t) => isMazda(e) && /ロードスター|mx5|miata/.test(t) && roadsterGen(t) === gen])),
    nsx: collectKinds(entries, [
      ['first', (e, t) => isMaker(e, 'ホンダ') && t.includes('nsx') && /na[12]/.test(t)],
      ['second', (e, t) => isMaker(e, 'ホンダ') && t.includes('nsx') && /nc1/.test(t)],
    ]),
    typeR3: collectKinds(entries, [
      ['civic', typeR(/シビック|civic/)], ['integra', typeR(/インテグラ|integra/)], ['nsx', typeR(/nsx/)],
    ]),
    evoGens: countValues(entries, (e, t) => (isMaker(e, '三菱') ? evoGen(t) : null)),
    zGens: countValues(entries, (e, t) => (isMaker(e, '日産') ? zGen(t) : null)),
    mr2: collectKinds(entries, [
      ['aw11', (e, t) => isMaker(e, 'トヨタ') && t.includes('aw11')],
      ['sw20', (e, t) => isMaker(e, 'トヨタ') && t.includes('sw20')],
      ['zzw30', (e, t) => isMaker(e, 'トヨタ') && (t.includes('zzw30') || t.includes('mrs'))],
    ]),
    hondaS: collectKinds(entries, [
      ['old', (e, t) => isMaker(e, 'ホンダ') && /s(500|600|800)(?!\d)|エスロク|エスハチ/.test(t)],
      ['s2000', (e, t) => isMaker(e, 'ホンダ') && t.includes('s2000')],
      ['s660', (e, t) => isMaker(e, 'ホンダ') && t.includes('s660')],
    ]),
    grFamily: collectKinds(entries, [
      ['yaris', (e, t) => isMaker(e, 'トヨタ') && /grヤリス|gryaris/.test(t)],
      ['corolla', (e, t) => isMaker(e, 'トヨタ') && /grカローラ|grcorolla/.test(t)],
      ['86', (e, t) => isMaker(e, 'トヨタ') && t.includes('gr86')],
      ['supra', (e, t) => isMaker(e, 'トヨタ') && /grスープラ|grsupra/.test(t)],
    ]),
    hakoSavanna: collectKinds(entries, [
      ['hako', nissanGen(0)],
      ['savanna', (e, t) => isMazda(e) && /サバンナ|savanna/.test(t) && (/rx3|s124/.test(t) || !t.includes('rx7'))],
    ]),
    gtr911: collectKinds(entries, [
      ['gtr', nissanGen(5)],
      ['911', (e, t) => brandOf(e) === 'porsche' && t.includes('911')],
    ]),
    italy: collectKinds(entries, [['f', (e) => brandOf(e) === 'ferrari'], ['l', (e) => brandOf(e) === 'lamborghini']]),
    leMans: collectKinds(entries, [['ford', isFordGT], ['ferrari', (e) => brandOf(e) === 'ferrari']]),
    german3: collectKinds(entries, ['mercedes', 'bmw', 'audi'].map((b) => [b, (e) => brandOf(e) === b])),
    pony: collectKinds(entries, [
      ['mustang', (e, t) => brandOf(e) === 'ford' && /マスタング|mustang/.test(t)],
      ['camaro', (e, t) => brandOf(e) === 'chevrolet' && /カマロ|camaro/.test(t)],
    ]),
    superCars: real.filter(isSuper).length,
    superBrands: new Set(real.map(brandOf).filter((b) => SUPER_BRANDS.includes(b))).size,
    hyperCars: real.filter(isHyper).length,
    lfa: real.filter((e) => isMaker(e, 'レクサス') && carText(e).includes('lfa')).length,
    v12: real.filter((e) => /v12|v型12|12気筒/.test(normalizeText(e.spec?.result?.specs?.engine || ''))).length,
    concepts: concepts.length,
    conceptMakers: new Set(concepts.map((e) => normalizeMaker(e.maker))).size,
    rotaryDream: real.filter((e) => isMazda(e) && /rxvision|iconicsp|アイコニックsp/.test(carText(e))).length,
    big8: new Set(entries.map((e) => (isMaker(e, 'レクサス') ? normalizeMaker('トヨタ') : normalizeMaker(e.maker)))
      .filter((m) => BIG8.includes(m))).size,
    mitsuoka: entries.filter((e) => isMaker(e, '光岡')).length,
    likes: entries.reduce((sum, e) => sum + (e.public?.likes || 0), 0),
    prefectures: new Set(entries.map((e) => e.public?.prefecture).filter(Boolean)).size,
    early: entries.filter((e) => new Date(e.createdAt).getHours() === 5).length,
  };
}

// 図鑑が変わるたびに呼ぶ。新しく達成したものがあれば、短いお知らせを出す
let lastBadgeStats = null;
function checkBadges(entries) {
  const stats = badgeStats(entries);
  lastBadgeStats = stats;
  const stored = readStore(BADGE_KEY, null);
  const earned = stored || {};
  const fresh = [];
  BADGES.forEach((badge) => {
    if (!earned[badge.id] && badge.have(stats) >= badge.need) {
      // この版にして最初の1回は、前から達成していた分として時刻を残さない（お知らせを一度にたくさん出さない）
      earned[badge.id] = stored ? Date.now() : 1;
      fresh.push(badge);
    }
  });
  if (fresh.length > 0 || !stored) writeStore(BADGE_KEY, earned);
  renderBadges(stats, earned);
  if (stored && fresh.length > 0) {
    // 登録のお知らせのあとに出す
    setTimeout(() => {
      showToast(fresh.length === 1 ? `実績「${fresh[0].name}」を達成！` : `実績を${fresh.length}つ達成！`);
      updateNoticeDot();
    }, 0);
  }
}
const earnedBadges = () => readStore(BADGE_KEY, {});

// ----- 実績タブの表示 -----
// カテゴリごとに、開け閉めできる箱（details）にする。開いているかどうかは、この端末に覚えておく
const ACHV_OPEN_KEY = 'jdmzukan.achvOpen';

// 丸の中の印を作る
function badgeMark(badge, className = 'achv-mark') {
  const mark = makeElement('span', className);
  mark.setAttribute('aria-hidden', 'true');
  const text = badge.mark;
  if (text === 'svg:rotor') {
    mark.appendChild(rotorIcon());
  } else if (text.startsWith('tri:')) {
    // 「品」の形：上に1つ、下に2つ
    mark.classList.add('is-tri');
    const ch = text.slice(4);
    ['t', 'l', 'r'].forEach((pos) => mark.appendChild(makeElement('span', `tri-${pos}`, ch)));
  } else if (text.includes('\n')) {
    // 2行の組み文字（㍿のように）
    mark.classList.add('is-two');
    text.split('\n').forEach((line) => mark.appendChild(makeElement('span', '', line)));
  } else {
    mark.textContent = text;
    if ([...text].length >= 3) mark.classList.add('is-long'); // 「♥♥♥」「WRC」などは字を小さくして丸に収める
  }
  return mark;
}

// ロータリーエンジンの絵：まゆ形のハウジング（2つのふくらみのあるトロコイド曲線）と、おむすび形のローター
function rotorIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '-12.5 -12.5 25 25');
  svg.setAttribute('class', 'rotor-icon');
  // ハウジング：x = R·cosθ + e·cos3θ、y = R·sinθ + e·sin3θ（R=10、e=1.5）
  const points = [];
  for (let i = 0; i <= 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    points.push(`${(10 * Math.cos(a) + 1.5 * Math.cos(3 * a)).toFixed(2)} ${(10 * Math.sin(a) + 1.5 * Math.sin(3 * a)).toFixed(2)}`);
  }
  const housing = document.createElementNS(ns, 'path');
  housing.setAttribute('d', `M${points.join(' L')}Z`);
  // ローター：頂点が中心から 7.6 の正三角形の、各辺をふくらませた形（ルーローの三角形）
  const r = 7.6;
  const side = (r * Math.sqrt(3)).toFixed(2);
  const v = [-90, 30, 150].map((deg) => [r * Math.cos((deg * Math.PI) / 180), r * Math.sin((deg * Math.PI) / 180)].map((n) => n.toFixed(2)).join(' '));
  const rotor = document.createElementNS(ns, 'path');
  rotor.setAttribute('d', `M${v[0]} A${side} ${side} 0 0 1 ${v[1]} A${side} ${side} 0 0 1 ${v[2]} A${side} ${side} 0 0 1 ${v[0]}Z`);
  const shaft = document.createElementNS(ns, 'circle');
  shaft.setAttribute('r', '2');
  svg.append(housing, rotor, shaft);
  return svg;
}

// 進み具合の線（パラメーター）。数字も横に出す
function progressBar(have, need, className = 'achv-bar') {
  const bar = makeElement('span', className);
  const fill = makeElement('i', '');
  fill.style.width = `${Math.round((Math.min(have, need) / need) * 100)}%`;
  bar.appendChild(fill);
  return bar;
}

function renderBadges(stats, earned) {
  const list = document.getElementById('badge-list');
  if (!list) return;
  list.innerHTML = '';
  const openState = readStore(ACHV_OPEN_KEY, {});
  const doneOf = (badges) => badges.filter((badge) => earned[badge.id]).length;
  // 開け閉めできる箱（見出しに、名前・達成の数・進み具合の線）
  const makeBox = (key, title, badges, className) => {
    const box = makeElement('details', className);
    box.dataset.key = key;
    box.open = Boolean(openState[key]);
    const summary = makeElement('summary', 'achv-sum');
    summary.appendChild(makeElement('span', 'achv-cat-name', title));
    summary.appendChild(progressBar(doneOf(badges), badges.length, 'achv-sum-bar'));
    summary.appendChild(makeElement('span', 'achv-cat-count', `${doneOf(badges)}／${badges.length}`));
    box.appendChild(summary);
    box.addEventListener('toggle', () => {
      const state = readStore(ACHV_OPEN_KEY, {});
      state[key] = box.open;
      writeStore(ACHV_OPEN_KEY, state);
    });
    return box;
  };
  const groups = new Map();
  BADGE_CATEGORIES.forEach(([cat, title, group]) => {
    const badges = BADGES.filter((badge) => badge.cat === cat);
    const box = makeBox(cat, title, badges, group ? 'achv-box is-sub' : 'achv-box');
    const ul = makeElement('ul', 'achv-list');
    badges.forEach((badge) => ul.appendChild(makeBadge(badge, stats, Boolean(earned[badge.id]))));
    box.appendChild(ul);
    if (!group) { list.appendChild(box); return; }
    // 大きなまとまり（名車コレクション）は、まとまりの箱の中にカテゴリの箱を入れる
    if (!groups.has(group)) {
      const inGroup = BADGES.filter((badge) => BADGE_CATEGORIES.some(([c, , g]) => g === group && c === badge.cat));
      const groupBox = makeBox(`group:${group}`, group, inGroup, 'achv-box is-group');
      groupBox.appendChild(makeElement('div', 'achv-group-body'));
      groups.set(group, groupBox);
      list.appendChild(groupBox);
    }
    groups.get(group).querySelector('.achv-group-body').appendChild(box);
  });
  const done = doneOf(BADGES);
  document.getElementById('badge-count').textContent = `${done}／${BADGES.length}`;
  const total = document.getElementById('badge-total');
  if (total) { total.innerHTML = ''; total.appendChild(progressBar(done, BADGES.length, 'achv-total-bar')); }
}

function makeBadge(badge, stats, done) {
  const li = makeElement('li', `achv${done ? ' is-earned' : ''}`);
  li.appendChild(badgeMark(badge));
  const text = makeElement('div', 'achv-text');
  text.appendChild(makeElement('p', 'achv-name', badge.name));
  text.appendChild(makeElement('p', 'achv-desc', badge.desc));
  // 進み具合：線と「6／10」。達成したものは線をいっぱいにして「達成」
  const have = done ? badge.need : Math.min(badge.have(stats), badge.need);
  const prog = makeElement('div', 'achv-prog');
  prog.appendChild(progressBar(have, badge.need));
  prog.appendChild(makeElement('span', 'achv-num', done ? '達成' : `${have}／${badge.need}`));
  text.appendChild(prog);
  li.appendChild(text);
  return li;
}

// すべて開く・すべて閉じる
function setAllBadgeBoxes(open) {
  const state = {};
  document.querySelectorAll('#badge-list details').forEach((box) => { box.open = open; state[box.dataset.key] = open; });
  writeStore(ACHV_OPEN_KEY, state);
}
document.getElementById('achv-open-all').addEventListener('click', () => setAllBadgeBoxes(true));
document.getElementById('achv-close-all').addEventListener('click', () => setAllBadgeBoxes(false));


// ===== プロフィール（アイコン・ニックネーム・自己紹介・飾る実績）=====
// プロフィールは「みんな」に公開する人のためのもの。ログインしているときだけ作れる。
// 飾る実績は3つまで。飾っていないと、ほかの人には何も表示されない
const SHOWCASE_MAX = 3;
const BIO_MAX = 160;
const CAPTION_MAX = 40; // 公開するときの「ひとこと」の文字数（サーバーと同じ。v0.31〜）

// アイコン（画像がなければ、ニックネームの1文字目を丸に入れる）
function avatarUrl(publicId, avatarAt) {
  return new URL(`avatar/${encodeURIComponent(publicId)}?v=${avatarAt}`, WORKER_URL).toString();
}
function avatarNode(publicId, avatarAt, nickname, size = '') {
  const box = makeElement('span', `avatar${size ? ` is-${size}` : ''}`);
  box.setAttribute('aria-hidden', 'true');
  // 1文字目（かっこで始まる「（確認中のアカウント）」などは「？」にする）
  const first = /^[（(【\[]/.test(nickname || '') ? '？' : [...(nickname || '車')][0];
  const initial = () => { box.innerHTML = ''; box.appendChild(makeElement('span', 'avatar-initial', first)); };
  if (publicId && avatarAt > 0) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = avatarUrl(publicId, avatarAt);
    img.addEventListener('error', initial); // 読めなければ1文字にする
    box.appendChild(img);
  } else {
    initial();
  }
  return box;
}

// 飾った実績の並び（見る人用）。飾っていなければ null（何も出さない）
function showcaseRow(ids) {
  const badges = (ids || []).map(badgeById).filter(Boolean).slice(0, SHOWCASE_MAX);
  if (badges.length === 0) return null;
  const row = makeElement('ul', 'showcase-row');
  row.setAttribute('aria-label', '飾っている実績');
  badges.forEach((badge) => {
    const li = makeElement('li', 'showcase-item');
    li.appendChild(badgeMark(badge, 'achv-mark is-gold'));
    li.appendChild(makeElement('span', 'showcase-name', badge.name));
    row.appendChild(li);
  });
  return row;
}

// プロフィールのカード（自分のプロフィールタブと、ほかの人の公開図鑑の上に出す）
function profileCard({ publicId, nickname, bio, showcase, avatarAt, followers, following }, own) {
  const card = makeElement('div', 'profile-card');
  const head = makeElement('div', 'profile-head');
  head.appendChild(avatarNode(publicId, avatarAt, nickname, 'large'));
  const names = makeElement('div', 'profile-names');
  names.appendChild(makeElement('p', 'profile-name', nickname || '名無しの車好き'));
  // フォロワー・フォロー中（自分のカードは、あとで fillFollowCounts が入れる）
  names.appendChild(makeElement('p', 'follow-count', followers === undefined ? '' : `フォロワー ${followers}人・フォロー中 ${following || 0}人`));
  head.appendChild(names);
  card.appendChild(head);
  if (bio) card.appendChild(makeElement('p', 'profile-bio', bio));
  const row = showcaseRow(showcase);
  if (row) card.appendChild(row);
  if (own) {
    if (!bio && !row) card.appendChild(makeElement('p', 'hint small', 'アイコン・自己紹介・飾る実績は「プロフィールを編集」から決められます。'));
    const edit = makeElement('button', 'small-button', 'プロフィールを編集');
    edit.addEventListener('click', openProfileEdit);
    card.appendChild(edit);
  }
  return card;
}

// プロフィールタブのいちばん上
function renderProfileCard() {
  const box = document.getElementById('profile-card');
  box.innerHTML = '';
  const user = loggedInUser();
  const me = cloud.me;
  if (!user || !user.emailVerified || !me) {
    box.appendChild(makeElement('p', 'hint', 'ログインすると、アイコン・自己紹介・実績を飾れるプロフィールを作れます（ほかの人の画面にも出ます）。'));
    return;
  }
  box.appendChild(profileCard(me, true));
  fillFollowCounts(box, me.publicId);
  renderFollowingList();
}
// フォロワー・フォロー中の人数（公開図鑑の答えに入っている）
async function fillFollowCounts(box, publicId) {
  try {
    const response = await fetch(new URL(`u/${encodeURIComponent(publicId)}`, WORKER_URL));
    const data = await response.json();
    const line = box.querySelector('.follow-count');
    if (line && response.ok) line.textContent = `フォロワー ${data.followers || 0}人・フォロー中 ${data.following || 0}人`;
  } catch { /* 出せないときは空のまま */ }
}

// ----- プロフィールの編集画面 -----
let profileDraft = null; // { nickname, bio, showcase: [], avatar: undefined（変えない）| null（消す）| 'data:…'（新しい画像） }
let pickingSlot = -1;    // いま実績を選んでいる枠（-1 は選んでいない）

function openProfileEdit() {
  const me = cloud.me;
  if (!me) return;
  profileDraft = { nickname: me.nickname, bio: me.bio || '', showcase: [...(me.showcase || [])], avatar: undefined };
  pickingSlot = -1;
  const form = document.getElementById('profile-form');
  form.elements.namedItem('nickname').value = profileDraft.nickname;
  form.elements.namedItem('bio').value = profileDraft.bio;
  document.getElementById('profile-status').textContent = '';
  updateBioCount();
  renderAvatarPreview();
  renderShowcaseSlots();
  showScreen('screen-profile-edit');
  window.scrollTo(0, 0);
}

function renderAvatarPreview() {
  const me = cloud.me;
  const box = document.getElementById('profile-avatar');
  box.innerHTML = '';
  const nickname = document.getElementById('profile-form').elements.namedItem('nickname').value || me.nickname;
  if (typeof profileDraft.avatar === 'string') {
    const span = makeElement('span', 'avatar is-large');
    const img = document.createElement('img');
    img.alt = '新しいアイコン';
    img.src = profileDraft.avatar;
    span.appendChild(img);
    box.appendChild(span);
  } else {
    box.appendChild(avatarNode(me.publicId, profileDraft.avatar === null ? 0 : me.avatarAt, nickname, 'large'));
  }
  const hasAvatar = typeof profileDraft.avatar === 'string' || (profileDraft.avatar === undefined && me.avatarAt > 0);
  document.getElementById('profile-avatar-remove').hidden = !hasAvatar;
}

function updateBioCount() {
  const value = document.getElementById('profile-form').elements.namedItem('bio').value;
  document.getElementById('profile-bio-count').textContent = `${[...value].length}／${BIO_MAX}`;
}

// 飾る実績の3つの枠。空の枠は、うっすら星の丸が見えるくぼみにする
function renderShowcaseSlots() {
  const list = document.getElementById('showcase-slots');
  list.innerHTML = '';
  for (let i = 0; i < SHOWCASE_MAX; i++) {
    const badge = badgeById(profileDraft.showcase[i]);
    const slot = makeElement('button', `showcase-slot${badge ? ' is-filled' : ''}${pickingSlot === i ? ' is-picking' : ''}`);
    slot.type = 'button';
    if (badge) {
      slot.appendChild(badgeMark(badge, 'achv-mark is-gold'));
      slot.appendChild(makeElement('span', 'showcase-name', badge.name));
      slot.setAttribute('aria-label', `${i + 1}つ目の枠：${badge.name}（押すと変えられます）`);
    } else {
      const empty = makeElement('span', 'showcase-empty');
      empty.appendChild(starIcon());
      slot.appendChild(empty);
      slot.appendChild(makeElement('span', 'showcase-name is-empty', '空き'));
      slot.setAttribute('aria-label', `${i + 1}つ目の枠：空き（押すと実績を選べます）`);
    }
    slot.addEventListener('click', () => { pickingSlot = pickingSlot === i ? -1 : i; renderShowcaseSlots(); });
    list.appendChild(slot);
  }
  renderShowcasePicker();
}

// 枠を押したときに出す、達成した実績の一覧
function renderShowcasePicker() {
  const picker = document.getElementById('showcase-picker');
  picker.innerHTML = '';
  picker.hidden = pickingSlot < 0;
  if (pickingSlot < 0) return;
  picker.appendChild(makeElement('p', 'hint small', `${pickingSlot + 1}つ目の枠に飾る実績を選んでください。`));
  const earned = earnedBadges();
  const current = profileDraft.showcase[pickingSlot];
  const choices = BADGES.filter((badge) => earned[badge.id] && (badge.id === current || !profileDraft.showcase.includes(badge.id)));
  if (choices.length === 0) {
    picker.appendChild(makeElement('p', 'hint', 'まだ達成した実績がありません。実績タブで、達成できそうなものを探してみましょう。'));
  }
  const ul = makeElement('ul', 'showcase-choices');
  choices.forEach((badge) => {
    const li = makeElement('li', '');
    const button = makeElement('button', `showcase-choice${badge.id === current ? ' is-current' : ''}`);
    button.type = 'button';
    button.appendChild(badgeMark(badge, 'achv-mark is-gold'));
    button.appendChild(makeElement('span', '', badge.name));
    button.addEventListener('click', () => {
      profileDraft.showcase[pickingSlot] = badge.id;
      profileDraft.showcase = compactShowcase(profileDraft.showcase);
      pickingSlot = -1;
      renderShowcaseSlots();
    });
    li.appendChild(button);
    ul.appendChild(li);
  });
  picker.appendChild(ul);
  const row = makeElement('div', 'button-row');
  if (current) {
    const clear = makeElement('button', 'small-button', 'この枠を空ける');
    clear.type = 'button';
    clear.addEventListener('click', () => {
      profileDraft.showcase.splice(pickingSlot, 1);
      pickingSlot = -1;
      renderShowcaseSlots();
    });
    row.appendChild(clear);
  }
  const close = makeElement('button', 'small-button', '閉じる');
  close.type = 'button';
  close.addEventListener('click', () => { pickingSlot = -1; renderShowcaseSlots(); });
  row.appendChild(close);
  picker.appendChild(row);
}
// 空きをつめて、重なりをなくす（3つまで）
const compactShowcase = (list) => [...new Set(list.filter(Boolean))].slice(0, SHOWCASE_MAX);

// 星の丸（空いている枠の、うっすらした印）
function starIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '12'); circle.setAttribute('cy', '12'); circle.setAttribute('r', '10');
  const star = document.createElementNS(ns, 'path');
  star.setAttribute('d', 'M12 6.2l1.75 3.6 3.95.55-2.86 2.78.68 3.94L12 15.2l-3.52 1.87.68-3.94L6.3 10.35l3.95-.55z');
  svg.append(circle, star);
  return svg;
}

// 写真を、まん中の正方形で切り抜いて 192×192 の JPEG にする（20KB前後）
async function makeAvatarImage(file) {
  let source;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('画像が読めませんでした'));
      img.src = URL.createObjectURL(file);
    });
  }
  const w = source.width;
  const h = source.height;
  const side = Math.min(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 192;
  canvas.getContext('2d').drawImage(source, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 192, 192);
  let url = canvas.toDataURL('image/jpeg', 0.85);
  if (url.length > 70000) url = canvas.toDataURL('image/jpeg', 0.7); // サーバーの上限（60KB）に収める
  return url;
}

document.getElementById('profile-avatar-input').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const status = document.getElementById('profile-status');
  try {
    profileDraft.avatar = await makeAvatarImage(file);
    status.textContent = '';
    renderAvatarPreview();
  } catch (error) {
    status.textContent = `アイコンにできませんでした：${error.message}`;
  }
});
document.getElementById('profile-avatar-remove').addEventListener('click', () => {
  profileDraft.avatar = null;
  renderAvatarPreview();
});
document.getElementById('profile-form').elements.namedItem('bio').addEventListener('input', updateBioCount);
document.getElementById('profile-form').elements.namedItem('nickname').addEventListener('input', () => {
  if (profileDraft && typeof profileDraft.avatar !== 'string') renderAvatarPreview(); // 1文字のアイコンを、入力に合わせて変える
});
document.getElementById('profile-back').addEventListener('click', () => showScreen('screen-account'));
document.getElementById('profile-cancel').addEventListener('click', () => showScreen('screen-account'));

document.getElementById('profile-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const status = document.getElementById('profile-status');
  const nickname = form.elements.namedItem('nickname').value.trim();
  const bio = form.elements.namedItem('bio').value.trim();
  const problem = nicknameProblem(nickname) || bioProblem(bio);
  if (problem) { status.textContent = `${problem}。`; return; }
  const save = form.querySelector('button[type=submit]');
  save.disabled = true;
  status.textContent = '保存中…';
  try {
    const body = { nickname, bio, showcase: compactShowcase(profileDraft.showcase) };
    if (profileDraft.avatar !== undefined) body.avatar = profileDraft.avatar;
    const data = await callMy('my/profile', body);
    Object.assign(cloud.me, { nickname: data.nickname, bio: data.bio, showcase: data.showcase, avatarAt: data.avatarAt });
    updateHeaderButton();
    updateShareBox();
    renderAccount();
    showScreen('screen-account');
    showToast('プロフィールを保存しました');
  } catch (error) {
    status.textContent = error.message;
  } finally {
    save.disabled = false;
  }
});

// 自己紹介・ひとことに書けるか（サーバーの worker.js の textProblem と同じ確認。最後はサーバーが決める）
function textProblem(text, label) {
  const lower = String(text || '').normalize('NFKC').toLowerCase();
  const flat = lower.replace(/[\s・._\-()（）]/g, '');
  if (!flat) return null;
  if (/[0-9]{10,}/.test(flat)) return `${label}に電話番号のような長い数字は書けません`;
  if (/@|https?:|www\.|\.(com|jp|net|org|io)\b/.test(lower)) return `${label}にメールアドレスやURLは書けません`;
  if ([...BIO_NG_WORDS].some((w) => flat.includes(w))) return `${label}に使えない言葉が入っています`;
  return null;
}
const bioProblem = (text) => textProblem(text, '自己紹介');
const BIO_NG_WORDS = ['死ね', '殺す', 'ころす', 'fuck', 'shit', 'セックス', 'ちんこ', 'まんこ'];


// ===== 使い方（チュートリアル）=====
// 初めて開いたときに1回だけ出す。メニューの「使い方を見る」からいつでも開ける
const TUTORIAL_KEY = 'jdmzukan.tutorialDone';
const TUTORIAL = [
  { art: 'camera', title: '車図鑑へようこそ',
    text: '街で見つけた車を撮って、自分だけの図鑑を作るアプリです。同じ車種は1つにまとまり、メーカーごとに並びます。' },
  { art: 'steps', title: '撮る → ぼかす → 登録',
    text: '下の真ん中の赤いボタンから撮影します。ナンバーは、指でなぞって四角く囲むとモザイクがかかります。' },
  { art: 'book', title: '車種はAIか自分で',
    text: 'わからない車は「AIで判定」。図鑑ページ（性能や特徴）もAIが作り、間違いは自分で直せます。レプリカ・○○仕様の車は、登録のときに選べます。' },
  { art: 'people', title: 'みんなと楽しむ',
    text: 'ログインすると、選んだ時間のあとに「みんな」へ公開できます。ほかの人の図鑑を探したり、レア度や実績を集めたりできます。' },
];
const tutorial = document.getElementById('tutorial');
let tutorialPage = 0;
let tutorialReturnFocus = null;

function tutorialArt(kind) {
  const box = document.getElementById('tutorial-art');
  box.innerHTML = '';
  if (kind === 'steps') {
    const steps = makeElement('ol', 'stepper is-mini');
    ['撮る', 'ぼかす', '登録'].forEach((label, i) => {
      const li = makeElement('li', i === 1 ? 'is-current' : (i === 0 ? 'is-done' : ''));
      li.appendChild(makeElement('span', 'step-num', String(i + 1)));
      li.appendChild(document.createTextNode(label));
      steps.appendChild(li);
    });
    box.appendChild(steps);
    return;
  }
  // 下のタブの絵を借りてくる
  const source = { camera: '.tab-camera svg', book: '.tab[data-screen="screen-zukan"] svg', people: '.tab[data-screen="screen-feed"] svg' }[kind];
  const svg = document.querySelector(source)?.cloneNode(true);
  if (!svg) return;
  const circle = makeElement('span', kind === 'camera' ? 'tutorial-icon is-red' : 'tutorial-icon');
  circle.appendChild(svg);
  box.appendChild(circle);
}

function showTutorialPage(page) {
  tutorialPage = Math.max(0, Math.min(TUTORIAL.length - 1, page));
  const item = TUTORIAL[tutorialPage];
  const last = tutorialPage === TUTORIAL.length - 1;
  tutorialArt(item.art);
  document.getElementById('tutorial-step').textContent = `${tutorialPage + 1} / ${TUTORIAL.length}`;
  document.getElementById('tutorial-title').textContent = item.title;
  document.getElementById('tutorial-text').textContent = item.text;
  document.getElementById('tutorial-prev').hidden = tutorialPage === 0;
  document.getElementById('tutorial-skip').hidden = last;
  document.getElementById('tutorial-next').textContent = last ? 'はじめる' : '次へ';
  const dots = document.getElementById('tutorial-dots');
  dots.innerHTML = '';
  TUTORIAL.forEach((_, i) => dots.appendChild(makeElement('span', i === tutorialPage ? 'is-current' : '')));
  document.getElementById('tutorial-title').focus(); // 読み上げで、ページが変わったことが分かるように
}

function openTutorial() {
  tutorialReturnFocus = document.activeElement;
  tutorial.hidden = false;
  document.body.classList.add('menu-open'); // 後ろの画面をスクロールさせない
  showTutorialPage(0);
}
function closeTutorial() {
  tutorial.hidden = true;
  document.body.classList.remove('menu-open');
  writeStore(TUTORIAL_KEY, true);
  if (tutorialReturnFocus && tutorialReturnFocus.focus) tutorialReturnFocus.focus();
}
document.getElementById('tutorial-next').addEventListener('click', () => {
  if (tutorialPage === TUTORIAL.length - 1) closeTutorial();
  else showTutorialPage(tutorialPage + 1);
});
document.getElementById('tutorial-prev').addEventListener('click', () => showTutorialPage(tutorialPage - 1));
document.getElementById('tutorial-skip').addEventListener('click', closeTutorial);
tutorial.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { closeTutorial(); return; }
  if (event.key !== 'Tab') return;
  // Tab キーで、説明の外に移らないようにする
  const buttons = [...tutorial.querySelectorAll('button')].filter((b) => !b.hidden);
  const first = buttons[0];
  const lastButton = buttons[buttons.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement.id === 'tutorial-title')) {
    event.preventDefault(); lastButton.focus();
  } else if (!event.shiftKey && document.activeElement === lastButton) {
    event.preventDefault(); first.focus();
  }
});
// 指で左右にはらってもページを移れる
let tutorialTouchX = null;
tutorial.addEventListener('touchstart', (event) => { tutorialTouchX = event.touches[0].clientX; }, { passive: true });
tutorial.addEventListener('touchend', (event) => {
  if (tutorialTouchX === null) return;
  const dx = event.changedTouches[0].clientX - tutorialTouchX;
  tutorialTouchX = null;
  if (dx < -50 && tutorialPage < TUTORIAL.length - 1) showTutorialPage(tutorialPage + 1);
  if (dx > 50) showTutorialPage(tutorialPage - 1);
});
document.getElementById('menu-tutorial').addEventListener('click', () => {
  setMenu(false);
  openTutorial();
});
// ===== 意見・不具合を送る =====
const feedback = document.getElementById('feedback');
const feedbackForm = document.getElementById('feedback-form');
let feedbackReturnFocus = null;
let feedbackFromScreen = '';
function openFeedback() {
  feedbackReturnFocus = document.activeElement;
  feedbackFromScreen = activeScreen(); // 開く前の画面（不具合が起きた画面）を覚えておく
  document.getElementById('feedback-status').textContent = '';
  feedback.hidden = false;
  document.body.classList.add('menu-open');
  document.getElementById('feedback-title').focus();
}
function closeFeedback() {
  feedback.hidden = true;
  document.body.classList.remove('menu-open');
  if (feedbackReturnFocus && feedbackReturnFocus.focus) feedbackReturnFocus.focus();
}
document.getElementById('beta-button').addEventListener('click', openFeedback);
document.getElementById('profile-feedback').addEventListener('click', openFeedback);
document.getElementById('menu-feedback').addEventListener('click', () => { setMenu(false); openFeedback(); });
document.getElementById('feedback-cancel').addEventListener('click', closeFeedback);
feedback.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeFeedback(); });
feedback.addEventListener('click', (event) => { if (event.target === feedback) closeFeedback(); }); // 外側を押したら閉じる
feedbackForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = document.getElementById('feedback-status');
  const submit = feedbackForm.querySelector('button[type=submit]');
  const value = (name) => feedbackForm.elements.namedItem(name).value.trim();
  submit.disabled = true;
  status.textContent = '送っています…';
  try {
    await postJson('contact', {
      kind: feedbackForm.querySelector('input[name=kind]:checked').value,
      message: value('message'),
      email: value('email'),
      meta: feedbackForm.elements.namedItem('withMeta').checked
        ? { version: appVersion(), screen: feedbackFromScreen, device: navigator.userAgent }
        : null,
    });
    feedbackForm.reset();
    closeFeedback();
    showToast('送りました。ありがとうございます！');
  } catch (error) {
    status.textContent = `送れませんでした：${error.message}`;
  } finally {
    submit.disabled = false;
  }
});

// 初めて開いたとき（他の人の図鑑のリンクから来たときは、まずその図鑑を見せる）
if (!readStore(TUTORIAL_KEY, false) && !viewUserId && !viewPostId) openTutorial();

// 最初の表示
updateHeaderButton();
renderAccount();
setSyncStatus('ログインしていないので、図鑑はこのスマホの中だけにあります');
