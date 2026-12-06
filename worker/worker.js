// ===== JDM図鑑 中継サーバー（Cloudflare Workers 用）=====
// AIの機能（Claude API を呼ぶ。1日あたりの回数制限あり。KV の LIMITS を使う）：
//   ・POST /           … 写真（ぼかし済みのJPEG）から車種の候補を出す
//   ・POST /spec       … 車名から、図鑑ページ用の表（性能・特徴など）を作る
// 図鑑の公開の機能（KV の PUBLIC に保存する）：
//   ・POST /publish    … 1台を公開する（初めての人には「公開ID」と「鍵」を作って渡す）
//   ・POST /unpublish  … 公開をやめる（鍵が必要）
//   ・POST /mine       … 自分の公開中の一覧（公開待ちも含む。鍵が必要）
//   ・GET  /u/公開ID    … その人の公開図鑑（誰でも見られる。公開待ちは出ない）
//   ・GET  /photo/公開ID/記録ID … 公開された写真（誰でも見られる）
//   ・GET  /feed       … みんなの投稿（新しい順。誰でも見られる）
//   ・GET  /e/公開ID/記録ID … 1台分の記録（誰でも見られる）
//   ・POST /report     … 投稿を通報する
//   ・POST /contact    … 運営者へのお問い合わせ
// 管理者だけの機能（ADMIN_TOKEN という秘密の合言葉が必要）：
//   ・POST /admin/list   … 通報とお問い合わせの一覧
//   ・POST /admin/photo  … 非表示になった写真も含めて見る
//   ・POST /admin/action … 表示に戻す／削除／利用停止／お問い合わせを片付ける
//
// 大事：APIキーはこのファイルに絶対に書かない。
//       Cloudflare の管理画面で「シークレット」として ANTHROPIC_API_KEY という名前で登録する。
//       このファイルは公開リポジトリに入るので、誰でも読めるため。

// このサーバーを使ってよいページ（ここにないページからのアクセスは断る）
const ALLOWED_ORIGINS = [
  'https://rarurcar.github.io', // GitHub Pages の公開ページ
  'http://127.0.0.1:5500',      // PCの Live Server
  'http://localhost:5500',
];

// 使う Claude のモデル。Cloudflare の変数 MODEL を設定すれば、コードを変えずに差し替えられる
//   claude-sonnet-5-5：速さと賢さのバランス型（最初はこれで試す）
//   claude-haiku-5-5 ：いちばん安くて速い（精度が足りるならこちらで料金を下げられる）
//   claude-opus-5-5  ：より賢いが料金は約2倍
const DEFAULT_MODEL = 'claude-sonnet-5-5';

// 受け付ける画像の上限（2MB）。アプリ側で1024pxに縮めているので、通常は200KB前後
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

// ===== 使いすぎ防止の回数制限 =====
// AIを呼ぶ回数を「1人（1つのネット回線）につき1日○回」「全員の合計で1日○回」までにする。
// 回数は Cloudflare KV（LIMITS という名前でつなぐ保存場所）に記録する。
// Cloudflare の変数 PER_USER_DAILY / TOTAL_DAILY を設定すれば、コードを変えずに回数を変えられる。
const DEFAULT_PER_USER_DAILY = 30; // 1人あたり1日30回まで
const DEFAULT_TOTAL_DAILY = 100;   // 全員の合計で1日100回まで（最大でも1日150円ほどに収まる見込み）


// ===== 機能1：写真から車種を当てる =====

const IDENTIFY_PROMPT = `あなたは日本車、特にJDMに詳しい自動車の専門家です。写真に写っている車を特定してください。
ルール：
- 候補を、確信度の高い順に最大3つ挙げる。
- maker はメーカー名、name は日本国内での車名（例：スカイラインGT-R）。name にはメーカー名を入れない（×「日産 スカイラインGT-R」）。model_code は型式（例：BNR32。わからなければ「不明」）。
- period は「前期」「中期」「後期」「不明」のいずれか。years は販売年の範囲（例：1989〜1994）。
- confidence は0〜100の整数。見た目だけで決められないこと（グレード、限定車、前期後期など）は断定せず「不明」とし、confidence を下げる。自信がないのに高い数値を付けるより、低く付けるほうがよい。
- reasons には、判断の根拠にした見た目の特徴（ヘッドライト、バンパー、テールランプの形など）を日本語で短く書く。
- エンブレムや車名の文字を読んで判断した場合は used_text を true にする。
- 背景の看板や説明パネルの文字は、車の年式などの根拠に使わない。
- 社外エアロ、ホイール交換などの改造が見える場合は note に書く。
- 車が写っていない、または判別できない場合は is_car を false にし、candidates は空にする。`;

const IDENTIFY_SCHEMA = {
  type: 'object',
  properties: {
    is_car: { type: 'boolean' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          maker: { type: 'string' },
          name: { type: 'string' },
          model_code: { type: 'string' },
          period: { type: 'string', enum: ['前期', '中期', '後期', '不明'] },
          years: { type: 'string' },
          confidence: { type: 'integer' },
          reasons: { type: 'string' },
          used_text: { type: 'boolean' },
        },
        required: ['maker', 'name', 'model_code', 'period', 'years', 'confidence', 'reasons', 'used_text'],
        additionalProperties: false,
      },
    },
    note: { type: 'string' },
  },
  required: ['is_car', 'candidates', 'note'],
  additionalProperties: false,
};

async function handleIdentify(request, env, cors) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.startsWith('image/jpeg')) {
    return json({ error: 'JPEG画像を送ってください' }, 415, cors);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
    return json({ error: '画像が空か、大きすぎます' }, 413, cors);
  }
  const content = [
    // 画像を先、指示文を後に置く（公式ドキュメントの推奨）
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: toBase64(bytes) } },
    { type: 'text', text: IDENTIFY_PROMPT },
  ];
  return callClaude(env, cors, content, IDENTIFY_SCHEMA, 1500);
}


// ===== 機能2：車名から図鑑ページの表を作る =====

const SPEC_PROMPT = `あなたは日本車、特にJDMに詳しい自動車ライターです。
次の車について、車にくわしくない一般の人にもわかる図鑑ページのデータを作ってください。

車：{CAR}

ルール：
- 日本国内で販売された仕様（国内仕様）の数値を書く。グレードで違う場合は、代表的な上位グレードの値を書き、どのグレードかを grade に書く。
- 数値は単位つきの文字列で書く（例：「280馬力」「36.0kgf·m」「1,260kg」「399万円」）。
- 燃費は、測り方の名前を必ず付ける（例：「10・15モード 9.0km/L」）。測り方が違うと比べられないため。
- 確かでないことは推測で埋めずに「不明」と書く。とくに生産台数・0-100km/h加速・最高速度は、確かな記録を知らなければ「不明」にする。
- 日本仕様で180km/hの速度リミッターが付く車は、最高速度にその旨を書く（例：「180km/h（リミッター）」）。
- summary は、その車がどんな車かを一般の人向けに1〜2文で書く。専門用語はなるべく使わない。
- highlights は、その車の特徴やおもしろいポイントを3つ。1つ40文字以内。
- ratings は0〜100の整数。時代や車の種類に関係なく、すべての車を同じものさしで採点する（例：市販のスポーツカーとレーシングカーが同じ点にならないようにする）。次の目安に当てはめて、間の点も使ってよい。
  speed（速さ。パワーウェイトレシオ＝車両重量÷馬力 を主な手がかりにする）：
    100＝ル・マン級のレーシングカーや最新のハイパーカー（約2kg/馬力未満）／80＝スーパーカー（約2〜3kg/馬力）／60＝高性能スポーツカー（約3.5〜5kg/馬力）／40＝スポーティな普通車（約7〜9kg/馬力）／20＝一般的な乗用車（約10〜14kg/馬力）／5＝軽トラックや商用車（約15kg/馬力以上）
  economy（燃費の良さ）：100＝最新のハイブリッド車の中でもとくに良い／50＝平均的な乗用車／10＝大排気量のスポーツカーやレーシングカー
  ease（運転のしやすさ。大きさ、視界、操作の重さ）：100＝小さくて見晴らしの良いAT車／50＝普通の乗用車／10＝運転に高い技術がいる（レーシングカーなど）
  practicality（実用性。乗れる人数と荷物）：100＝ミニバン級／60＝4ドアセダン／30＝後ろの席が狭いクーペ／10＝2人乗り／0＝公道を走れない競技車
  rarity（今見かけるめずらしさ）：100＝世界に数台以下／80＝数百台／60＝数千台／40＝数万台作られたが今は少ない／20＝今もよく見かける
- uncertain には、自信がない項目や、資料によって数値が違う項目を書く。なければ空文字。`;

const SPEC_FIELDS = [
  'grade', 'sales_period', 'engine', 'displacement', 'power', 'torque', 'drive',
  'transmission', 'weight', 'size', 'seats', 'price_new', 'production',
  'top_speed', 'zero_to_100', 'fuel_economy',
];

const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    highlights: { type: 'array', items: { type: 'string' } },
    specs: {
      type: 'object',
      properties: Object.fromEntries(SPEC_FIELDS.map((key) => [key, { type: 'string' }])),
      required: SPEC_FIELDS,
      additionalProperties: false,
    },
    ratings: {
      type: 'object',
      properties: {
        speed: { type: 'integer' },
        economy: { type: 'integer' },
        ease: { type: 'integer' },
        practicality: { type: 'integer' },
        rarity: { type: 'integer' },
      },
      required: ['speed', 'economy', 'ease', 'practicality', 'rarity'],
      additionalProperties: false,
    },
    uncertain: { type: 'string' },
  },
  required: ['summary', 'highlights', 'specs', 'ratings', 'uncertain'],
  additionalProperties: false,
};

async function handleSpec(request, env, cors) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.startsWith('application/json')) {
    return json({ error: 'JSONで送ってください' }, 415, cors);
  }
  const input = await request.json().catch(() => null);
  if (!input || typeof input.maker !== 'string' || typeof input.name !== 'string') {
    return json({ error: 'メーカーと車名が必要です' }, 400, cors);
  }
  // 送られてきた文字は短く切ってから使う（長すぎる文字列で料金が増えるのを防ぐ）
  const clip = (value) => String(value || '').slice(0, 60);
  const car = [
    `メーカー：${clip(input.maker)}`,
    `車名：${clip(input.name)}`,
    `型式：${clip(input.model_code) || '不明'}`,
    `前期・中期・後期：${clip(input.period) || '不明'}`,
    `年代：${clip(input.years) || '不明'}`,
  ].join('／');
  const content = [{ type: 'text', text: SPEC_PROMPT.replace('{CAR}', car) }];
  // ratingScale：採点が100点満点であることをアプリに伝える（以前の版は5段階だったため）
  return callClaude(env, cors, content, SPEC_SCHEMA, 2000, { ratingScale: 100 });
}


// ===== 入口：どの機能を使うかを振り分ける =====

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    const url = new URL(request.url);

    // 公開された図鑑と写真は、誰でも見られる（どのページからでも読める）
    if (request.method === 'GET') {
      if (url.pathname.startsWith('/u/')) return handlePublicList(url, env);
      if (url.pathname.startsWith('/photo/')) return handlePublicPhoto(url, env);
      if (url.pathname === '/feed') return handleFeed(url, env);
      if (url.pathname.startsWith('/e/')) return handlePublicEntry(url, env);
    }

    // ブラウザが本番の送信の前に「送ってもいい？」と確認してくる（プリフライト）ので、許可を返す
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: '許可されていないページからのアクセスです' }, 403, cors);
    }
    if (request.method !== 'POST') {
      return json({ error: 'POSTで送ってください' }, 405, cors);
    }
    const path = url.pathname;

    // 図鑑の公開の機能（AIは使わない）
    if (path === '/publish') return handlePublish(request, env, cors);
    if (path === '/unpublish') return handleUnpublish(request, env, cors);
    if (path === '/mine') return handleMine(request, env, cors);
    if (path === '/report') return handleReport(request, env, cors);
    if (path === '/contact') return handleContact(request, env, cors);
    if (path === '/admin/list') return handleAdminList(request, env, cors);
    if (path === '/admin/photo') return handleAdminPhoto(request, env, cors);
    if (path === '/admin/action') return handleAdminAction(request, env, cors);

    if (path !== '/spec' && path !== '/' && path !== '/identify') {
      return json({ error: 'その機能はありません' }, 404, cors);
    }
    if (!env.ANTHROPIC_API_KEY) {
      return json({ error: 'サーバーに ANTHROPIC_API_KEY が設定されていません' }, 500, cors);
    }

    // AIを呼ぶ前に、回数制限を確認する（上限を超えていたら、ここで断る）
    const limit = await checkLimit(request, env);
    if (!limit.ok) {
      return json({ error: limit.message }, limit.status, cors);
    }
    const remainingCors = { ...cors, 'X-Remaining-Today': String(limit.remaining) };

    if (path === '/spec') return handleSpec(request, env, remainingCors);
    return handleIdentify(request, env, remainingCors);
  },
};


// ===== 回数制限のしくみ =====
// ・日付は日本時間で数える（夜0時に回数がリセットされる）
// ・回線の住所（IPアドレス）はそのまま保存せず、元に戻せない形（ハッシュ）に変えてから使う
// ・KV は「だいたい正確」な仕組みなので、同時にたくさん来ると上限を少し超えることがある。
//   それでも、使われすぎを大きく防ぐ安全装置としては十分に働く
async function checkLimit(request, env) {
  if (!env.LIMITS) {
    // 設定がないまま動かすと、回数制限なしでAIを呼べてしまうので、止めておく（安全側に倒す）
    return { ok: false, status: 500, message: 'サーバーに回数制限の設定（LIMITS）がありません' };
  }
  const perUser = Number(env.PER_USER_DAILY) || DEFAULT_PER_USER_DAILY;
  const total = Number(env.TOTAL_DAILY) || DEFAULT_TOTAL_DAILY;

  // 日本時間の日付（例：2026-12-06）。UTC に9時間足してから日付を取り出す
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const userKey = `user:${today}:${await hashText(ip + today)}`;
  const totalKey = `total:${today}`;

  // 今日これまでの回数を読む
  const [userCount, totalCount] = await Promise.all([
    env.LIMITS.get(userKey).then((v) => Number(v) || 0),
    env.LIMITS.get(totalKey).then((v) => Number(v) || 0),
  ]);

  if (totalCount >= total) {
    return { ok: false, status: 429, message: `今日のアプリ全体の利用回数の上限（${total}回）に達しました。明日またお試しください。` };
  }
  if (userCount >= perUser) {
    return { ok: false, status: 429, message: `今日の利用回数の上限（${perUser}回）に達しました。明日またお試しください。` };
  }

  // 回数を1増やして記録する（2日たったら自動で消える）
  // AIの呼び出しが失敗しても1回と数える（失敗をくり返して料金を使わせる攻撃も防ぐため）
  const keep = { expirationTtl: 2 * 24 * 60 * 60 };
  await Promise.all([
    env.LIMITS.put(userKey, String(userCount + 1), keep),
    env.LIMITS.put(totalKey, String(totalCount + 1), keep),
  ]).catch(() => {
    // 記録に失敗しても（同じ記録への書き込みが1秒に1回を超えたときなど）、判定自体は続ける
  });

  return { ok: true, remaining: perUser - userCount - 1 };
}

// 文字列を、元に戻せない記号の列（SHA-256 ハッシュ）に変える関数。length 文字だけ使う
async function hashText(text, length = 16) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, length);
}


// ===== 共通の部品 =====

// Claude API を呼んで、決まった形のJSONの答えを返す関数
async function callClaude(env, cors, content, schema, maxTokens, extra = {}) {
  const model = env.MODEL || DEFAULT_MODEL;
  const aiResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY, // キーはここでだけ使い、スマホ側には一切渡さない
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content }],
      // 答えを決まった形のJSONで返させる設定
      output_config: { format: { type: 'json_schema', schema } },
    }),
  });
  const aiData = await aiResponse.json().catch(() => null);

  if (!aiResponse.ok) {
    const message = aiData?.error?.message || `HTTP ${aiResponse.status}`;
    return json({ error: `AIの呼び出しに失敗しました：${message}` }, 502, cors);
  }
  if (aiData?.stop_reason === 'refusal' || aiData?.stop_reason === 'max_tokens') {
    return json({ error: `AIが答えを最後まで出せませんでした（${aiData.stop_reason}）` }, 502, cors);
  }

  // AIの答え（JSONの文字列）を取り出して、読める形に変換する
  const text = (aiData?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return json({ error: 'AIの答えを読み取れませんでした', raw: text.slice(0, 500) }, 502, cors);
  }
  // 使ったトークン数も返す（料金の確認用）
  return json({ model, usage: aiData.usage, result, ...extra }, 200, cors);
}

// 許可したページにだけ、ブラウザからの受け取りを認めるための設定
function corsHeaders(origin) {
  const headers = { Vary: 'Origin' };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Expose-Headers'] = 'X-Remaining-Today'; // アプリが残り回数を読めるようにする
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

// JSONの答えを作る関数
function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// 画像のバイト列を、AIに送れる文字列（Base64）に変換する関数
// 一度に変換すると大きな画像で失敗することがあるので、少しずつ変換する
function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}


// ===== 機能3：図鑑の公開 =====
// ・ログインの代わりに、初めて公開した人に「公開ID」（見せる用）と「鍵」（自分だけが持つ）を渡す。
//   サーバーには鍵そのものは保存せず、元に戻せない形（ハッシュ）だけを保存する。
// ・公開した記録は、24時間たってから見えるようになる（今その車がどこにいるかを追えないようにするため）。
// ・場所は都道府県までしか受け付けない。細かい住所は保存しない。
// ・「みんな」の一覧（feed）には、新しい順に最大 FEED_MAX 台を並べる。
// ・通報された投稿は非表示にして、管理者が確認する（表示に戻す／削除／利用停止）。
//
// KV（PUBLIC）に保存するもの：
//   user:公開ID            … ニックネーム、鍵のハッシュ、公開した記録IDの一覧、利用停止かどうか
//   entry:公開ID:記録ID     … 車の情報、公開される時刻、非表示かどうか
//   photo:公開ID:記録ID     … 写真（JPEG）
//   feed                   … 「みんな」の一覧（新しい順。小さな情報だけ）
//   report:公開ID:記録ID    … 通報の内容
//   contact:時刻:乱数       … お問い合わせ

const PUBLISH_DELAY_MS = 24 * 60 * 60 * 1000; // 公開されるまでの待ち時間（24時間）
const MAX_PUBLIC_PER_USER = 300;              // 1人が公開できる最大の台数
const PUBLISH_PER_DAY = 30;                    // 1つの回線から1日に公開できる回数
const REPORT_PER_DAY = 20;                     // 1つの回線から1日に通報できる回数
const CONTACT_PER_DAY = 5;                     // 1つの回線から1日にお問い合わせできる回数
const MAX_PUBLIC_PHOTO_BYTES = 600 * 1024;     // 公開する写真の大きさの上限（600KB）
const FEED_MAX = 300;                          // 「みんな」の一覧に並べる最大の台数
const FEED_PAGE = 20;                          // 「みんな」を1回に読み込む台数
const HIDE_AFTER_REPORTS = 3;                  // この人数から通報されたら非表示にする
// この理由の通報は、1人からでもすぐ非表示にする（人の情報を守るため。間違いなら管理者が戻す）
const PRIVACY_REASONS = ['plate', 'face', 'mine'];
const REPORT_REASONS = {
  plate: 'ナンバーが読める',
  face: '人の顔・家・個人が分かるものが写っている',
  mine: '自分（自分の車）が写っているので消してほしい',
  notcar: '車と関係ない・不適切な写真',
  other: 'その他',
};
const PERIODS = ['前期', '中期', '後期', '不明'];
const PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県',
  '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県',
  '大分県', '宮崎県', '鹿児島県', '沖縄県'];
const ID_PATTERN = /^[a-z0-9]{6,20}$/;
const NO_PUBLIC = 'サーバーに公開用の保存場所（PUBLIC）が設定されていません';
const clip = (value, max) => String(value ?? '').trim().slice(0, max);

// ----- 1台を公開する -----
async function handlePublish(request, env, cors) {
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, cors);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.photo !== 'string') return json({ error: '写真がありません' }, 400, cors);

  // 写真のチェック（JPEGであること、大きすぎないこと）
  const photo = fromBase64(body.photo);
  if (!photo || photo.length === 0 || photo.length > MAX_PUBLIC_PHOTO_BYTES) {
    return json({ error: '写真が読めないか、大きすぎます' }, 413, cors);
  }
  if (!(photo[0] === 0xff && photo[1] === 0xd8)) return json({ error: 'JPEGの写真ではありません' }, 415, cors);

  // 車の情報のチェック（長すぎる文字は切る。前期・後期と都道府県は決められた中からだけ）
  const e = body.entry || {};
  const meta = {
    maker: clip(e.maker, 40),
    name: clip(e.name, 60),
    model_code: clip(e.model_code, 30),
    period: PERIODS.includes(e.period) ? e.period : '不明',
    years: clip(e.years, 30),
    prefecture: PREFECTURES.includes(e.prefecture) ? e.prefecture : '',
    memo: clip(e.memo, 300),
  };
  if (!meta.maker || !meta.name) return json({ error: 'メーカーと車名が必要です' }, 400, cors);

  // 公開ID と鍵（初めての人には新しく作る）
  let userId = body.userId;
  let newToken = null;
  let user;
  if (userId) {
    user = await loadUserWithToken(env, userId, body.token);
    if (!user) return json({ error: '公開用の鍵が合いません' }, 403, cors);
    if (user.banned) return json({ error: 'この公開IDは利用停止されています' }, 403, cors);
  } else {
    userId = randomId(10);
    newToken = randomId(32);
    user = { nickname: '', tokenHash: await hashText(newToken, 64), createdAt: new Date().toISOString(), count: 0, entryIds: [] };
  }
  if (typeof body.nickname === 'string' && body.nickname.trim()) user.nickname = clip(body.nickname, 20);
  if (!user.nickname) user.nickname = '名無しの車好き';
  const entryIds = await getEntryIds(env, userId, user);
  if (entryIds.length >= MAX_PUBLIC_PER_USER) {
    return json({ error: `公開できるのは1人${MAX_PUBLIC_PER_USER}台までです` }, 400, cors);
  }

  // 1日の公開回数の制限
  const limit = await checkDaily(request, env, 'publish', PUBLISH_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, limit.status, cors);

  // 保存する（写真、記録、その人の情報、みんなの一覧の4つ）
  const entryId = randomId(12);
  const now = Date.now();
  const record = {
    ...meta, id: entryId, userId, nickname: user.nickname,
    createdAt: new Date(now).toISOString(), publishAt: now + PUBLISH_DELAY_MS, hidden: false,
  };
  await env.PUBLIC.put(`photo:${userId}:${entryId}`, photo);
  await env.PUBLIC.put(`entry:${userId}:${entryId}`, JSON.stringify(record));
  user.entryIds = [entryId, ...entryIds];
  user.count = user.entryIds.length;
  await env.PUBLIC.put(`user:${userId}`, JSON.stringify(user));
  await feedAdd(env, record);

  // 鍵は、初めての人にだけこの1回だけ返す（サーバーには残らない）
  return json({ userId, token: newToken, entryId, publishAt: record.publishAt, nickname: user.nickname }, 200, cors);
}

// ----- 公開をやめる（本人） -----
async function handleUnpublish(request, env, cors) {
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, cors);
  const body = await request.json().catch(() => null);
  if (!body || !ID_PATTERN.test(String(body.entryId || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const user = await loadUserWithToken(env, body.userId, body.token);
  if (!user) return json({ error: '公開用の鍵が合いません' }, 403, cors);
  await removeEntry(env, body.userId, body.entryId, user);
  return json({ ok: true }, 200, cors);
}

// ----- 自分の公開中の一覧（公開待ち・非表示も含む。鍵が必要） -----
async function handleMine(request, env, cors) {
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, cors);
  const body = await request.json().catch(() => null);
  const user = body && await loadUserWithToken(env, body.userId, body.token);
  if (!user) return json({ error: '公開用の鍵が合いません' }, 403, cors);
  const entries = await loadEntries(env, body.userId, user, true);
  return json({ nickname: user.nickname, banned: !!user.banned, entries }, 200, cors);
}

// ----- 誰でも見られる：その人の公開図鑑 -----
async function handlePublicList(url, env) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  const userId = url.pathname.split('/')[2] || '';
  if (!env.PUBLIC || !ID_PATTERN.test(userId)) return json({ error: '図鑑が見つかりません' }, 404, headers);
  const user = await env.PUBLIC.get(`user:${userId}`, 'json');
  if (!user || user.banned) return json({ error: '図鑑が見つかりません' }, 404, headers);
  const entries = await loadEntries(env, userId, user, false);
  return json({ nickname: user.nickname, entries }, 200, { ...headers, 'Cache-Control': 'public, max-age=60' });
}

// ----- 誰でも見られる：1台分の記録 -----
async function handlePublicEntry(url, env) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  const [, , userId, entryId] = url.pathname.split('/');
  const record = await loadVisibleRecord(env, userId, entryId);
  if (!record) return json({ error: '見つかりません（削除されたか、まだ公開されていません）' }, 404, headers);
  return json(publicView(record), 200, { ...headers, 'Cache-Control': 'public, max-age=60' });
}

// ----- 誰でも見られる：写真 -----
async function handlePublicPhoto(url, env) {
  const [, , userId, entryId] = url.pathname.split('/');
  const notFound = new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
  const record = await loadVisibleRecord(env, userId, entryId);
  if (!record) return notFound;
  const photo = await env.PUBLIC.get(`photo:${userId}:${entryId}`, 'arrayBuffer');
  if (!photo) return notFound;
  return new Response(photo, {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' },
  });
}

// ----- 誰でも見られる：みんなの投稿（新しい順）-----
// ?offset=0 から FEED_PAGE 台ずつ返す。次がなければ nextOffset は null
async function handleFeed(url, env) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, headers);
  const offset = Math.max(0, Math.min(FEED_MAX, Number(url.searchParams.get('offset')) || 0));
  const now = Date.now();
  const visible = (await loadFeed(env)).filter((item) => item.publishAt <= now);
  const items = visible.slice(offset, offset + FEED_PAGE);
  const nextOffset = offset + FEED_PAGE < visible.length ? offset + FEED_PAGE : null;
  return json({ items, nextOffset }, 200, { ...headers, 'Cache-Control': 'public, max-age=30' });
}

// ----- 通報する -----
async function handleReport(request, env, cors) {
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, cors);
  const body = await request.json().catch(() => null);
  if (!body || !REPORT_REASONS[body.reason]) return json({ error: '通報の理由を選んでください' }, 400, cors);
  const { userId, entryId } = body;
  const record = ID_PATTERN.test(String(userId || '')) && ID_PATTERN.test(String(entryId || ''))
    ? await env.PUBLIC.get(`entry:${userId}:${entryId}`, 'json') : null;
  if (!record) return json({ error: '通報する投稿が見つかりません（もう削除されたかもしれません）' }, 404, cors);

  const limit = await checkDaily(request, env, 'report', REPORT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, limit.status, cors);

  // 通報の記録（同じ回線からの2回目以降は人数に数えない）
  const key = `report:${userId}:${entryId}`;
  const report = (await env.PUBLIC.get(key, 'json')) || { reasons: {}, reporters: [], comments: [], firstAt: new Date().toISOString() };
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const reporter = await hashText(`report:${ip}`);
  const isNew = !report.reporters.includes(reporter);
  if (isNew) {
    report.reporters.push(reporter);
    report.reasons[body.reason] = (report.reasons[body.reason] || 0) + 1;
  }
  const comment = clip(body.comment, 300);
  if (comment && report.comments.length < 20) report.comments.push({ reason: body.reason, text: comment, at: new Date().toISOString() });
  report.lastAt = new Date().toISOString();

  // 非表示にするかどうか
  const shouldHide = PRIVACY_REASONS.includes(body.reason) || report.reporters.length >= HIDE_AFTER_REPORTS;
  if (shouldHide && !record.hidden) {
    record.hidden = true;
    await env.PUBLIC.put(`entry:${userId}:${entryId}`, JSON.stringify(record));
    await feedRemove(env, userId, entryId);
  }
  await env.PUBLIC.put(key, JSON.stringify(report));
  return json({ ok: true, hidden: !!record.hidden }, 200, cors);
}

// ----- 運営者へのお問い合わせ -----
async function handleContact(request, env, cors) {
  if (!env.PUBLIC) return json({ error: NO_PUBLIC }, 500, cors);
  const body = await request.json().catch(() => null);
  const message = clip(body?.message, 1000);
  if (!message) return json({ error: 'お問い合わせの内容を書いてください' }, 400, cors);
  const email = clip(body?.email, 100);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: '返信先のメールアドレスの形がおかしいです' }, 400, cors);
  const limit = await checkDaily(request, env, 'contact', CONTACT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, limit.status, cors);
  const key = `contact:${new Date().toISOString()}:${randomId(6)}`;
  await env.PUBLIC.put(key, JSON.stringify({
    message, email, userId: ID_PATTERN.test(String(body?.userId || '')) ? body.userId : '', at: new Date().toISOString(),
  }));
  return json({ ok: true }, 200, cors);
}

// ----- 管理者：通報とお問い合わせの一覧 -----
async function handleAdminList(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const reportKeys = (await env.PUBLIC.list({ prefix: 'report:' })).keys;
  const reports = await Promise.all(reportKeys.map(async ({ name }) => {
    const [, userId, entryId] = name.split(':');
    const [report, record, user] = await Promise.all([
      env.PUBLIC.get(name, 'json'),
      env.PUBLIC.get(`entry:${userId}:${entryId}`, 'json'),
      env.PUBLIC.get(`user:${userId}`, 'json'),
    ]);
    return { userId, entryId, report, record, nickname: user?.nickname || '' };
  }));
  const contactKeys = (await env.PUBLIC.list({ prefix: 'contact:' })).keys;
  const contacts = await Promise.all(contactKeys.map(async ({ name }) => ({ key: name, ...(await env.PUBLIC.get(name, 'json')) })));
  return json({ reports, contacts, reasonNames: REPORT_REASONS }, 200, cors);
}

// ----- 管理者：写真を見る（非表示の写真も） -----
async function handleAdminPhoto(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  if (!ID_PATTERN.test(String(body.userId || '')) || !ID_PATTERN.test(String(body.entryId || ''))) {
    return json({ error: '番号がおかしいです' }, 400, cors);
  }
  const photo = await env.PUBLIC.get(`photo:${body.userId}:${body.entryId}`, 'arrayBuffer');
  if (!photo) return json({ error: '写真がありません' }, 404, cors);
  return new Response(photo, { headers: { ...cors, 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
}

// ----- 管理者：対応する -----
//   restore … 問題なし。表示に戻して、通報の記録を消す
//   delete  … その投稿を削除する
//   ban     … その人を利用停止にして、公開した記録を全部削除する
//   done    … お問い合わせを片付ける（contactKey を指定）
async function handleAdminAction(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const { action, userId, entryId } = body;

  if (action === 'done') {
    if (!String(body.contactKey || '').startsWith('contact:')) return json({ error: '番号がおかしいです' }, 400, cors);
    await env.PUBLIC.delete(body.contactKey);
    return json({ ok: true }, 200, cors);
  }
  if (!ID_PATTERN.test(String(userId || ''))) return json({ error: '公開IDがおかしいです' }, 400, cors);
  const user = await env.PUBLIC.get(`user:${userId}`, 'json');

  if (action === 'ban') {
    if (!user) return json({ error: 'その人が見つかりません' }, 404, cors);
    for (const id of await getEntryIds(env, userId, user)) {
      await removeEntry(env, userId, id, user);
      await env.PUBLIC.delete(`report:${userId}:${id}`);
    }
    user.banned = true;
    await env.PUBLIC.put(`user:${userId}`, JSON.stringify(user));
    return json({ ok: true }, 200, cors);
  }

  if (!ID_PATTERN.test(String(entryId || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  if (action === 'delete') {
    if (user) await removeEntry(env, userId, entryId, user);
    else {
      await env.PUBLIC.delete(`entry:${userId}:${entryId}`);
      await env.PUBLIC.delete(`photo:${userId}:${entryId}`);
    }
    await env.PUBLIC.delete(`report:${userId}:${entryId}`);
    return json({ ok: true }, 200, cors);
  }
  if (action === 'restore') {
    const record = await env.PUBLIC.get(`entry:${userId}:${entryId}`, 'json');
    if (record) {
      record.hidden = false;
      await env.PUBLIC.put(`entry:${userId}:${entryId}`, JSON.stringify(record));
      await feedAdd(env, record);
    }
    await env.PUBLIC.delete(`report:${userId}:${entryId}`);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: 'その操作はありません' }, 400, cors);
}

// ===== 公開のための部品 =====

// 管理者の合言葉が合っているか（ADMIN_TOKEN が設定されていなければ、管理機能は使えない）
async function isAdmin(env, body) {
  if (!env.PUBLIC || !env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 20) return false;
  if (!body || typeof body.adminToken !== 'string') return false;
  return (await hashText(body.adminToken, 64)) === (await hashText(env.ADMIN_TOKEN, 64));
}

// 公開ID と鍵が合っていれば、その人の情報を返す（合わなければ null）
async function loadUserWithToken(env, userId, token) {
  if (!ID_PATTERN.test(String(userId || '')) || typeof token !== 'string' || token.length < 16) return null;
  const user = await env.PUBLIC.get(`user:${userId}`, 'json');
  if (!user) return null;
  return (await hashText(token, 64)) === user.tokenHash ? user : null;
}

// その人が公開した記録IDの一覧（古い作りのデータには一覧がないので、そのときだけKVを数えて作る）
async function getEntryIds(env, userId, user) {
  if (Array.isArray(user.entryIds)) return user.entryIds;
  const listed = await env.PUBLIC.list({ prefix: `entry:${userId}:` });
  user.entryIds = listed.keys.map((k) => k.name.split(':')[2]);
  return user.entryIds;
}

// その人の記録を全部読み出す（includeHidden が false なら、公開待ちと非表示は除く）。新しい順
async function loadEntries(env, userId, user, includeHidden) {
  const ids = await getEntryIds(env, userId, user);
  const records = await Promise.all(ids.map((id) => env.PUBLIC.get(`entry:${userId}:${id}`, 'json')));
  const now = Date.now();
  return records
    .filter((r) => r && (includeHidden || (r.publishAt <= now && !r.hidden)))
    .map((r) => (includeHidden ? r : publicView(r)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// 誰でも見られる状態の記録だけを返す（公開待ち・非表示・利用停止の人のものは null）
async function loadVisibleRecord(env, userId, entryId) {
  if (!env.PUBLIC || !ID_PATTERN.test(userId || '') || !ID_PATTERN.test(entryId || '')) return null;
  const record = await env.PUBLIC.get(`entry:${userId}:${entryId}`, 'json');
  if (!record || record.hidden || record.publishAt > Date.now()) return null;
  return record;
}

// 誰でも見られる形にする（中の管理用の項目は出さない）
function publicView(r) {
  const { hidden, ...rest } = r;
  return rest;
}

// 記録を1つ消す（写真・記録・その人の一覧・みんなの一覧から）
async function removeEntry(env, userId, entryId, user) {
  await env.PUBLIC.delete(`entry:${userId}:${entryId}`);
  await env.PUBLIC.delete(`photo:${userId}:${entryId}`);
  const ids = await getEntryIds(env, userId, user);
  user.entryIds = ids.filter((id) => id !== entryId);
  user.count = user.entryIds.length;
  await env.PUBLIC.put(`user:${userId}`, JSON.stringify(user));
  await feedRemove(env, userId, entryId);
}

// 「みんな」の一覧の読み書き。一覧は feed という1つのキーに、新しい順の配列で入れておく
// （KV の「一覧を取る」操作は無料枠が1日1,000回と少ないので、それを使わずに1回の読み出しで済ませる）
async function loadFeed(env) {
  return (await env.PUBLIC.get('feed', 'json')) || [];
}
async function feedAdd(env, record) {
  const item = {
    userId: record.userId, id: record.id, nickname: record.nickname,
    maker: record.maker, name: record.name, model_code: record.model_code, period: record.period,
    prefecture: record.prefecture, createdAt: record.createdAt, publishAt: record.publishAt,
  };
  const feed = (await loadFeed(env)).filter((f) => !(f.userId === item.userId && f.id === item.id));
  feed.push(item);
  feed.sort((a, b) => b.publishAt - a.publishAt);
  await env.PUBLIC.put('feed', JSON.stringify(feed.slice(0, FEED_MAX)));
}
async function feedRemove(env, userId, entryId) {
  const feed = await loadFeed(env);
  const next = feed.filter((f) => !(f.userId === userId && f.id === entryId));
  if (next.length !== feed.length) await env.PUBLIC.put('feed', JSON.stringify(next));
}

// 1日あたりの回数制限（公開・通報・お問い合わせ用）。AIの回数制限とは別に数える
async function checkDaily(request, env, kind, perUser) {
  if (!env.LIMITS) return { ok: false, status: 500, message: 'サーバーに回数制限の設定（LIMITS）がありません' };
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `${kind}:${today}:${await hashText(ip + today)}`;
  const count = Number(await env.LIMITS.get(key)) || 0;
  if (count >= perUser) {
    return { ok: false, status: 429, message: `今日の上限（${perUser}回）に達しました。明日またお試しください。` };
  }
  await env.LIMITS.put(key, String(count + 1), { expirationTtl: 2 * 24 * 60 * 60 }).catch(() => {});
  return { ok: true };
}

// 英小文字と数字だけの、ランダムな文字列を作る関数
function randomId(length) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}

// Base64 の文字列を、バイト列に戻す関数（読めなければ null）
function fromBase64(text) {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
