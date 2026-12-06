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
// ・公開図鑑は「リンクを知っている人だけが見られる」。全員の投稿が並ぶ一覧はまだ作らない
//   （不適切な写真を見つけて消す仕組みができるまでは作らない）。

const PUBLISH_DELAY_MS = 24 * 60 * 60 * 1000; // 公開されるまでの待ち時間（24時間）
const MAX_PUBLIC_PER_USER = 300;              // 1人が公開できる最大の台数
const PUBLISH_PER_DAY = 30;                    // 1つの回線から1日に公開できる回数
const MAX_PUBLIC_PHOTO_BYTES = 600 * 1024;     // 公開する写真の大きさの上限（600KB）
const PERIODS = ['前期', '中期', '後期', '不明'];
const PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県',
  '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県',
  '大分県', '宮崎県', '鹿児島県', '沖縄県'];
const ID_PATTERN = /^[a-z0-9]{6,20}$/;

// 1台を公開する
async function handlePublish(request, env, cors) {
  if (!env.PUBLIC) return json({ error: 'サーバーに公開用の保存場所（PUBLIC）が設定されていません' }, 500, cors);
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
  const clip = (value, max) => String(value ?? '').trim().slice(0, max);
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
  } else {
    userId = randomId(10);
    newToken = randomId(32);
    user = { nickname: '', tokenHash: await hashText(newToken, 64), createdAt: new Date().toISOString(), count: 0 };
  }
  if (typeof body.nickname === 'string' && body.nickname.trim()) user.nickname = clip(body.nickname, 20);
  if (!user.nickname) user.nickname = '名無しの車好き';
  if (user.count >= MAX_PUBLIC_PER_USER) {
    return json({ error: `公開できるのは1人${MAX_PUBLIC_PER_USER}台までです` }, 400, cors);
  }

  // 1日の公開回数の制限
  const limit = await checkDaily(request, env, 'publish', PUBLISH_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, limit.status, cors);

  // 保存する（写真、記録、その人の情報の3つ）
  const entryId = randomId(12);
  const now = Date.now();
  const record = { ...meta, id: entryId, createdAt: new Date(now).toISOString(), publishAt: now + PUBLISH_DELAY_MS };
  await env.PUBLIC.put(`photo:${userId}:${entryId}`, photo);
  await env.PUBLIC.put(`entry:${userId}:${entryId}`, JSON.stringify(record));
  user.count += 1;
  await env.PUBLIC.put(`user:${userId}`, JSON.stringify(user));

  // 鍵は、初めての人にだけこの1回だけ返す（サーバーには残らない）
  return json({ userId, token: newToken, entryId, publishAt: record.publishAt, nickname: user.nickname }, 200, cors);
}

// 公開をやめる
async function handleUnpublish(request, env, cors) {
  if (!env.PUBLIC) return json({ error: 'サーバーに公開用の保存場所（PUBLIC）が設定されていません' }, 500, cors);
  const body = await request.json().catch(() => null);
  if (!body || !ID_PATTERN.test(String(body.entryId || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const user = await loadUserWithToken(env, body.userId, body.token);
  if (!user) return json({ error: '公開用の鍵が合いません' }, 403, cors);

  const key = `entry:${body.userId}:${body.entryId}`;
  if (await env.PUBLIC.get(key)) {
    await env.PUBLIC.delete(key);
    await env.PUBLIC.delete(`photo:${body.userId}:${body.entryId}`);
    user.count = Math.max(0, (user.count || 0) - 1);
    await env.PUBLIC.put(`user:${body.userId}`, JSON.stringify(user));
  }
  return json({ ok: true }, 200, cors);
}

// 自分の公開中の一覧（公開待ちも含む）
async function handleMine(request, env, cors) {
  if (!env.PUBLIC) return json({ error: 'サーバーに公開用の保存場所（PUBLIC）が設定されていません' }, 500, cors);
  const body = await request.json().catch(() => null);
  const user = body && await loadUserWithToken(env, body.userId, body.token);
  if (!user) return json({ error: '公開用の鍵が合いません' }, 403, cors);
  const entries = await loadEntries(env, body.userId, true);
  return json({ nickname: user.nickname, entries }, 200, cors);
}

// 誰でも見られる公開図鑑（公開待ちは出さない）
async function handlePublicList(url, env) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  const userId = url.pathname.split('/')[2] || '';
  if (!env.PUBLIC || !ID_PATTERN.test(userId)) return json({ error: '図鑑が見つかりません' }, 404, headers);
  const user = await env.PUBLIC.get(`user:${userId}`, 'json');
  if (!user) return json({ error: '図鑑が見つかりません' }, 404, headers);
  const entries = await loadEntries(env, userId, false);
  return json({ nickname: user.nickname, entries }, 200, { ...headers, 'Cache-Control': 'public, max-age=60' });
}

// 誰でも見られる公開写真（公開待ちの写真は出さない）
async function handlePublicPhoto(url, env) {
  const [, , userId, entryId] = url.pathname.split('/');
  const notFound = new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
  if (!env.PUBLIC || !ID_PATTERN.test(userId || '') || !ID_PATTERN.test(entryId || '')) return notFound;
  const record = await env.PUBLIC.get(`entry:${userId}:${entryId}`, 'json');
  if (!record || record.publishAt > Date.now()) return notFound;
  const photo = await env.PUBLIC.get(`photo:${userId}:${entryId}`, 'arrayBuffer');
  if (!photo) return notFound;
  return new Response(photo, {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' },
  });
}

// その人の記録を全部読み出す（includePending が false なら、公開待ちは除く）。新しい順に並べる
async function loadEntries(env, userId, includePending) {
  const listed = await env.PUBLIC.list({ prefix: `entry:${userId}:` });
  const records = await Promise.all(listed.keys.map((k) => env.PUBLIC.get(k.name, 'json')));
  const now = Date.now();
  return records
    .filter((r) => r && (includePending || r.publishAt <= now))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// 公開ID と鍵が合っていれば、その人の情報を返す（合わなければ null）
async function loadUserWithToken(env, userId, token) {
  if (!ID_PATTERN.test(String(userId || '')) || typeof token !== 'string' || token.length < 16) return null;
  const user = await env.PUBLIC.get(`user:${userId}`, 'json');
  if (!user) return null;
  return (await hashText(token, 64)) === user.tokenHash ? user : null;
}

// 1日あたりの回数制限（公開用）。AIの回数制限とは別に数える
async function checkDaily(request, env, kind, perUser) {
  if (!env.LIMITS) return { ok: false, status: 500, message: 'サーバーに回数制限の設定（LIMITS）がありません' };
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `${kind}:${today}:${await hashText(ip + today)}`;
  const count = Number(await env.LIMITS.get(key)) || 0;
  if (count >= perUser) {
    return { ok: false, status: 429, message: `今日の公開回数の上限（${perUser}回）に達しました。明日またお試しください。` };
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
