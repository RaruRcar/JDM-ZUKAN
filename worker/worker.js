// ===== JDM図鑑 中継サーバー（Cloudflare Workers 用）=====
// AIの機能（Claude API を呼ぶ。1日あたりの回数制限あり。KV の LIMITS を使う）：
//   ・POST /           … 写真（ぼかし済みのJPEG）から車種の候補を出す
//   ・POST /spec       … 車名から、図鑑ページ用の表（性能・特徴など）を作る
// アカウントの機能（ログインが必要。D1 の DB に文字、KV の PUBLIC に写真を保存する）：
//   ・POST /me, /me/nickname          … 自分の情報、ニックネームの変更
//   ・POST /my/profile                 … プロフィール（ニックネーム・自己紹介・アイコン・飾る実績）を変える
//   ・POST /my/list, /my/save, /my/photo, /my/delete … 図鑑の保存（バックアップと別のスマホへの復元）
//   ・POST /my/publish, /my/unpublish  … 公開する／やめる
//   ・POST /my/delete-account          … アカウントのデータを全部消す
// 誰でも使える機能：
//   ・GET  /feed, /u/公開ID, /e/記録ID, /photo/記録ID … みんなの投稿・その人の図鑑・1台分・写真
//   ・GET  /avatar/公開ID              … プロフィールのアイコン
//   ・POST /spec-report                … 共有の図鑑ページのまちがいを報告する（ログイン不要）
//   ・POST /admin/spec-import           … 図鑑ページをまとめて取り込む（管理者）
//   ・POST /my/follow, /my/following, /my/feed-following … フォローする・やめる、フォロー中の人、フォロー中の人の投稿
//   ・POST /report, /contact           … 通報・お問い合わせ
// 管理者だけの機能（ADMIN_TOKEN という秘密の合言葉が必要）：
//   ・POST /admin/list, /admin/photo, /admin/action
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
- 車が写っていない、または判別できない場合は is_car を false にし、candidates は空にする。
- replica_check：レプリカや「○○仕様」が多い車（例：スカイラインGT-T を GT-R 仕様に、ハコスカの GT-R 仕様、AE86 のレビン／トレノ顔の付け替え、NSX-R 仕様など）の場合は possible を true にする。
  looks_like には見た目が似せている車、base_guess には考えられる元の車（ベース車）を書く（わからなければ「不明」）。
  clues には、写真で確かめられる見分けのポイント（エンブレム、フェンダーの張り出し、ホイール、マフラー、内装など）を日本語で短く書く。
  写真だけでは本物かどうか決められないことが多いので、断定はしない。レプリカが少ない車なら possible は false にし、ほかは空文字でよい。`;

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
    // レプリカ・仕様車の可能性（v0.20〜）。本物かどうかは写真だけでは決められないので、見分けるポイントを返す
    replica_check: {
      type: 'object',
      properties: {
        possible: { type: 'boolean' },
        looks_like: { type: 'string' },
        base_guess: { type: 'string' },
        clues: { type: 'string' },
      },
      required: ['possible', 'looks_like', 'base_guess', 'clues'],
      additionalProperties: false,
    },
  },
  required: ['is_car', 'candidates', 'note', 'replica_check'],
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
  return callClaude(env, cors, content, IDENTIFY_SCHEMA, 1500, {}, 'identify');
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
- rating_reasons は、5つの点数それぞれの根拠を1〜2文で書く。使った数値と計算を必ず入れる（例 speed：「1,260kg÷280馬力＝約4.5kg/馬力。高性能スポーツカーの目安（3.5〜5kg/馬力）に入るので62点」、rarity：「生産台数は約○台（○年〜○年）。今も街でときどき見かけるので45点」）。数値を知らないときは、その旨と何を手がかりにしたかを書く。
- production は、作られた台数（または国内で売れた台数）を書き、何の数字かを括弧で付ける（例：「約1万1,000台（国内販売、メーカー発表）」）。知らなければ「不明」。
- price_new は、発売当時の新車価格。年と条件を付ける（例：「399万円（1999年・東京地区・消費税抜き）」）。売り物でない競技車などは「市販されていない」と書く。
- on_sale_new は、あなたの知識の時点で、その車がまだ新車で買えるなら true、生産終了なら false。
- price_used は、中古車として買うときの相場の目安を、値段の幅で書く（例：「約350万〜800万円」）。旧車・限定車・人気車は、新車価格より高いこともそのまま書く。市場にほとんど出ない車は「市場にほとんど出ない」と書く。わからなければ「不明」。
- price_used_note は、その相場が何年ごろのあなたの知識か、走行距離・状態・グレードでどれくらい変わるかを1文で書く（例：「2025年ごろの知識。状態の良いMT車ほど高い」）。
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
    rating_reasons: {
      type: 'object',
      properties: Object.fromEntries(['speed', 'economy', 'ease', 'practicality', 'rarity'].map((key) => [key, { type: 'string' }])),
      required: ['speed', 'economy', 'ease', 'practicality', 'rarity'],
      additionalProperties: false,
    },
    on_sale_new: { type: 'boolean' },
    price_used: { type: 'string' },
    price_used_note: { type: 'string' },
    uncertain: { type: 'string' },
  },
  required: ['summary', 'highlights', 'specs', 'ratings', 'rating_reasons', 'on_sale_new', 'price_used', 'price_used_note', 'uncertain'],
  additionalProperties: false,
};

// input は入口で読んだもの（共有の図鑑ページを探すために、先に読んでいる）
async function handleSpec(input, env, cors) {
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
  const answer = await askClaude(env, content, SPEC_SCHEMA, 3500, 'spec');
  if (answer.error) return json(answer.error, answer.status, cors);
  // メーカー＋車名＋型式がそろっていれば、共有の図鑑ページとして保存する（v0.34〜）
  // 「作り直す」（fresh）のときは、すでにある共有ページは上書きしない（その人の分だけ作り直す）
  const shared = await storeSharedSpec(env, input, answer.result, answer.model, { overwrite: false });
  // ratingScale：採点が100点満点であることをアプリに伝える（以前の版は5段階だったため）
  // specVersion：2＝評価の根拠と中古相場が入った版（v0.15〜）
  return json({ model: answer.model, usage: answer.usage, result: answer.result, ratingScale: 100, specVersion: 2, shared }, 200, cors);
}

// ===== 共有の図鑑ページ（v0.34〜）=====
// 同じ車種の図鑑ページは、1回だけAIに作ってもらい、みんなで使い回す（2人目からは0円）。
// 「同じ車種」は、メーカーと型式が完全に一致し、車名の片方がもう片方を含むとき（例：「スカイラインGT-R」と「GT-R」）。
// 型式がない車は使い回さない（世代のちがう車をまちがえて同じにしないため）。
// 型式のそろえ方と愛称は、下の specCodeOf と NAME_ALIASES を見る（v0.35〜）
// 型式をそろえる（v0.35 で強化）。そろえられない書き方なら '' を返す（＝共有ページにしない）
//  ・「型式：」「R35型」の「型式」「型」を外す
//  ・かな・漢字などが入った型式（「あーる35」など）は書きまちがいの可能性が高いので、共有ページにしない
//  ・前の排ガス規制の記号（E-、GF-、CBA-、3BA- など）を外す。「GF-BNR34」と「BNR34」は同じ
//  ・後ろのグレードの記号（「JZA80-AAMQF」の「-AAMQF」など、英字だけ3〜6文字）を外す
const EMISSION_PREFIX = /^([a-z]{1,3}|\d[a-z]{2})$/;
function specCodeOf(code) {
  let raw = String(code || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  raw = raw.replace(/^型式[:：]?/, '').replace(/型$/, '');
  if (!raw || /不明|unknown|なし/.test(raw)) return '';
  if (!/^[0-9a-z\-‐－]+$/.test(raw)) return '';
  let parts = raw.split(/[-‐－]+/).filter(Boolean);
  if (parts.length >= 2 && EMISSION_PREFIX.test(parts[0]) && parts.slice(1).join('').length >= 3) parts = parts.slice(1);
  if (parts.length >= 2 && /^[a-z]{3,6}$/.test(parts[parts.length - 1]) && /\d/.test(parts[parts.length - 2])) parts = parts.slice(0, -1);
  const c = parts.join('');
  if (c.length < 2 || c.length > 40) return '';
  return c;
}

// 有名な愛称・読み方（v0.35〜）。[メーカー, 愛称, [正式な車名…]]
// 愛称だけでは車が決まらないので、型式とあわせて探す（例：「ハチロク」＋ZN6 → 86、＋ZN8 → GR86）。
// 型式で決めきれないとき（「ハチロク」＋AE86 はレビンとトレノの両方がある）は、共有ページを使わない。
const NAME_ALIASES = [
  ['トヨタ', 'ハチロク', ['スプリンタートレノ', 'カローラレビン', '86', 'GR86']],
  ['トヨタ', 'ハチマル', ['スープラ']],
  ['日産', 'ジーティーアール', ['GT-R', 'スカイラインGT-R']],
  ['日産', 'ゼット', ['フェアレディZ']],
  ['日産', 'ワンエイティ', ['180SX']],
  ['日産', 'ワンエイティエスエックス', ['180SX']],
  ['日産', 'ハコスカ', ['スカイライン', 'スカイラインGT-R']],
  ['日産', 'ケンメリ', ['スカイライン', 'スカイラインGT-R']],
  ['マツダ', 'セブン', ['RX-7', 'サバンナRX-7']],
  ['マツダ', 'エイト', ['RX-8']],
  ['ホンダ', 'エヌエスエックス', ['NSX']],
  ['三菱', 'ランエボ', ['ランサーエボリューション']],
  ['スバル', 'インプ', ['インプレッサ']],
];
// 車名を、探すときの名前（候補）にする。愛称なら正式な車名の候補に置きかえる
function specNamesOf(maker, name) {
  const nameKey = normalizeText(stripMaker(maker, name));
  const makerKey = normalizeMaker(maker);
  for (const [m, alias, names] of NAME_ALIASES) {
    if (normalizeMaker(m) === makerKey && normalizeText(alias) === nameKey) {
      return { nameKey, keys: names.map(normalizeText), alias: true };
    }
  }
  return { nameKey, keys: [nameKey], alias: false };
}
const specIdOf = (makerKey, code, nameKey) => `${makerKey}|${code}|${nameKey}`;
const nameMatches = (rowKey, key) => rowKey === key || rowKey.includes(key) || key.includes(rowKey);

async function findSharedSpec(env, input) {
  if (!env.DB) return null;
  const makerKey = normalizeMaker(input.maker);
  const code = specCodeOf(input.model_code);
  const { nameKey, keys, alias } = specNamesOf(input.maker, input.name);
  if (!makerKey || !code || nameKey.length < 2) return null;
  const { results } = await env.DB.prepare('SELECT * FROM specs WHERE maker_key = ? AND code = ?').bind(makerKey, code).all();
  const matches = results.filter((r) => r.name_key && keys.some((k) => nameMatches(r.name_key, k)));
  if (matches.length === 0) return null;
  // 愛称で探して、型式でも車が1つに決まらないときは使わない（例：「ハチロク」＋AE86）
  if (alias && new Set(matches.map((r) => r.name_key)).size > 1) return null;
  // 車名がぴったり同じものを先に。なければ、車名の長い（くわしい）ものを使う
  matches.sort((a, b) => Number(keys.includes(b.name_key)) - Number(keys.includes(a.name_key)) || b.name_key.length - a.name_key.length);
  return matches[0];
}

async function storeSharedSpec(env, input, result, model, { overwrite, source = 'ai', sources = [] }) {
  if (!env.DB) return null;
  const makerKey = normalizeMaker(input.maker);
  const code = specCodeOf(input.model_code);
  const names = specNamesOf(input.maker, input.name);
  // 愛称で書かれた車は、正式な車名が1つに決まるときだけ、その名前で保存する（「ハチロク」のように決まらないときは保存しない）
  if (names.alias && names.keys.length !== 1) return null;
  const nameKey = names.keys[0];
  if (!makerKey || !code || nameKey.length < 2) return null;
  const id = specIdOf(makerKey, code, nameKey);
  // 上書きしないとき（AIが作ったとき）に、同じ車種のページがもうあれば、共有ページは今のまま。
  // 作り直した人の分は、その人だけのもの（共有の印は付けない）
  if (!overwrite && await findSharedSpec(env, input)) return null;
  const now = Date.now();
  const data = JSON.stringify({ result, sources });
  const sql = overwrite
    ? `INSERT INTO specs (id, maker_key, code, name_key, maker, name, model_code, data, source, model, created_at, updated_at, hits, reports)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
       ON CONFLICT(id) DO UPDATE SET maker = excluded.maker, name = excluded.name, model_code = excluded.model_code, data = excluded.data,
         source = excluded.source, model = excluded.model, updated_at = excluded.updated_at, reports = 0`
    : `INSERT OR IGNORE INTO specs (id, maker_key, code, name_key, maker, name, model_code, data, source, model, created_at, updated_at, hits, reports)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`;
  await env.DB.prepare(sql).bind(id, makerKey, code, nameKey, clip(input.maker, 30), clip(input.name, 60), clip(input.model_code, 40),
    data, source, model || '', now, now).run();
  const row = await env.DB.prepare('SELECT source, updated_at FROM specs WHERE id = ?').bind(id).first();
  return row ? { id, source: row.source, at: row.updated_at } : null;
}

// 共有の図鑑ページを、アプリに返す形にする
function sharedSpecResponse(row) {
  const data = JSON.parse(row.data);
  return {
    model: row.model, usage: null, result: data.result, ratingScale: 100, specVersion: 2,
    shared: { id: row.id, source: row.source, at: row.updated_at, hit: true },
    sources: Array.isArray(data.sources) ? data.sources : [],
  };
}

// POST /spec-report { id, comment } … 共有の図鑑ページのまちがいを報告する（ログイン不要）
async function handleSpecReport(request, env, cors) {
  const body = await request.json().catch(() => null);
  const id = String(body?.id || '').slice(0, 200);
  const row = id && await env.DB.prepare('SELECT maker, name, model_code FROM specs WHERE id = ?').bind(id).first();
  if (!row) return json({ error: '報告する図鑑ページが見つかりません（作り直されたかもしれません）' }, 404, cors);
  const comment = clip(body.comment, 300);
  if (!comment) return json({ error: 'どこがまちがっているかを書いてください' }, 400, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await countDaily(env, `report:${await hashText(ip)}`, REPORT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO spec_reports (spec_id, comment, at) VALUES (?, ?, ?)').bind(id, comment, Date.now()),
    env.DB.prepare('UPDATE specs SET reports = reports + 1 WHERE id = ?').bind(id),
  ]);
  await notifyAdmin(env, 'spec-report', `📘 図鑑ページのまちがいが報告されました（${row.maker} ${row.name} ${row.model_code}）`);
  return json({ ok: true }, 200, cors);
}

// 取り込む図鑑ページの中身が、アプリで表示できる形かを確かめる（足りない・形がちがうときは理由を返す）
function specResultProblem(r) {
  if (!r || typeof r !== 'object') return 'result がありません';
  if (typeof r.summary !== 'string' || !r.summary) return 'summary がありません';
  if (!Array.isArray(r.highlights) || r.highlights.some((h) => typeof h !== 'string')) return 'highlights の形がちがいます';
  if (!r.specs || typeof r.specs !== 'object') return 'specs がありません';
  const missing = SPEC_FIELDS.filter((k) => typeof r.specs[k] !== 'string');
  if (missing.length) return `specs に ${missing.join('・')} がありません`;
  const axes = ['speed', 'economy', 'ease', 'practicality', 'rarity'];
  if (!r.ratings || axes.some((k) => !Number.isInteger(r.ratings[k]) || r.ratings[k] < 0 || r.ratings[k] > 100)) return 'ratings は0〜100の整数で5つ必要です';
  if (!r.rating_reasons || axes.some((k) => typeof r.rating_reasons[k] !== 'string')) return 'rating_reasons が5つ必要です';
  if (typeof r.on_sale_new !== 'boolean') return 'on_sale_new は true か false です';
  for (const k of ['price_used', 'price_used_note', 'uncertain']) if (typeof r[k] !== 'string') return `${k} がありません`;
  return null;
}
// 出典の形をそろえる（http(s) の住所と題名だけ。10件まで）
function cleanSources(list) {
  return (Array.isArray(list) ? list : []).map((s) => ({ title: clip(s?.title, 120), url: String(s?.url || '').slice(0, 500) }))
    .filter((s) => /^https?:\/\//.test(s.url)).slice(0, 10);
}

// POST /admin/spec-import { adminToken, items: [{ maker, name, model_code, result, sources }], deleteIds?: [共有ページのid] }
// 運営が調べて作った図鑑ページを、まとめて共有ページに入れる（同じ車種があれば上書き）。1回に50台まで
// deleteIds（v0.36〜）：車名を変えたとき（例：「スカイラインGT-R」→「スカイラインGT-R（R32）」）は id も変わるので、
//   古いページを先に消してから取り込む。id は「メーカー|型式|車名」をそろえた形（管理ページの表示と同じ）。50件まで
async function handleAdminSpecImport(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const items = Array.isArray(body.items) ? body.items : [];
  const deleteIds = (Array.isArray(body.deleteIds) ? body.deleteIds : [])
    .map((id) => String(id || '').slice(0, 200)).filter(Boolean);
  if (items.length > 50 || deleteIds.length > 50) return json({ error: '1回に取り込める・消せるのは50台までです' }, 400, cors);
  if (items.length === 0 && deleteIds.length === 0) return json({ error: '1回に取り込めるのは1〜50台です' }, 400, cors);
  // 先に古いページを消す（同じ id を取り込むときは、消したあとで作り直される）
  const deleted = [];
  for (const id of deleteIds) {
    const row = await env.DB.prepare('SELECT id FROM specs WHERE id = ?').bind(id).first();
    if (!row) continue;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM spec_reports WHERE spec_id = ?').bind(id),
      env.DB.prepare('DELETE FROM specs WHERE id = ?').bind(id),
    ]);
    deleted.push(id);
  }
  const done = [];
  const skipped = [];
  for (const [index, item] of items.entries()) {
    const label = `${index + 1}台目（${clip(item?.maker, 30)} ${clip(item?.name, 60)} ${clip(item?.model_code, 40)}）`;
    if (!item || typeof item.maker !== 'string' || typeof item.name !== 'string') { skipped.push(`${label}：メーカーと車名が必要です`); continue; }
    if (!specCodeOf(item.model_code)) { skipped.push(`${label}：型式がないか、そろえられない書き方です（英数字と「-」だけで書いてください）`); continue; }
    const problem = specResultProblem(item.result);
    if (problem) { skipped.push(`${label}：${problem}`); continue; }
    const shared = await storeSharedSpec(env, item, item.result, 'seed', { overwrite: true, source: 'seed', sources: cleanSources(item.sources) });
    if (shared) done.push(shared.id); else skipped.push(`${label}：保存できませんでした`);
  }
  return json({ ok: true, imported: done.length, skipped, deleted: deleted.length }, 200, cors);
}


// ===== 入口：どの機能を使うかを振り分ける =====

export default {
  async fetch(request, rawEnv, ctx) {
    // ctx（あとで続きの仕事をさせる道具）を env に付けて、各機能から使えるようにする。設定の値はそのまま読める
    const env = Object.create(rawEnv);
    env.ctx = ctx;
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    const url = new URL(request.url);

    // 公開された図鑑と写真は、誰でも見られる（どのページからでも読める）
    if (request.method === 'GET') {
      const routes = {
        u: handlePublicList, photo: handlePublicPhoto, e: handlePublicEntry,
        search: handleSearch, same: handleSameModel, avatar: handlePublicAvatar,
      };
      const first = url.pathname.split('/')[1];
      if (url.pathname === '/feed' || routes[first]) {
        if (!env.DB || !env.PUBLIC) return json({ error: 'サーバーの設定が足りません' }, 500, { 'Access-Control-Allow-Origin': '*' });
        await ensureSchema(env);
        return url.pathname === '/feed' ? handleFeed(url, env) : routes[first](url, env);
      }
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

    // ログインしなくても使える機能（通報・お問い合わせ・管理者）
    const openRoutes = {
      '/report': handleReport, '/report-user': handleReportUser, '/contact': handleContact, '/error': handleError, '/spec-report': handleSpecReport,
      '/admin/spec-import': handleAdminSpecImport,
      '/admin/list': handleAdminList, '/admin/photo': handleAdminPhoto, '/admin/avatar': handleAdminAvatar, '/admin/action': handleAdminAction,
    };
    if (openRoutes[path]) {
      const missing = missingSetup(env, cors, false);
      if (missing) return missing;
      await ensureSchema(env);
      return openRoutes[path](request, env, cors);
    }

    // ログインが必要な機能（アカウントと図鑑の保存・公開）
    const userRoutes = {
      '/me': handleMe, '/me/nickname': handleNickname, '/my/profile': handleProfile,
      '/my/list': handleMyList, '/my/save': handleMySave, '/my/photo': handleMyPhoto, '/my/delete': handleMyDelete,
      '/my/publish': handleMyPublish, '/my/unpublish': handleMyUnpublish, '/my/reschedule': handleMyReschedule, '/my/caption': handleMyCaption,
      '/my/follow': handleMyFollow, '/my/following': handleMyFollowing, '/my/feed-following': handleMyFollowFeed,
      '/my/like': handleMyLike, '/my/liked': handleMyLiked, '/my/block': handleMyBlock, '/my/blocks': handleMyBlocks,
      '/my/delete-account': handleDeleteAccount,
    };
    if (userRoutes[path]) {
      const missing = missingSetup(env, cors, true);
      if (missing) return missing;
      const me = await requireUser(request, env, cors);
      if (me.error) return me.error;
      await ensureSchema(env);
      return userRoutes[path](request, env, cors, me);
    }

    if (path !== '/spec' && path !== '/' && path !== '/identify') {
      return json({ error: 'その機能はありません' }, 404, cors);
    }
    // 図鑑ページ：先に共有の図鑑ページを探す。あれば、AIを呼ばずに返す（回数も数えない。v0.34〜）
    let specInput = null;
    if (path === '/spec') {
      if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) {
        return json({ error: 'JSONで送ってください' }, 415, cors);
      }
      specInput = await request.json().catch(() => null);
      if (!specInput || typeof specInput.maker !== 'string' || typeof specInput.name !== 'string') {
        return json({ error: 'メーカーと車名が必要です' }, 400, cors);
      }
      if (env.DB && !specInput.fresh) {
        await ensureSchema(env);
        const row = await findSharedSpec(env, specInput);
        if (row) {
          const done = env.DB.prepare('UPDATE specs SET hits = hits + 1 WHERE id = ?').bind(row.id).run()
            .then(() => recordUsage(env, 'spec-shared', row.model, { input_tokens: 0, output_tokens: 0 }));
          if (env.ctx) env.ctx.waitUntil(done); else await done;
          return json(sharedSpecResponse(row), 200, cors);
        }
      }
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

    if (path === '/spec') {
      if (env.DB) await ensureSchema(env);
      return handleSpec(specInput, env, remainingCors);
    }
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

// Claude API を呼んで、決まった形のJSONの答えを返す関数（答えをそのままアプリに返す）
async function callClaude(env, cors, content, schema, maxTokens, extra = {}, kind = 'identify') {
  const answer = await askClaude(env, content, schema, maxTokens, kind);
  if (answer.error) return json(answer.error, answer.status, cors);
  // 使ったトークン数も返す（料金の確認用）
  return json({ model: answer.model, usage: answer.usage, result: answer.result, ...extra }, 200, cors);
}

// Claude API を呼んで { model, usage, result } を返す。失敗したら { error: {…}, status }
// 使ったトークン数は、日ごとに記録しておく（管理ページで本当の費用を見るため。v0.34〜）
async function askClaude(env, content, schema, maxTokens, kind) {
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

  if (aiData?.usage) await recordUsage(env, kind, model, aiData.usage); // 失敗しても、使った分は記録する
  if (!aiResponse.ok) {
    const message = aiData?.error?.message || `HTTP ${aiResponse.status}`;
    return { error: { error: `AIの呼び出しに失敗しました：${message}` }, status: 502 };
  }
  if (aiData?.stop_reason === 'refusal' || aiData?.stop_reason === 'max_tokens') {
    return { error: { error: `AIが答えを最後まで出せませんでした（${aiData.stop_reason}）` }, status: 502 };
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
    return { error: { error: 'AIの答えを読み取れませんでした', raw: text.slice(0, 500) }, status: 502 };
  }
  return { model, usage: aiData.usage, result };
}

// ----- AIの使用量の記録（v0.34〜）-----
// 日本時間の日付・種類（identify＝車の判定、spec＝図鑑ページ、spec-shared＝共有ページを使い回した回数）ごとに、回数とトークン数を足していく
// 料金表（100万トークンあたりのドル）。モデルを変えたら、ここも見直す
const PRICE_PER_MTOK = {
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-opus-5-5': { input: 4, output: 20 },
};
const DEFAULT_USD_JPY = 157; // 円に直すときの目安。Cloudflare の変数 USD_JPY で変えられる
const jstDay = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function recordUsage(env, kind, model, usage) {
  if (!env.DB) return;
  try {
    await ensureSchema(env);
    const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    await env.DB.prepare(
      `INSERT INTO usage_daily (day, kind, model, calls, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(day, kind, model) DO UPDATE SET calls = calls + 1, input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens`,
    ).bind(jstDay(), kind, model || '', input, usage.output_tokens || 0).run();
  } catch {
    // 記録できなくても、アプリの動きは止めない
  }
}

// 許可したページにだけ、ブラウザからの受け取りを認めるための設定
function corsHeaders(origin) {
  const headers = { Vary: 'Origin' };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization'; // Authorization はログインの身分証明書（IDトークン）用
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


// ===== 機能3：アカウント・図鑑の保存・公開 =====
// ・ログインは Firebase Authentication（メール＋パスワード）。パスワードは Google が管理し、このサーバーは見ない。
//   アプリは「IDトークン」（Google が署名した、1時間で切れる身分証明書）を送ってくる。
//   このサーバーは、その署名が本物か・期限内か・このアプリ用か・メール確認済みかを確かめてから処理する。
// ・図鑑のデータ（文字）は D1（データベース、名前 DB）に、写真は KV（名前 PUBLIC）に保存する。
// ・公開した記録は、公開から24時間たってから見えるようになる。場所は都道府県まで。
// ・通報された投稿は非表示にして、管理者が確認する（表示に戻す／削除／利用停止）。

const FIREBASE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const PUBLISH_DELAY_HOURS = [0, 1, 6, 24, 72]; // 公開するまでの時間として選べるもの（時間）
const DEFAULT_PUBLISH_DELAY_HOURS = 24;          // 選ばなかったときは24時間後（今いる場所が分かりにくくなる）
const KINDS = ['real', 'replica', 'unknown'];   // 本物（ノーマル）／レプリカ・仕様車／わからない
const FOLLOW_PER_DAY = 200;                      // 1人が1日にフォローする・やめる回数（v0.32〜）
const MAX_FOLLOWS = 500;                         // フォローできる人数
const LIKE_PER_DAY = 300;                        // 1人が1日に「いいね！」を押せる回数（取り消しも数える）
const MAX_BLOCKS = 500;                          // 1人がブロックできる人数
const DEFAULT_NICKNAME = '名無しの車好き';
const HIDDEN_NICKNAME = '（確認中のアカウント）';  // ニックネームが通報されて、運営者が確認するまでの表示
// アカウントの通報の理由。name は個人情報のおそれがあるので、1人の通報でニックネームをすぐ隠す
// （v0.30〜）name は、ニックネームだけでなく自己紹介・アイコンもまとめて隠す
const USER_REPORT_REASONS = {
  name: 'ニックネーム・自己紹介・アイコンが不適切（悪口・本名・連絡先・顔写真など）',
  harass: '嫌がらせ・つきまとい',
  impersonate: 'なりすまし',
  spam: '宣伝・荒らし',
  other: 'その他',
};
// ニックネームに使えない言葉（悪口の一部と、運営者になりすませる言葉）。完全には防げないので、通報と組み合わせる
const NG_NICKNAME_WORDS = ['死ね', '殺す', 'ころす', 'fuck', 'shit', 'セックス', 'ちんこ', 'まんこ',
  '運営', 'うんえい', '公式', '管理者', '車図鑑'];
// ----- プロフィール（v0.30〜）-----
const BIO_MAX = 160;
const CAPTION_MAX = 40;                       // 公開するときの「ひとこと」の文字数の上限（v0.31〜）                          // 自己紹介の文字数の上限
const MAX_SHOWCASE = 3;                       // プロフィールに飾れる実績の数
const SHOWCASE_ID = /^[a-z0-9]{1,24}$/;       // 実績の名前（アプリの BADGES の id）の形
const MAX_AVATAR_BYTES = 60 * 1024;           // アイコンの画像の大きさの上限（アプリで192×192に縮めるので、ふつうは20KB前後）
const AVATAR_PER_DAY = 10;                    // 1人が1日にアイコンを変えられる回数
const MAX_ENTRIES_PER_USER = 300;             // 1人が保存できる最大の台数（無料枠を守るため）
const UPLOAD_PER_DAY = 100;                    // 1人が1日に保存できる回数
const PUBLISH_PER_DAY = 30;                    // 1人が1日に公開できる回数
const REPORT_PER_DAY = 20;                     // 1つの回線から1日に通報できる回数
const CONTACT_PER_DAY = 5;                     // 1つの回線から1日にお問い合わせできる回数
const MAX_PHOTO_BYTES = 600 * 1024;            // 保存する写真の大きさの上限（600KB）
// 写真の合計の上限。これを超えると、新しい写真の保存を止める（Cloudflare では R2 の料金を止められないため、ここで止める）
//   R2 の無料枠は約10GB → 8GB で止める。R2 をつないでいない（KV だけ）なら、KV の無料枠1GB → 0.8GB で止める
const PHOTO_LIMIT_R2 = 8 * 1024 * 1024 * 1024;
const PHOTO_LIMIT_KV = 0.8 * 1024 * 1024 * 1024;
const PHOTO_ESTIMATE_BYTES = 300 * 1024; // 大きさを記録していなかった前の写真は、1枚300KBと見なして数える
const PHOTO_TOTAL_KEY = 'photo_bytes_total';
// ----- 運営者への知らせ（Discord）-----
// Cloudflare の Secret「DISCORD_WEBHOOK_URL」に Discord のウェブフックの URL を入れると、通報などが届いたときに知らせる。
// 送るのは「何が起きたか」と理由の種類だけ。通報のコメント・お問い合わせの文・メールアドレスは送らない（管理ページで見る）
const NOTIFY_WINDOW_MS = 10 * 60 * 1000; // 同じ種類の知らせは10分に1回まで（続けて来ても、スマホが鳴り続けないように）
const DEFAULT_ADMIN_PAGE = 'https://rarurcar.github.io/JDM-ZUKAN/admin.html';
const FEEDBACK_KINDS = { bug: '不具合', hard: '使いにくい', idea: 'こんな機能がほしい', other: 'その他' };
const ERROR_PER_DAY = 30;    // 1つの回線から1日に送れるエラーの記録
const MAX_ERROR_ROWS = 300;  // エラーの記録は、新しいほうから300種類まで残す

const PHOTO_PAUSED_MESSAGE = 'いまは写真の保存を休止しています（保存できる量の上限に近づいたため）。この記録はスマホの中に残っています';
const FEED_PAGE = 20;                          // 「みんな」を1回に読み込む台数
const HIDE_AFTER_REPORTS = 3;                  // この人数から通報されたら非表示にする
// この理由の通報は、1人からでもすぐ非表示にする（人の情報を守るため。間違いなら管理者が戻す）
const PRIVACY_REASONS = ['plate', 'face', 'mine'];
const REPORT_REASONS = {
  plate: 'ナンバーが読める',
  face: '人の顔・家・個人が分かるものが写っている',
  mine: '自分（自分の車）が写っているので消してほしい',
  notcar: '車と関係ない・不適切な写真',
  text: 'ひとこと・メモが不適切（悪口・連絡先・場所が分かることなど）', // v0.31〜
  other: 'その他',
};
const PERIODS = ['前期', '中期', '後期', '不明'];
const PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県',
  '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県',
  '大分県', '宮崎県', '鹿児島県', '沖縄県'];
const ID_PATTERN = /^[a-z0-9]{6,24}$/;
const clip = (value, max) => String(value ?? '').trim().slice(0, max);
const photoKey = (entryId) => `img:${entryId}`;

// ----- 写真の置き場所 -----
// v0.23 から、写真は R2（PHOTOS）に置く。R2 がまだ設定されていなければ、今までどおり KV（PUBLIC）に置く。
// 前に KV に置いた写真は、表示されたときに R2 へ写す（管理ページの「写真を R2 に移す」でまとめて移すこともできる）。
// R2 の入れ物は「公開しない」設定のまま使う。写真は、このプログラムが「見てよい投稿か」を確かめてから返す。
const PHOTO_META = { httpMetadata: { contentType: 'image/jpeg' } };
const PHOTO_MIGRATE_BATCH = 10; // 管理ページで1回に移す枚数（1回の呼び出しで使える回数の上限に余裕をもたせる）

async function putPhoto(env, entryId, bytes) {
  if (env.PHOTOS) await env.PHOTOS.put(photoKey(entryId), bytes, PHOTO_META);
  else await env.PUBLIC.put(photoKey(entryId), bytes);
}

async function getPhoto(env, entryId) {
  if (env.PHOTOS) {
    const object = await env.PHOTOS.get(photoKey(entryId));
    if (object) return object.arrayBuffer();
  }
  const old = await env.PUBLIC.get(photoKey(entryId), 'arrayBuffer');
  // KV にしかない写真は、見に来たついでに R2 へ写す（次からは R2 から読む）
  if (old && env.PHOTOS) await env.PHOTOS.put(photoKey(entryId), old, PHOTO_META).catch(() => {});
  return old;
}

// 運営者に Discord で知らせる。kind ごとに windowMs の間で1回だけ送る（2回目からは管理ページで見てもらう）
async function notifyAdmin(env, kind, text, windowMs = NOTIFY_WINDOW_MS) {
  const hook = String(env.DISCORD_WEBHOOK_URL || '');
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(hook)) return; // 設定がなければ何もしない
  try {
    const bucket = Math.floor(Date.now() / windowMs);
    const count = await env.DB.prepare(
      `INSERT INTO counters (key, count, expires) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count`,
    ).bind(`notify:${kind}:${bucket}`, Date.now() + windowMs * 2).first('count');
    if (count !== 1) return;
    const page = env.ADMIN_PAGE_URL || DEFAULT_ADMIN_PAGE;
    const send = fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // allowed_mentions を空にして、@everyone などで全員を呼び出さないようにする
      body: JSON.stringify({ username: '車図鑑', content: `${text}\n管理ページ：${page}`, allowed_mentions: { parse: [] } }),
    }).catch(() => {});
    if (env.ctx && env.ctx.waitUntil) env.ctx.waitUntil(send); // 返事を待たせずに、裏で送る
    else await send;
  } catch { /* 知らせが送れなくても、本来の仕事は続ける */ }
}

// ----- 写真の合計の大きさ（自動ストップ用）-----
// 毎回すべての記録を足し算すると、データベースの読み出しが多くなるので、合計を counters 表に1つだけ持っておく
const photoLimit = (env) => (env.PHOTOS ? PHOTO_LIMIT_R2 : PHOTO_LIMIT_KV);
const PHOTO_SIZE_SQL = `CASE WHEN photo_bytes > 0 THEN photo_bytes ELSE ${PHOTO_ESTIMATE_BYTES} END`;
const FAR_FUTURE = 32503680000000; // counters 表の「期限」。合計は消えないように、ずっと先にしておく

// 合計を数え直す（初めてのときと、管理ページの「数え直す」）
async function recountPhotos(env) {
  const total = await env.DB.prepare(`SELECT COALESCE(SUM(${PHOTO_SIZE_SQL}), 0) AS n FROM entries WHERE has_photo = 1`).first('n');
  await env.DB.prepare('INSERT INTO counters (key, count, expires) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET count = excluded.count')
    .bind(PHOTO_TOTAL_KEY, total, FAR_FUTURE).run();
  return total;
}
async function photoTotal(env) {
  const row = await env.DB.prepare('SELECT count FROM counters WHERE key = ?').bind(PHOTO_TOTAL_KEY).first();
  return row ? row.count : recountPhotos(env);
}
async function addPhotoTotal(env, delta) {
  if (!delta) return;
  await photoTotal(env); // まだ合計がなければ、先に数える
  await env.DB.prepare('UPDATE counters SET count = MAX(0, count + ?) WHERE key = ?').bind(delta, PHOTO_TOTAL_KEY).run();
}
// これ以上は1枚も入らないくらい合計が大きいか
async function photosPaused(env) {
  return (await photoTotal(env)) + MAX_PHOTO_BYTES > photoLimit(env);
}

// ----- プロフィールのアイコン -----
// 写真と同じ置き場所（R2、なければ KV）に「avatar:利用者ID」で置く。小さいので、写真の合計（自動ストップ）には数えない
const avatarKey = (uid) => `avatar:${uid}`;
async function putAvatar(env, uid, bytes) {
  if (env.PHOTOS) await env.PHOTOS.put(avatarKey(uid), bytes, PHOTO_META);
  else await env.PUBLIC.put(avatarKey(uid), bytes);
}
async function getAvatar(env, uid) {
  if (env.PHOTOS) {
    const object = await env.PHOTOS.get(avatarKey(uid));
    if (object) return object.arrayBuffer();
  }
  return env.PUBLIC.get(avatarKey(uid), 'arrayBuffer');
}
async function deleteAvatar(env, uid) {
  if (env.PHOTOS) await env.PHOTOS.delete(avatarKey(uid));
  await env.PUBLIC.delete(avatarKey(uid));
}

// 消すときは、両方から消す（KV に古い写しが残らないように）
async function deletePhoto(env, entryId) {
  if (env.PHOTOS) await env.PHOTOS.delete(photoKey(entryId));
  await env.PUBLIC.delete(photoKey(entryId));
}

// ----- データベースの表（なければ自動で作る）-----
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     uid TEXT PRIMARY KEY, public_id TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL, banned INTEGER NOT NULL DEFAULT 0, name_hidden INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS entries (
     id TEXT PRIMARY KEY, uid TEXT NOT NULL, data TEXT NOT NULL, spec TEXT,
     maker TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', model_code TEXT NOT NULL DEFAULT '',
     period TEXT NOT NULL DEFAULT '不明', years TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, has_photo INTEGER NOT NULL DEFAULT 0,
     is_public INTEGER NOT NULL DEFAULT 0, prefecture TEXT NOT NULL DEFAULT '', public_memo TEXT NOT NULL DEFAULT '',
     publish_at INTEGER, hidden INTEGER NOT NULL DEFAULT 0,
     model_key TEXT NOT NULL DEFAULT '', search_text TEXT NOT NULL DEFAULT '')`,
  'CREATE INDEX IF NOT EXISTS entries_uid ON entries(uid)',
  'CREATE INDEX IF NOT EXISTS entries_feed ON entries(is_public, hidden, publish_at)',
  `CREATE TABLE IF NOT EXISTS reports (
     entry_id TEXT PRIMARY KEY, reasons TEXT NOT NULL, reporters TEXT NOT NULL, comments TEXT NOT NULL,
     first_at INTEGER NOT NULL, last_at INTEGER NOT NULL)`,
  // アプリで起きたエラー（同じエラーは1行にまとめて回数を数える）
  `CREATE TABLE IF NOT EXISTS errors (
     sig TEXT PRIMARY KEY, message TEXT NOT NULL, place TEXT NOT NULL, screen TEXT NOT NULL, version TEXT NOT NULL,
     ua TEXT NOT NULL, count INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS contacts (
     id TEXT PRIMARY KEY, message TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', uid TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  // いいね！（1人が1つの投稿に1回だけ。誰が押したかは本人以外には見せず、数だけを公開する）
  `CREATE TABLE IF NOT EXISTS likes (
     entry_id TEXT NOT NULL, uid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (entry_id, uid))`,
  'CREATE INDEX IF NOT EXISTS likes_uid ON likes(uid)',
  // ブロック（uid の人が blocked_uid の人をブロックした）
  `CREATE TABLE IF NOT EXISTS blocks (
     uid TEXT NOT NULL, blocked_uid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, blocked_uid))`,
  'CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks(blocked_uid)',
  // フォロー（uid の人が followed_uid の人をフォローしている。v0.32〜）
  `CREATE TABLE IF NOT EXISTS follows (
     uid TEXT NOT NULL, followed_uid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, followed_uid))`,
  'CREATE INDEX IF NOT EXISTS follows_followed ON follows(followed_uid)',
  // 共有の図鑑ページ（v0.34〜）。id は「メーカー|型式|車名」の見分け用の名前。source は ai（AIが作った）か seed（運営が調べて取り込んだ）
  `CREATE TABLE IF NOT EXISTS specs (
     id TEXT PRIMARY KEY, maker_key TEXT NOT NULL, code TEXT NOT NULL, name_key TEXT NOT NULL,
     maker TEXT NOT NULL, name TEXT NOT NULL, model_code TEXT NOT NULL, data TEXT NOT NULL,
     source TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     hits INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS specs_lookup ON specs(maker_key, code)',
  `CREATE TABLE IF NOT EXISTS spec_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, spec_id TEXT NOT NULL, comment TEXT NOT NULL, at INTEGER NOT NULL)`,
  // AIの使用量（日ごと・種類ごと・モデルごと）
  `CREATE TABLE IF NOT EXISTS usage_daily (
     day TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
     input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind, model))`,
  // アカウントの通報（投稿の通報 reports と同じ形）
  `CREATE TABLE IF NOT EXISTS user_reports (
     public_id TEXT PRIMARY KEY, reasons TEXT NOT NULL, reporters TEXT NOT NULL, comments TEXT NOT NULL,
     first_at INTEGER NOT NULL, last_at INTEGER NOT NULL)`,
];
// v0.20 で足した列（前からあるデータベースには「列を足す」命令を送る。すでにあればエラーになるので無視する）
const ADDED_COLUMNS = [
  "ALTER TABLE entries ADD COLUMN model_key TEXT NOT NULL DEFAULT ''",   // 車種の見分け用の名前（「同じ車種を公開している人」に使う）
  "ALTER TABLE entries ADD COLUMN search_text TEXT NOT NULL DEFAULT ''", // 検索用の文字
  'ALTER TABLE users ADD COLUMN name_hidden INTEGER NOT NULL DEFAULT 0',  // ニックネームを確認中で隠している（v0.22〜）
  'ALTER TABLE entries ADD COLUMN photo_bytes INTEGER NOT NULL DEFAULT 0', // 写真の大きさ（v0.24〜。0 は記録していない前の写真）
  "ALTER TABLE contacts ADD COLUMN kind TEXT NOT NULL DEFAULT ''",          // 意見の種類（v0.29〜。空ならふつうのお問い合わせ）
  "ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''",              // 自己紹介（v0.30〜）
  "ALTER TABLE users ADD COLUMN showcase TEXT NOT NULL DEFAULT '[]'",       // プロフィールに飾る実績の id（v0.30〜。最大3つ）
  'ALTER TABLE users ADD COLUMN avatar_at INTEGER NOT NULL DEFAULT 0',      // アイコンを変えた時刻（v0.30〜。0 はアイコンなし）
  "ALTER TABLE entries ADD COLUMN caption TEXT NOT NULL DEFAULT ''",         // 公開するときの「ひとこと」（v0.31〜）
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  for (const sql of ADDED_COLUMNS) {
    try { await env.DB.prepare(sql).run(); } catch (error) {
      if (!/duplicate column/i.test(String(error?.message || error))) throw error;
    }
  }
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS entries_model ON entries(model_key)').run();
  // 前からある記録に、見分け用の名前と検索用の文字を入れる（1回目だけ。多いときは次の呼び出しで続きをする）
  const { results } = await env.DB.prepare("SELECT id, data FROM entries WHERE model_key = '' LIMIT 500").all();
  if (results.length > 0) {
    await env.DB.batch(results.map((row) => {
      const data = cleanEntryData(JSON.parse(row.data || '{}'));
      return env.DB.prepare('UPDATE entries SET model_key = ?, search_text = ? WHERE id = ?')
        .bind(modelKeyOf(data), searchTextOf(data), row.id);
    }));
    if (results.length === 500) return; // まだ残りがある：schemaReady にしないで、次の呼び出しで続ける
  }
  schemaReady = true;
}

// ----- 車種の見分け用の名前（アプリの app.js の groupKey と同じ作り方。片方を変えたら、もう片方も変える）-----
const MAKER_ALIASES = [
  ['トヨタ', ['toyota', 'トヨタ自動車']], ['日産', ['nissan', '日産自動車', 'ニッサン']],
  ['ホンダ', ['honda', '本田', '本田技研', '本田技研工業']], ['マツダ', ['mazda', '東洋工業']],
  ['三菱', ['mitsubishi', '三菱自動車', '三菱自動車工業', 'ミツビシ']], ['スバル', ['subaru', '富士重工', '富士重工業']],
  ['スズキ', ['suzuki']], ['ダイハツ', ['daihatsu', 'ダイハツ工業']], ['レクサス', ['lexus']],
  ['いすゞ', ['isuzu', 'いすず', 'イスズ']], ['光岡', ['mitsuoka', '光岡自動車']],
];
function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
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
function stripMaker(maker, name) {
  const m = String(maker || '').trim();
  const n = String(name || '').trim();
  if (m && n.startsWith(m)) return n.slice(m.length).trim() || n;
  return n;
}
// 例：「マツダ」「RX-7」→「マツダ|rx7」。レプリカ・仕様車は本物と分けて数えるので「|replica」を付ける
function modelKeyOf(data) {
  const key = `${normalizeMaker(data.maker)}|${normalizeText(stripMaker(data.maker, data.name))}`;
  return data.kind === 'replica' ? `${key}|replica` : key;
}
// 検索用の文字：メーカー＋車名＋型式（＋レプリカならベース車）。すべて表記ゆれをそろえた形
function searchTextOf(data) {
  const parts = [normalizeMaker(data.maker), normalizeText(stripMaker(data.maker, data.name)), normalizeText(data.model_code)];
  if (data.kind === 'replica') parts.push('レプリカ', normalizeText(data.base));
  return parts.join(' ');
}

// 必要な設定がそろっているか確かめる（足りなければエラーの答えを返す）
function missingSetup(env, cors, needAuth) {
  if (!env.DB) return json({ error: 'サーバーにデータベース（DB）が設定されていません' }, 500, cors);
  if (!env.PUBLIC) return json({ error: 'サーバーに写真の保存場所（PUBLIC）が設定されていません' }, 500, cors);
  if (needAuth && !env.FIREBASE_PROJECT_ID) return json({ error: 'サーバーに FIREBASE_PROJECT_ID が設定されていません' }, 500, cors);
  return null;
}

// ===== ログインしている人の確認（Firebase の IDトークンを確かめる）=====

// Authorization: Bearer トークン を確かめて、ログインしている人の情報を返す。だめなら { error } を返す
async function requireUser(request, env, cors) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return { error: json({ error: 'ログインしてください' }, 401, cors) };
  let claims;
  try {
    claims = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
  } catch {
    return { error: json({ error: 'ログインの期限が切れたか、確認できませんでした。もう一度ログインしてください' }, 401, cors) };
  }
  if (!claims.email_verified) {
    return { error: json({ error: 'メールアドレスの確認が済んでいません。届いたメールのリンクを押してください' }, 403, cors) };
  }
  return { uid: claims.sub, email: claims.email || '' };
}

// Firebase の公開鍵（署名を確かめるための鍵）を、期限が来るまで覚えておく
let firebaseKeys = { keys: {}, expires: 0 };
async function loadFirebaseKeys(force) {
  if (!force && Date.now() < firebaseKeys.expires) return firebaseKeys.keys;
  const response = await fetch(FIREBASE_CERTS_URL);
  if (!response.ok) throw new Error('鍵を取得できませんでした');
  const certs = await response.json();
  const maxAge = Number((/max-age=(\d+)/.exec(response.headers.get('Cache-Control') || '') || [])[1]) || 3600;
  const keys = {};
  for (const [kid, pem] of Object.entries(certs)) {
    const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    keys[kid] = await crypto.subtle.importKey('spki', spkiFromCertificate(der),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  firebaseKeys = { keys, expires: Date.now() + maxAge * 1000 };
  return keys;
}

// IDトークン（JWT）の中身と署名を、Firebase の説明どおりに確かめる
async function verifyFirebaseToken(token, projectId) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('形がおかしい');
  const header = JSON.parse(base64UrlToText(parts[0]));
  const claims = JSON.parse(base64UrlToText(parts[1]));
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('アルゴリズムが違う');
  if (!(claims.exp > now)) throw new Error('期限切れ');
  if (!(claims.iat <= now + 60)) throw new Error('発行時刻が未来');
  if (!(claims.auth_time <= now + 60)) throw new Error('認証時刻が未来');
  if (claims.aud !== projectId) throw new Error('別のアプリ用');
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('発行元が違う');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw new Error('利用者IDがない');

  let keys = await loadFirebaseKeys(false);
  if (!keys[header.kid]) keys = await loadFirebaseKeys(true); // 鍵が新しくなっていたら取り直す
  const key = keys[header.kid];
  if (!key) throw new Error('鍵が見つからない');
  const signature = base64UrlToBytes(parts[2]);
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
  if (!ok) throw new Error('署名が合わない');
  return claims;
}

// 証明書（X.509）の中から、公開鍵の部分（SubjectPublicKeyInfo）を取り出す
// 証明書は「型・長さ・中身」が入れ子になった形（ASN.1 DER）なので、順番にたどる
function spkiFromCertificate(der) {
  const read = (pos) => {
    let length = der[pos + 1];
    let headerSize = 2;
    if (length & 0x80) {
      const n = length & 0x7f;
      length = 0;
      for (let i = 0; i < n; i++) length = (length * 256) + der[pos + 2 + i];
      headerSize = 2 + n;
    }
    return { tag: der[pos], start: pos, inner: pos + headerSize, end: pos + headerSize + length };
  };
  const certificate = read(0);
  const tbs = read(certificate.inner);
  let pos = tbs.inner;
  if (read(pos).tag === 0xa0) pos = read(pos).end;      // version（あれば飛ばす）
  for (let i = 0; i < 5; i++) pos = read(pos).end;       // 番号・署名方式・発行者・有効期間・持ち主 を飛ばす
  const spki = read(pos);
  return der.slice(spki.start, spki.end);
}

function base64UrlToBytes(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
function base64UrlToText(text) {
  return new TextDecoder().decode(base64UrlToBytes(text));
}

// ===== 自分のアカウントと図鑑（ログインが必要）=====

// ニックネームとして使えるか確かめる。だめなら理由の文、よければ null（アプリの app.js にも同じ確認がある）
function nicknameProblem(name) {
  const lower = String(name || '').normalize('NFKC').toLowerCase();
  const flat = lower.replace(/[\s・._\-]/g, ''); // 「死 ね」「0 9 0」のように間をあけてもすり抜けないように
  if (!flat) return 'ニックネームを入れてください';
  if ((flat.match(/[0-9]/g) || []).length >= 10) return '電話番号のような長い数字は使えません';
  if (/@|https?:|www\.|\.(com|jp|net|org|io)\b/.test(lower)) return 'メールアドレスやURLは使えません';
  const ng = NG_NICKNAME_WORDS.some((word) => flat.includes(word.normalize('NFKC').toLowerCase()))
    || /^admin|admin$/.test(flat); // 「admin」は前後に付くときだけ（「badminton」は使える）
  if (ng) return 'そのニックネームは使えません（悪口や、運営者と間違えやすい言葉は使えません）';
  return null;
}

// 自己紹介として使えるか（空でもよい）。ニックネームと同じく、連絡先・URL・悪口を入れられないようにする
// 年式などの数字はよく書くので、電話番号は「10けた以上つながった数字」だけで見る（アプリの app.js にも同じ確認がある）
function textProblem(text, label) {
  const lower = String(text || '').normalize('NFKC').toLowerCase();
  const flat = lower.replace(/[\s・._\-()（）]/g, '');
  if (!flat) return null;
  if (/[0-9]{10,}/.test(flat)) return `${label}に電話番号のような長い数字は書けません`;
  if (/@|https?:|www\.|\.(com|jp|net|org|io)\b/.test(lower)) return `${label}にメールアドレスやURLは書けません`;
  if (NG_NICKNAME_WORDS.slice(0, 8).some((word) => flat.includes(word.normalize('NFKC').toLowerCase()))) return `${label}に使えない言葉が入っています`;
  return null;
}
const bioProblem = (text) => textProblem(text, '自己紹介');
// 公開するときの「ひとこと」（v0.31〜）。1行にして、40文字で切る
const cleanCaption = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, CAPTION_MAX);
// 保存してある「飾る実績」を配列にする（壊れていても空にする）
function parseShowcase(text) {
  try {
    const list = JSON.parse(text || '[]');
    return Array.isArray(list) ? list.filter((id) => SHOWCASE_ID.test(String(id))).slice(0, MAX_SHOWCASE) : [];
  } catch { return []; }
}

// POST /me … 自分の情報（なければ作る）。{ nickname } を送ると、初めてのときの名前になる
async function handleMe(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  let user = await env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) {
    const wanted = clip(body.nickname, 20);
    const nickname = wanted && !nicknameProblem(wanted) ? wanted : DEFAULT_NICKNAME; // 使えない名前なら仮の名前にする
    user = { uid: me.uid, public_id: randomId(10), nickname, created_at: Date.now(), banned: 0 };
    await env.DB.prepare('INSERT INTO users (uid, public_id, nickname, created_at) VALUES (?, ?, ?, ?)')
      .bind(user.uid, user.public_id, user.nickname, user.created_at).run();
  }
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE uid = ?').bind(me.uid).first('n');
  return json({
    publicId: user.public_id, nickname: user.nickname, banned: !!user.banned, nameHidden: !!user.name_hidden,
    bio: user.bio || '', showcase: parseShowcase(user.showcase), avatarAt: user.avatar_at || 0,
    photosPaused: await photosPaused(env), // 写真の保存を休止しているか（アプリに知らせを出すため）
    entryCount: count, maxEntries: MAX_ENTRIES_PER_USER,
  }, 200, cors);
}

// POST /me/nickname … ニックネームを変える
async function handleNickname(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const nickname = clip(body.nickname, 20);
  const problem = nicknameProblem(nickname);
  if (problem) return json({ error: problem }, 400, cors);
  await env.DB.prepare('UPDATE users SET nickname = ? WHERE uid = ?').bind(nickname, me.uid).run();
  return json({ ok: true, nickname }, 200, cors);
}

// POST /my/profile { nickname, bio, showcase: [実績のid], avatar: JPEGのbase64 | null（消す） | なし（そのまま） }
// 飾る実績は、この端末の図鑑から数えた結果をアプリが送ってくる（サーバーでは達成を確かめられない。形だけ確かめる）
async function handleProfile(request, env, cors, me) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: '送られてきた内容が読めません' }, 400, cors);
  const nickname = clip(body.nickname, 20);
  const nickProblem = nicknameProblem(nickname);
  if (nickProblem) return json({ error: nickProblem }, 400, cors);
  const bio = String(body.bio ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, BIO_MAX);
  const bioIssue = bioProblem(bio);
  if (bioIssue) return json({ error: bioIssue }, 400, cors);
  const showcase = [...new Set((Array.isArray(body.showcase) ? body.showcase : []).map(String).filter((id) => SHOWCASE_ID.test(id)))]
    .slice(0, MAX_SHOWCASE);
  const user = await env.DB.prepare('SELECT avatar_at FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) return json({ error: 'アカウントの情報がまだありません。開き直してください' }, 404, cors);
  let avatarAt = user.avatar_at || 0;
  if (body.avatar === null) {
    await deleteAvatar(env, me.uid);
    avatarAt = 0;
  } else if (typeof body.avatar === 'string' && body.avatar) {
    const limit = await countDaily(env, `avatar:${me.uid}`, AVATAR_PER_DAY);
    if (!limit.ok) return json({ error: 'アイコンを変えられるのは1日10回までです。明日また試してください' }, 429, cors);
    let bytes;
    try { bytes = fromBase64(body.avatar.replace(/^data:image\/jpeg;base64,/, '')); } catch { bytes = null; }
    if (!bytes || bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return json({ error: 'アイコンの画像が読めません（JPEG だけ使えます）' }, 400, cors);
    if (bytes.length > MAX_AVATAR_BYTES) return json({ error: 'アイコンの画像が大きすぎます' }, 400, cors);
    await putAvatar(env, me.uid, bytes);
    avatarAt = Date.now();
  }
  await env.DB.prepare('UPDATE users SET nickname = ?, bio = ?, showcase = ?, avatar_at = ? WHERE uid = ?')
    .bind(nickname, bio, JSON.stringify(showcase), avatarAt, me.uid).run();
  return json({ ok: true, nickname, bio, showcase, avatarAt }, 200, cors);
}

// POST /my/list … 自分の図鑑の一覧（写真は含まない）
async function handleMyList(request, env, cors, me) {
  const { results } = await env.DB.prepare(
    `SELECT id, data, spec, created_at, updated_at, has_photo, is_public, prefecture, public_memo, caption, publish_at, hidden,
       (SELECT COUNT(*) FROM likes l WHERE l.entry_id = entries.id AND l.uid != entries.uid) AS likes,
       (SELECT COUNT(*) FROM likes l WHERE l.entry_id = entries.id AND l.uid = entries.uid) AS self_liked
     FROM entries WHERE uid = ? ORDER BY created_at DESC`,
  ).bind(me.uid).all();
  const entries = results.map((r) => ({
    id: r.id,
    data: JSON.parse(r.data),
    spec: parseSpec(r.spec),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    hasPhoto: !!r.has_photo,
    // likes は「ほかの人からの」いいね！の数（実績と通知に使う）。自分で押したいいね！は数えず、selfLiked で別に返す（v0.31〜）
    public: r.is_public ? {
      prefecture: r.prefecture, withMemo: !!r.public_memo, caption: r.caption || '', publishAt: r.publish_at, hidden: !!r.hidden,
      likes: r.likes, selfLiked: !!r.self_liked,
    } : null,
  }));
  return json({ entries }, 200, cors);
}

// 図鑑の1台分の文字の情報を、決まった形にそろえる（長すぎる文字は切る）
function cleanEntryData(d) {
  d = d || {};
  const ai = d.ai && typeof d.ai === 'object' ? {
    maker: clip(d.ai.maker, 40), name: clip(d.ai.name, 60), model_code: clip(d.ai.model_code, 30),
    confidence: Math.max(0, Math.min(100, Number(d.ai.confidence) || 0)),
  } : null;
  return {
    maker: clip(d.maker, 40),
    name: clip(d.name, 60),
    model_code: clip(d.model_code, 30),
    period: PERIODS.includes(d.period) ? d.period : '不明',
    years: clip(d.years, 30),
    place: clip(d.place, 60),
    memo: clip(d.memo, 300),
    method: d.method === 'ai' ? 'ai' : 'manual',
    photoSource: d.photoSource === 'camera' ? 'camera' : 'library',
    createdAt: clip(d.createdAt, 30),
    kind: KINDS.includes(d.kind) ? d.kind : 'real', // 本物／レプリカ・仕様車／わからない
    base: d.kind === 'replica' ? clip(d.base, 60) : '', // レプリカのときの元の車（ベース車）
    ai,
  };
}

// 保存した図鑑データを読む（壊れていたら「なし」にして、一覧全体が読めなくなるのを防ぐ）
function parseSpec(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// POST /my/save … 1台を保存する。id がなければ新しく作る。photo（Base64のJPEG）は新しく作るときに付ける
async function handleMySave(request, env, cors, me) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: '送られた内容が読めません' }, 400, cors);
  const user = await env.DB.prepare('SELECT banned FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) return json({ error: '先にアカウントの準備が必要です（もう一度ログインしてください）' }, 400, cors);
  const data = cleanEntryData(body.data);
  if (!data.maker || !data.name) return json({ error: 'メーカーと車名が必要です' }, 400, cors);
  // 図鑑データ（手で直した値とAIの元の値を含む）。途中で切るとJSONが壊れるので、大きすぎるときは断る
  const spec = body.spec && typeof body.spec === 'object' ? JSON.stringify(body.spec) : null;
  if (spec && spec.length > 40000) return json({ error: '図鑑データが大きすぎます' }, 413, cors);
  const now = Date.now();

  // 更新（写真はそのまま）
  if (body.id) {
    if (!ID_PATTERN.test(String(body.id))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
    const result = await env.DB.prepare(
      `UPDATE entries SET data = ?, spec = COALESCE(?, spec), maker = ?, name = ?, model_code = ?, period = ?, years = ?,
       public_memo = CASE WHEN public_memo != '' THEN ? ELSE '' END, model_key = ?, search_text = ?, updated_at = ? WHERE id = ? AND uid = ?`,
    ).bind(JSON.stringify(data), spec, data.maker, data.name, data.model_code, data.period, data.years,
      data.memo, modelKeyOf(data), searchTextOf(data), now, body.id, me.uid).run();
    if (!result.meta.changes) return json({ error: 'その記録は見つかりません（別のスマホで削除されたかもしれません）' }, 404, cors);
    return json({ id: body.id, updatedAt: now }, 200, cors);
  }

  // 新しく作る（写真が必要）
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE uid = ?').bind(me.uid).first('n');
  if (count >= MAX_ENTRIES_PER_USER) return json({ error: `保存できるのは1人${MAX_ENTRIES_PER_USER}台までです` }, 400, cors);
  const photo = typeof body.photo === 'string' ? fromBase64(body.photo) : null;
  if (!photo || photo.length === 0 || photo.length > MAX_PHOTO_BYTES) return json({ error: '写真が読めないか、大きすぎます' }, 413, cors);
  if (!(photo[0] === 0xff && photo[1] === 0xd8)) return json({ error: 'JPEGの写真ではありません' }, 415, cors);
  // 写真の合計が上限を超えるなら、保存しない（1日の回数は使わせない）
  if ((await photoTotal(env)) + photo.length > photoLimit(env)) {
    await notifyAdmin(env, 'storage', '📦 写真の保存を休止しています（保存できる量の上限に達しました）。管理ページで写真の合計を確かめてください。', 24 * 60 * 60 * 1000);
    return json({ error: PHOTO_PAUSED_MESSAGE, code: 'storage_full' }, 507, cors);
  }
  const limit = await countDaily(env, `upload:${me.uid}`, UPLOAD_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);

  const id = randomId(14);
  await putPhoto(env, id, photo);
  await env.DB.prepare(
    `INSERT INTO entries (id, uid, data, spec, maker, name, model_code, period, years, created_at, updated_at, has_photo, model_key, search_text, photo_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).bind(id, me.uid, JSON.stringify(data), spec, data.maker, data.name, data.model_code, data.period, data.years, now, now,
    modelKeyOf(data), searchTextOf(data), photo.length).run();
  await addPhotoTotal(env, photo.length);
  return json({ id, updatedAt: now }, 200, cors);
}

// POST /my/photo … 自分の写真を受け取る（別のスマホに図鑑を戻すとき）
async function handleMyPhoto(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const owned = ID_PATTERN.test(String(body.id || ''))
    && await env.DB.prepare('SELECT 1 AS ok FROM entries WHERE id = ? AND uid = ?').bind(body.id, me.uid).first('ok');
  if (!owned) return json({ error: '写真が見つかりません' }, 404, cors);
  const photo = await getPhoto(env, body.id);
  if (!photo) return json({ error: '写真が見つかりません' }, 404, cors);
  return new Response(photo, { headers: { ...cors, 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
}

// POST /my/delete … 1台を削除する（公開していれば公開も消える）
async function handleMyDelete(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  if (!ID_PATTERN.test(String(body.id || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const size = await env.DB.prepare(`SELECT ${PHOTO_SIZE_SQL} AS n FROM entries WHERE id = ? AND uid = ? AND has_photo = 1`)
    .bind(body.id, me.uid).first('n');
  const result = await env.DB.prepare('DELETE FROM entries WHERE id = ? AND uid = ?').bind(body.id, me.uid).run();
  if (result.meta.changes) {
    await deletePhoto(env, body.id);
    await addPhotoTotal(env, -(size || 0));
    await env.DB.prepare('DELETE FROM reports WHERE entry_id = ?').bind(body.id).run();
    await env.DB.prepare('DELETE FROM likes WHERE entry_id = ?').bind(body.id).run();
  }
  return json({ ok: true }, 200, cors);
}

// 送られた「公開するまでの時間」を、選べる値に直す（変な値なら24時間）
function publishDelayMs(hours) {
  const h = Number(hours);
  return (PUBLISH_DELAY_HOURS.includes(h) ? h : DEFAULT_PUBLISH_DELAY_HOURS) * 60 * 60 * 1000;
}

// POST /my/publish … 公開する { id, prefecture, withMemo, delayHours, caption（ひとこと。v0.31〜） }
async function handleMyPublish(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  if (!ID_PATTERN.test(String(body.id || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const user = await env.DB.prepare('SELECT banned FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) return json({ error: '先にアカウントの準備が必要です' }, 400, cors);
  if (user.banned) return json({ error: 'このアカウントは公開が停止されています' }, 403, cors);
  const row = await env.DB.prepare('SELECT data, is_public, publish_at FROM entries WHERE id = ? AND uid = ?').bind(body.id, me.uid).first();
  if (!row) return json({ error: 'その記録は見つかりません' }, 404, cors);
  if (!row.is_public) {
    const limit = await countDaily(env, `publish:${me.uid}`, PUBLISH_PER_DAY);
    if (!limit.ok) return json({ error: limit.message }, 429, cors);
  }
  const prefecture = PREFECTURES.includes(body.prefecture) ? body.prefecture : '';
  const memo = body.withMemo ? JSON.parse(row.data).memo || '' : '';
  const caption = cleanCaption(body.caption);
  const captionIssue = textProblem(caption, 'ひとこと');
  if (captionIssue) return json({ error: captionIssue }, 400, cors);
  // すでに公開していれば、表示される時刻はそのまま（時間を変えるときは /my/reschedule）
  const publishAt = row.is_public && row.publish_at ? row.publish_at : Date.now() + publishDelayMs(body.delayHours);
  await env.DB.prepare('UPDATE entries SET is_public = 1, prefecture = ?, public_memo = ?, caption = ?, publish_at = ? WHERE id = ? AND uid = ?')
    .bind(prefecture, memo, caption, publishAt, body.id, me.uid).run();
  return json({ ok: true, publishAt, caption }, 200, cors);
}

// POST /my/caption … 公開した車の「ひとこと」を書き直す { id, caption }（空にすると消える）
async function handleMyCaption(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  if (!ID_PATTERN.test(String(body.id || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const row = await env.DB.prepare('SELECT is_public FROM entries WHERE id = ? AND uid = ?').bind(body.id, me.uid).first();
  if (!row || !row.is_public) return json({ error: 'この記録は公開していません' }, 404, cors);
  const caption = cleanCaption(body.caption);
  const captionIssue = textProblem(caption, 'ひとこと');
  if (captionIssue) return json({ error: captionIssue }, 400, cors);
  await env.DB.prepare('UPDATE entries SET caption = ? WHERE id = ? AND uid = ?').bind(caption, body.id, me.uid).run();
  return json({ ok: true, caption }, 200, cors);
}

// POST /my/reschedule … まだ表示されていない公開の時間を変える { id, delayHours }（今から○時間後にする）
async function handleMyReschedule(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  if (!ID_PATTERN.test(String(body.id || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  const row = await env.DB.prepare('SELECT is_public, publish_at, hidden FROM entries WHERE id = ? AND uid = ?').bind(body.id, me.uid).first();
  if (!row || !row.is_public) return json({ error: 'この記録は公開していません' }, 404, cors);
  const now = Date.now();
  if (row.publish_at <= now) return json({ error: 'もう表示されているので、時間は変えられません' }, 409, cors);
  const publishAt = now + publishDelayMs(body.delayHours);
  await env.DB.prepare('UPDATE entries SET publish_at = ? WHERE id = ? AND uid = ?').bind(publishAt, body.id, me.uid).run();
  return json({ ok: true, publishAt }, 200, cors);
}

// POST /my/like … いいね！を付ける・取り消す { id, like: true / false }。答えは { liked, likes（数。自分のいいね！も入る） }
// 見られる投稿だけに押せる。自分の投稿には押せない
async function handleMyLike(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!ID_PATTERN.test(id)) return json({ error: '投稿の番号がおかしいです' }, 400, cors);
  const row = await env.DB.prepare(`SELECT e.uid FROM entries e JOIN users u ON u.uid = e.uid WHERE e.id = ? AND ${VISIBLE}`)
    .bind(id, Date.now()).first();
  if (!row) return json({ error: 'この投稿は見られなくなりました' }, 404, cors);
  // 自分の投稿にも押せる（v0.31〜）。ただし、自分のいいね！は実績・通知の数に入れない（/my/list の likes を見る）
  const blocked = await env.DB.prepare('SELECT 1 AS b FROM blocks WHERE uid = ? AND blocked_uid = ?').bind(row.uid, me.uid).first('b');
  if (blocked) return json({ error: 'この投稿にはいいね！できません' }, 403, cors);
  const user = await env.DB.prepare('SELECT banned FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) return json({ error: '先にアカウントの準備が必要です' }, 400, cors);
  if (user.banned) return json({ error: 'このアカウントは利用が停止されています' }, 403, cors);
  const limit = await countDaily(env, `like:${me.uid}`, LIKE_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);
  if (body.like === false) {
    await env.DB.prepare('DELETE FROM likes WHERE entry_id = ? AND uid = ?').bind(id, me.uid).run();
  } else {
    await env.DB.prepare('INSERT OR IGNORE INTO likes (entry_id, uid, at) VALUES (?, ?, ?)').bind(id, me.uid, Date.now()).run();
  }
  const likes = await env.DB.prepare('SELECT COUNT(*) AS n FROM likes WHERE entry_id = ?').bind(id).first('n');
  return json({ liked: body.like !== false, likes }, 200, cors);
}

// POST /my/liked { ids: [...] } … このうち、自分がいいね！した投稿の番号（ハートを塗った形で出すため）
async function handleMyLiked(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter((id) => ID_PATTERN.test(id)))].slice(0, 90);
  if (ids.length === 0) return json({ liked: [] }, 200, cors);
  const { results } = await env.DB.prepare(
    `SELECT entry_id FROM likes WHERE uid = ? AND entry_id IN (${ids.map(() => '?').join(',')})`,
  ).bind(me.uid, ...ids).all();
  return json({ liked: results.map((r) => r.entry_id) }, 200, cors);
}

// POST /my/block … ブロックする・やめる { publicId, block: true / false }
// ブロックすると：相手の投稿があなたの画面に出なくなる（アプリ側で隠す）、相手はあなたの投稿にいいね！できなくなる、
// 相手がこれまでにあなたの投稿に付けたいいね！は消える。相手に知らせることはしない
async function handleMyBlock(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const publicId = String(body.publicId || '');
  if (!ID_PATTERN.test(publicId)) return json({ error: 'アカウントの番号がおかしいです' }, 400, cors);
  const target = await env.DB.prepare('SELECT uid FROM users WHERE public_id = ?').bind(publicId).first();
  if (!target) return json({ error: 'そのアカウントは見つかりません' }, 404, cors);
  if (target.uid === me.uid) return json({ error: '自分はブロックできません' }, 400, cors);
  if (body.block === false) {
    await env.DB.prepare('DELETE FROM blocks WHERE uid = ? AND blocked_uid = ?').bind(me.uid, target.uid).run();
    return json({ ok: true, blocked: false }, 200, cors);
  }
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM blocks WHERE uid = ?').bind(me.uid).first('n');
  if (count >= MAX_BLOCKS) return json({ error: `ブロックできるのは${MAX_BLOCKS}人までです` }, 400, cors);
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO blocks (uid, blocked_uid, at) VALUES (?, ?, ?)').bind(me.uid, target.uid, Date.now()),
    env.DB.prepare('DELETE FROM likes WHERE uid = ? AND entry_id IN (SELECT id FROM entries WHERE uid = ?)').bind(target.uid, me.uid),
    // フォローも、おたがいに外す（v0.32〜）
    env.DB.prepare('DELETE FROM follows WHERE (uid = ? AND followed_uid = ?) OR (uid = ? AND followed_uid = ?)')
      .bind(me.uid, target.uid, target.uid, me.uid),
  ]);
  return json({ ok: true, blocked: true }, 200, cors);
}

// POST /my/follow … フォローする・やめる { publicId, follow: true / false }。答えは { following, followers（相手のフォロワーの数） }
// 相手にブロックされているときはフォローできない（相手に知らせることはしない）
async function handleMyFollow(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const publicId = String(body.publicId || '');
  if (!ID_PATTERN.test(publicId)) return json({ error: 'アカウントの番号がおかしいです' }, 400, cors);
  const target = await env.DB.prepare('SELECT uid, banned FROM users WHERE public_id = ?').bind(publicId).first();
  if (!target || target.banned) return json({ error: 'そのアカウントは見つかりません' }, 404, cors);
  if (target.uid === me.uid) return json({ error: '自分はフォローできません' }, 400, cors);
  const user = await env.DB.prepare('SELECT banned FROM users WHERE uid = ?').bind(me.uid).first();
  if (!user) return json({ error: '先にアカウントの準備が必要です' }, 400, cors);
  if (user.banned) return json({ error: 'このアカウントは利用が停止されています' }, 403, cors);
  const limit = await countDaily(env, `follow:${me.uid}`, FOLLOW_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);
  if (body.follow === false) {
    await env.DB.prepare('DELETE FROM follows WHERE uid = ? AND followed_uid = ?').bind(me.uid, target.uid).run();
  } else {
    const blocked = await env.DB.prepare('SELECT 1 AS b FROM blocks WHERE uid = ? AND blocked_uid = ?').bind(target.uid, me.uid).first('b');
    if (blocked) return json({ error: 'このアカウントはフォローできません' }, 403, cors);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE uid = ?').bind(me.uid).first('n');
    if (count >= MAX_FOLLOWS) return json({ error: `フォローできるのは${MAX_FOLLOWS}人までです` }, 400, cors);
    await env.DB.prepare('INSERT OR IGNORE INTO follows (uid, followed_uid, at) VALUES (?, ?, ?)').bind(me.uid, target.uid, Date.now()).run();
  }
  const followers = await env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE followed_uid = ?').bind(target.uid).first('n');
  return json({ following: body.follow !== false, followers }, 200, cors);
}

// POST /my/following … 自分がフォローしている人の一覧（新しくフォローした人が上）
async function handleMyFollowing(request, env, cors, me) {
  const { results } = await env.DB.prepare(
    `SELECT u.public_id AS publicId, ${PUBLIC_NICKNAME} AS nickname, ${PUBLIC_AVATAR} AS avatarAt, f.at
     FROM follows f JOIN users u ON u.uid = f.followed_uid WHERE f.uid = ? AND u.banned = 0 ORDER BY f.at DESC`,
  ).bind(me.uid).all();
  return json({ following: results }, 200, cors);
}

// POST /my/feed-following { before } … フォロー中の人の投稿（新しい順。形は /feed と同じ）
async function handleMyFollowFeed(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  const [beforeAt, beforeId] = String(body.before || '').split('_');
  const now = Date.now();
  const cursor = Number(beforeAt) > 0 && ID_PATTERN.test(beforeId || '');
  const sql = `SELECT ${PUBLIC_COLUMNS} FROM entries e JOIN users u ON u.uid = e.uid
    WHERE ${VISIBLE} AND e.uid IN (SELECT followed_uid FROM follows WHERE uid = ?)
    ${cursor ? 'AND (e.publish_at < ? OR (e.publish_at = ? AND e.id < ?))' : ''}
    ORDER BY e.publish_at DESC, e.id DESC LIMIT ?`;
  const params = cursor ? [now, me.uid, Number(beforeAt), Number(beforeAt), beforeId, FEED_PAGE + 1] : [now, me.uid, FEED_PAGE + 1];
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  const items = results.slice(0, FEED_PAGE);
  const last = items[items.length - 1];
  const next = results.length > FEED_PAGE ? `${last.publishAt}_${last.id}` : null;
  return json({ items, next }, 200, cors);
}

// POST /my/blocks … 自分がブロックしている人の一覧
async function handleMyBlocks(request, env, cors, me) {
  const { results } = await env.DB.prepare(
    `SELECT u.public_id AS publicId, ${PUBLIC_NICKNAME} AS nickname, b.at FROM blocks b JOIN users u ON u.uid = b.blocked_uid
     WHERE b.uid = ? ORDER BY b.at DESC`,
  ).bind(me.uid).all();
  return json({ blocks: results }, 200, cors);
}

// POST /my/unpublish … 公開をやめる { id }
async function handleMyUnpublish(request, env, cors, me) {
  const body = await request.json().catch(() => ({}));
  if (!ID_PATTERN.test(String(body.id || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  await env.DB.prepare(`UPDATE entries SET is_public = 0, prefecture = '', public_memo = '', caption = '', publish_at = NULL, hidden = 0 WHERE id = ? AND uid = ?`)
    .bind(body.id, me.uid).run();
  await env.DB.prepare('DELETE FROM reports WHERE entry_id = ?').bind(body.id).run();
  return json({ ok: true }, 200, cors);
}

// POST /my/delete-account … アカウントのデータを全部消す（写真・図鑑・利用者情報）
// Firebase 側のアカウント（メールとパスワード）は、アプリがこのあと消す
async function handleDeleteAccount(request, env, cors, me) {
  await deleteAllOf(env, me.uid);
  await deleteAvatar(env, me.uid);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM blocks WHERE uid = ? OR blocked_uid = ?').bind(me.uid, me.uid),
    env.DB.prepare('DELETE FROM user_reports WHERE public_id = (SELECT public_id FROM users WHERE uid = ?)').bind(me.uid),
    env.DB.prepare('DELETE FROM users WHERE uid = ?').bind(me.uid),
  ]);
  return json({ ok: true }, 200, cors);
}

// その人の図鑑（写真・記録・通報）を全部消す
async function deleteAllOf(env, uid) {
  const { results } = await env.DB.prepare('SELECT id FROM entries WHERE uid = ?').bind(uid).all();
  for (const { id } of results) await deletePhoto(env, id);
  const size = await env.DB.prepare(`SELECT COALESCE(SUM(${PHOTO_SIZE_SQL}), 0) AS n FROM entries WHERE uid = ? AND has_photo = 1`)
    .bind(uid).first('n');
  await addPhotoTotal(env, -size);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reports WHERE entry_id IN (SELECT id FROM entries WHERE uid = ?)').bind(uid),
    env.DB.prepare('DELETE FROM likes WHERE entry_id IN (SELECT id FROM entries WHERE uid = ?)').bind(uid),
    env.DB.prepare('DELETE FROM likes WHERE uid = ?').bind(uid), // その人が押したいいね！も消す
    env.DB.prepare('DELETE FROM follows WHERE uid = ? OR followed_uid = ?').bind(uid, uid), // フォロー・フォロワー
    env.DB.prepare('DELETE FROM entries WHERE uid = ?').bind(uid),
  ]);
}

// ===== 誰でも見られるもの =====
// 「見られる投稿」の条件：公開中・非表示でない・公開時刻を過ぎた・持ち主が利用停止でない
const VISIBLE = 'e.is_public = 1 AND e.hidden = 0 AND e.publish_at <= ? AND u.banned = 0';
// ニックネームが通報されて確認中なら、ほかの人には「（確認中のアカウント）」と見せる
const PUBLIC_NICKNAME = `CASE WHEN u.name_hidden = 1 THEN '${HIDDEN_NICKNAME}' ELSE u.nickname END`;
// アイコンも、確認中のあいだは見せない（0 は「アイコンなし」）
const PUBLIC_AVATAR = 'CASE WHEN u.name_hidden = 1 THEN 0 ELSE u.avatar_at END';
const PUBLIC_COLUMNS = `e.id, e.maker, e.name, e.model_code, e.period, e.years, e.prefecture, e.public_memo AS memo, e.caption,
  e.publish_at AS publishAt, u.public_id AS publicId, ${PUBLIC_NICKNAME} AS nickname, ${PUBLIC_AVATAR} AS avatarAt, e.model_key AS modelKey,
  json_extract(e.data, '$.kind') AS kind, json_extract(e.data, '$.base') AS base,
  (SELECT COUNT(*) FROM likes l WHERE l.entry_id = e.id) AS likes`;
const publicHeaders = { 'Access-Control-Allow-Origin': '*' };

// GET /feed?before=時刻_番号 … みんなの投稿（新しい順）
async function handleFeed(url, env) {
  const [beforeAt, beforeId] = String(url.searchParams.get('before') || '').split('_');
  const now = Date.now();
  const cursor = Number(beforeAt) > 0 && ID_PATTERN.test(beforeId || '');
  const sql = `SELECT ${PUBLIC_COLUMNS} FROM entries e JOIN users u ON u.uid = e.uid WHERE ${VISIBLE}
    ${cursor ? 'AND (e.publish_at < ? OR (e.publish_at = ? AND e.id < ?))' : ''}
    ORDER BY e.publish_at DESC, e.id DESC LIMIT ?`;
  const params = cursor ? [now, Number(beforeAt), Number(beforeAt), beforeId, FEED_PAGE + 1] : [now, FEED_PAGE + 1];
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  const items = results.slice(0, FEED_PAGE);
  const last = items[items.length - 1];
  const next = results.length > FEED_PAGE ? `${last.publishAt}_${last.id}` : null;
  return json({ items, next }, 200, { ...publicHeaders, 'Cache-Control': 'public, max-age=30' });
}

// GET /u/公開ID … その人の公開図鑑
async function handlePublicList(url, env) {
  const publicId = url.pathname.split('/')[2] || '';
  if (!ID_PATTERN.test(publicId)) return json({ error: '図鑑が見つかりません' }, 404, publicHeaders);
  const user = await env.DB.prepare(`SELECT ${PUBLIC_NICKNAME} AS nickname, ${PUBLIC_AVATAR} AS avatarAt, u.banned, u.name_hidden, u.bio, u.showcase
    FROM users u WHERE u.public_id = ?`).bind(publicId).first();
  if (!user || user.banned) return json({ error: '図鑑が見つかりません' }, 404, publicHeaders);
  // プロフィール。確認中のアカウントは、自己紹介と飾った実績も見せない
  const profile = user.name_hidden
    ? { bio: '', showcase: [], avatarAt: 0 }
    : { bio: user.bio || '', showcase: parseShowcase(user.showcase), avatarAt: user.avatarAt || 0 };
  const { results } = await env.DB.prepare(
    `SELECT ${PUBLIC_COLUMNS} FROM entries e JOIN users u ON u.uid = e.uid WHERE u.public_id = ? AND ${VISIBLE} ORDER BY e.publish_at DESC LIMIT 300`,
  ).bind(publicId, Date.now()).all();
  // フォロー中・フォロワーの人数（利用停止の人は数えない）
  const follows = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM follows f JOIN users a ON a.uid = f.uid WHERE f.followed_uid = x.uid AND a.banned = 0) AS followers,
            (SELECT COUNT(*) FROM follows f JOIN users b ON b.uid = f.followed_uid WHERE f.uid = x.uid AND b.banned = 0) AS following
     FROM users x WHERE x.public_id = ?`,
  ).bind(publicId).first();
  return json({ nickname: user.nickname, ...profile, followers: follows?.followers || 0, following: follows?.following || 0, entries: results },
    200, { ...publicHeaders, 'Cache-Control': 'public, max-age=30' });
}

// LIKE で使う文字のうち、特別な意味のある % _ \ をただの文字にする
const likeText = (text) => `%${String(text).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// GET /search?q=文字 … アカウント（ニックネーム）と、公開された車を探す
// 見つかるのは、1台以上が表示されている人と、表示されている車だけ（公開していない人は出てこない）
async function handleSearch(url, env) {
  const raw = clip(url.searchParams.get('q'), 40);
  const headers = { ...publicHeaders, 'Cache-Control': 'public, max-age=30' };
  if (!raw) return json({ users: [], entries: [] }, 200, headers);
  const now = Date.now();
  const users = (await env.DB.prepare(
    `SELECT u.public_id AS publicId, ${PUBLIC_NICKNAME} AS nickname, ${PUBLIC_AVATAR} AS avatarAt, COUNT(e.id) AS count FROM users u JOIN entries e ON e.uid = u.uid
     WHERE ${VISIBLE} AND ((u.name_hidden = 0 AND u.nickname LIKE ? ESCAPE '\\') OR u.public_id = ?) GROUP BY u.uid ORDER BY count DESC LIMIT 20`,
  ).bind(now, likeText(raw), raw.toLowerCase()).all()).results;
  // 車は、空白で区切った言葉（3つまで）が全部入っているものを探す。「nissan」→「日産」のようにメーカー名はそろえる
  const words = raw.split(/\s+/).filter(Boolean).slice(0, 3).map((w) => normalizeMaker(w)).filter(Boolean);
  let entries = [];
  if (words.length > 0) {
    entries = (await env.DB.prepare(
      `SELECT ${PUBLIC_COLUMNS} FROM entries e JOIN users u ON u.uid = e.uid
       WHERE ${VISIBLE} AND ${words.map(() => "e.search_text LIKE ? ESCAPE '\\'").join(' AND ')}
       ORDER BY e.publish_at DESC LIMIT 40`,
    ).bind(now, ...words.map(likeText)).all()).results;
  }
  return json({ users, entries }, 200, headers);
}

// GET /same?key=見分け用の名前 … その車種を公開している人（新しく公開した人が上。50人まで）
async function handleSameModel(url, env) {
  const key = String(url.searchParams.get('key') || '').trim();
  const headers = { ...publicHeaders, 'Cache-Control': 'public, max-age=60' };
  if (!key || key.length > 120) return json({ users: [] }, 200, headers);
  const { results } = await env.DB.prepare(
    `SELECT u.public_id AS publicId, ${PUBLIC_NICKNAME} AS nickname, ${PUBLIC_AVATAR} AS avatarAt, COUNT(e.id) AS count, MAX(e.publish_at) AS lastAt, MAX(e.id) AS entryId
     FROM entries e JOIN users u ON u.uid = e.uid
     WHERE ${VISIBLE} AND e.model_key = ? GROUP BY u.uid ORDER BY lastAt DESC LIMIT 50`,
  ).bind(Date.now(), key).all();
  return json({ users: results }, 200, headers);
}

// GET /e/記録ID … 1台分
async function handlePublicEntry(url, env) {
  const record = await loadVisible(env, url.pathname.split('/')[2]);
  if (!record) return json({ error: '見つかりません（削除されたか、まだ公開されていません）' }, 404, publicHeaders);
  return json(record, 200, { ...publicHeaders, 'Cache-Control': 'public, max-age=60' });
}

// GET /photo/記録ID … 公開された写真
async function handlePublicPhoto(url, env) {
  const id = url.pathname.split('/')[2];
  const notFound = new Response('Not found', { status: 404, headers: publicHeaders });
  if (!(await loadVisible(env, id))) return notFound;
  const photo = await getPhoto(env, id);
  if (!photo) return notFound;
  return new Response(photo, { headers: { ...publicHeaders, 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600' } });
}

// GET /avatar/公開ID?v=変えた時刻 … プロフィールのアイコン（利用停止・確認中のアカウントは見せない）
// ?v= が変わると別の住所になるので、長めに覚えさせてよい
async function handlePublicAvatar(url, env) {
  const publicId = url.pathname.split('/')[2] || '';
  const notFound = new Response('Not found', { status: 404, headers: publicHeaders });
  if (!ID_PATTERN.test(publicId)) return notFound;
  const user = await env.DB.prepare('SELECT uid, banned, name_hidden, avatar_at FROM users WHERE public_id = ?').bind(publicId).first();
  if (!user || user.banned || user.name_hidden || !user.avatar_at) return notFound;
  const image = await getAvatar(env, user.uid);
  if (!image) return notFound;
  return new Response(image, { headers: { ...publicHeaders, 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
}

async function loadVisible(env, id) {
  if (!ID_PATTERN.test(String(id || ''))) return null;
  return env.DB.prepare(`SELECT ${PUBLIC_COLUMNS} FROM entries e JOIN users u ON u.uid = e.uid WHERE e.id = ? AND ${VISIBLE}`)
    .bind(id, Date.now()).first();
}

// ===== 通報とお問い合わせ（ログイン不要）=====

// POST /report { entryId, reason, comment }
async function handleReport(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!body || !REPORT_REASONS[body.reason]) return json({ error: '通報の理由を選んでください' }, 400, cors);
  const id = String(body.entryId || '');
  const entry = ID_PATTERN.test(id) && await env.DB.prepare('SELECT hidden FROM entries WHERE id = ? AND is_public = 1').bind(id).first();
  if (!entry) return json({ error: '通報する投稿が見つかりません（もう削除されたかもしれません）' }, 404, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await countDaily(env, `report:${await hashText(ip)}`, REPORT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);

  // 同じ回線からの2回目以降は人数に数えない
  const row = await env.DB.prepare('SELECT * FROM reports WHERE entry_id = ?').bind(id).first();
  const report = row
    ? { reasons: JSON.parse(row.reasons), reporters: JSON.parse(row.reporters), comments: JSON.parse(row.comments), first_at: row.first_at }
    : { reasons: {}, reporters: [], comments: [], first_at: Date.now() };
  const reporter = await hashText(`report:${ip}`);
  if (!report.reporters.includes(reporter)) {
    report.reporters.push(reporter);
    report.reasons[body.reason] = (report.reasons[body.reason] || 0) + 1;
  }
  const comment = clip(body.comment, 300);
  if (comment && report.comments.length < 20) report.comments.push({ reason: body.reason, text: comment, at: Date.now() });
  await env.DB.prepare(
    `INSERT INTO reports (entry_id, reasons, reporters, comments, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(entry_id) DO UPDATE SET reasons = excluded.reasons, reporters = excluded.reporters, comments = excluded.comments, last_at = excluded.last_at`,
  ).bind(id, JSON.stringify(report.reasons), JSON.stringify(report.reporters), JSON.stringify(report.comments), report.first_at, Date.now()).run();

  const hide = PRIVACY_REASONS.includes(body.reason) || report.reporters.length >= HIDE_AFTER_REPORTS;
  if (hide && !entry.hidden) await env.DB.prepare('UPDATE entries SET hidden = 1 WHERE id = ?').bind(id).run();
  await notifyAdmin(env, 'report', `🚩 投稿が通報されました（理由：${REPORT_REASONS[body.reason]}）${hide ? '。自動で非表示にしています' : ''}`);
  return json({ ok: true, hidden: hide || !!entry.hidden }, 200, cors);
}

// POST /report-user { publicId, reason, comment } … アカウントを通報する（ログイン不要）
async function handleReportUser(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!body || !USER_REPORT_REASONS[body.reason]) return json({ error: '通報の理由を選んでください' }, 400, cors);
  const publicId = String(body.publicId || '');
  const user = ID_PATTERN.test(publicId) && await env.DB.prepare('SELECT uid, name_hidden FROM users WHERE public_id = ?').bind(publicId).first();
  if (!user) return json({ error: '通報するアカウントが見つかりません' }, 404, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await countDaily(env, `report:${await hashText(ip)}`, REPORT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);

  const row = await env.DB.prepare('SELECT * FROM user_reports WHERE public_id = ?').bind(publicId).first();
  const report = row
    ? { reasons: JSON.parse(row.reasons), reporters: JSON.parse(row.reporters), comments: JSON.parse(row.comments), first_at: row.first_at }
    : { reasons: {}, reporters: [], comments: [], first_at: Date.now() };
  const reporter = await hashText(`report:${ip}`);
  if (!report.reporters.includes(reporter)) {
    report.reporters.push(reporter);
    report.reasons[body.reason] = (report.reasons[body.reason] || 0) + 1;
  }
  const comment = clip(body.comment, 300);
  if (comment && report.comments.length < 20) report.comments.push({ reason: body.reason, text: comment, at: Date.now() });
  await env.DB.prepare(
    `INSERT INTO user_reports (public_id, reasons, reporters, comments, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(public_id) DO UPDATE SET reasons = excluded.reasons, reporters = excluded.reporters, comments = excluded.comments, last_at = excluded.last_at`,
  ).bind(publicId, JSON.stringify(report.reasons), JSON.stringify(report.reporters), JSON.stringify(report.comments), report.first_at, Date.now()).run();

  // ニックネームの通報（本名や連絡先かもしれない）は、運営者が確認するまでニックネームを隠す
  const hideName = body.reason === 'name';
  if (hideName && !user.name_hidden) await env.DB.prepare('UPDATE users SET name_hidden = 1 WHERE uid = ?').bind(user.uid).run();
  await notifyAdmin(env, 'report-user', `🚩 アカウントが通報されました（理由：${USER_REPORT_REASONS[body.reason]}）${hideName ? '。ニックネームを自動で隠しています' : ''}`);
  return json({ ok: true, nameHidden: hideName || !!user.name_hidden }, 200, cors);
}

// POST /contact { message, email }（ログインしていれば、誰からか分かるように uid も残す）
async function handleContact(request, env, cors) {
  const body = await request.json().catch(() => null);
  const message = clip(body?.message, 1000);
  if (!message) return json({ error: 'お問い合わせの内容を書いてください' }, 400, cors);
  const email = clip(body?.email, 100);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: '返信先のメールアドレスの形がおかしいです' }, 400, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await countDaily(env, `contact:${await hashText(ip)}`, CONTACT_PER_DAY);
  if (!limit.ok) return json({ error: limit.message }, 429, cors);
  let uid = '';
  if (request.headers.get('Authorization') && env.FIREBASE_PROJECT_ID) {
    const me = await requireUser(request, env, cors);
    if (!me.error) uid = me.uid;
  }
  // 意見の入口から来たときは、種類（不具合など）と、本人が選んだときだけ版・画面・端末の種類を付ける
  const kind = FEEDBACK_KINDS[body?.kind] ? body.kind : '';
  const meta = kind && body?.meta && typeof body.meta === 'object'
    ? `\n\n―――\n版：${clip(body.meta.version, 20)}　画面：${clip(body.meta.screen, 40)}　端末：${clip(body.meta.device, 160)}`
    : '';
  await env.DB.prepare('INSERT INTO contacts (id, message, email, uid, at, kind) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(randomId(12), message + meta, email, uid, Date.now(), kind).run();
  await notifyAdmin(env, kind ? 'feedback' : 'contact', kind ? `💬 意見が届きました（種類：${FEEDBACK_KINDS[kind]}）` : '✉ お問い合わせが届きました');
  return json({ ok: true }, 200, cors);
}

// POST /error { message, place, screen, version, ua } … アプリで起きたエラーを記録する（ログイン不要）
// 同じエラー（文・場所・版が同じ）は1行にまとめて回数を数える。初めてのエラーのときだけ、運営者に知らせる
async function handleError(request, env, cors) {
  const body = await request.json().catch(() => null);
  const message = clip(body?.message, 300);
  if (!message) return json({ error: 'エラーの内容がありません' }, 400, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await countDaily(env, `error:${await hashText(ip)}`, ERROR_PER_DAY);
  if (!limit.ok) return json({ ok: false }, 429, cors);
  const place = clip(body.place, 200);
  const version = clip(body.version, 20);
  const sig = await hashText(`${message}|${place}|${version}`, 24);
  const now = Date.now();
  const count = await env.DB.prepare(
    `INSERT INTO errors (sig, message, place, screen, version, ua, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(sig) DO UPDATE SET count = count + 1, last_at = excluded.last_at, screen = excluded.screen, ua = excluded.ua
     RETURNING count`,
  ).bind(sig, message, place, clip(body.screen, 40), version, clip(body.ua, 200), now, now).first('count');
  if (count === 1) {
    await notifyAdmin(env, 'error', `⚠ 新しいエラーが記録されました（${version || '版不明'}）：${message.slice(0, 80)}`);
    // 古い記録は消して、300種類までにする
    if (Math.random() < 0.1) {
      await env.DB.prepare(`DELETE FROM errors WHERE sig NOT IN (SELECT sig FROM errors ORDER BY last_at DESC LIMIT ${MAX_ERROR_ROWS})`).run();
    }
  }
  return json({ ok: true }, 200, cors);
}

// ===== 管理者だけの機能（ADMIN_TOKEN という合言葉が必要）=====

async function isAdmin(env, body) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 20) return false;
  if (!body || typeof body.adminToken !== 'string') return false;
  return (await hashText(body.adminToken, 64)) === (await hashText(env.ADMIN_TOKEN, 64));
}

// POST /admin/list … 通報とお問い合わせの一覧
async function handleAdminList(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const { results: reports } = await env.DB.prepare(
    `SELECT r.*, e.maker, e.name, e.prefecture, e.public_memo AS memo, e.caption, e.hidden, e.uid, u.nickname, u.public_id AS publicId
     FROM reports r LEFT JOIN entries e ON e.id = r.entry_id LEFT JOIN users u ON u.uid = e.uid ORDER BY r.last_at DESC LIMIT 100`,
  ).all();
  const { results: contacts } = await env.DB.prepare('SELECT * FROM contacts ORDER BY at DESC LIMIT 100').all();
  const { results: errors } = await env.DB.prepare('SELECT * FROM errors ORDER BY last_at DESC LIMIT 100').all();
  const { results: userReports } = await env.DB.prepare(
    `SELECT r.*, u.nickname, u.name_hidden, u.banned, u.uid, u.bio, u.avatar_at FROM user_reports r LEFT JOIN users u ON u.public_id = r.public_id
     ORDER BY r.last_at DESC LIMIT 100`,
  ).all();
  return json({
    userReports: userReports.map((r) => ({
      publicId: r.public_id, nickname: r.nickname, nameHidden: !!r.name_hidden, banned: !!r.banned, exists: !!r.uid,
      bio: r.bio || '', hasAvatar: !!r.avatar_at,
      reasons: JSON.parse(r.reasons), reporterCount: JSON.parse(r.reporters).length, comments: JSON.parse(r.comments), lastAt: r.last_at,
    })),
    userReasonNames: USER_REPORT_REASONS,
    photoStore: env.PHOTOS ? 'R2' : 'KV',
    errors,
    feedbackKinds: FEEDBACK_KINDS,
    discord: Boolean(env.DISCORD_WEBHOOK_URL), // Discord の知らせが設定されているか
    storage: { total: await photoTotal(env), limit: photoLimit(env), paused: await photosPaused(env) },
    reports: reports.map((r) => ({
      entryId: r.entry_id, uid: r.uid, maker: r.maker, name: r.name, prefecture: r.prefecture, memo: r.memo, caption: r.caption || '',
      hidden: !!r.hidden, nickname: r.nickname, publicId: r.publicId,
      reasons: JSON.parse(r.reasons), reporterCount: JSON.parse(r.reporters).length, comments: JSON.parse(r.comments),
      lastAt: r.last_at, exists: !!r.uid,
    })),
    contacts,
    reasonNames: REPORT_REASONS,
    ...(await adminSpecInfo(env)),
  }, 200, cors);
}

// 管理ページ用：まちがいを報告された共有の図鑑ページ、共有ページの数、AIの使用量（この14日）
async function adminSpecInfo(env) {
  const { results: reported } = await env.DB.prepare(
    `SELECT id, maker, name, model_code, source, model, reports, hits, updated_at, data FROM specs WHERE reports > 0
     ORDER BY updated_at DESC LIMIT 50`,
  ).all();
  const { results: comments } = await env.DB.prepare(
    `SELECT spec_id, comment, at FROM spec_reports WHERE spec_id IN (SELECT id FROM specs WHERE reports > 0) ORDER BY at DESC LIMIT 300`,
  ).all();
  const counts = await env.DB.prepare(
    `SELECT COUNT(*) AS pages, COALESCE(SUM(hits), 0) AS hits, COALESCE(SUM(CASE WHEN source = 'seed' THEN 1 ELSE 0 END), 0) AS seeds FROM specs`,
  ).first();
  const since = new Date(Date.now() + 9 * 60 * 60 * 1000 - 13 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { results: usage } = await env.DB.prepare(
    'SELECT day, kind, model, calls, input_tokens, output_tokens FROM usage_daily WHERE day >= ? ORDER BY day DESC, kind',
  ).bind(since).all();
  const usdJpy = Number(env.USD_JPY) || DEFAULT_USD_JPY;
  const costOf = (u) => {
    const price = PRICE_PER_MTOK[u.model];
    return price ? (u.input_tokens * price.input + u.output_tokens * price.output) / 1e6 : null;
  };
  return {
    specReports: reported.map((r) => {
      let summary = '';
      try { summary = JSON.parse(r.data).result?.summary || ''; } catch { /* 読めなくてもよい */ }
      return {
        id: r.id, maker: r.maker, name: r.name, modelCode: r.model_code, source: r.source, reports: r.reports, hits: r.hits,
        updatedAt: r.updated_at, summary, comments: comments.filter((c) => c.spec_id === r.id).slice(0, 10),
      };
    }),
    specStats: counts,
    usage: usage.map((u) => ({ ...u, usd: costOf(u) })),
    usdJpy,
  };
}

// POST /admin/photo { entryId } … 非表示の写真も見る
async function handleAdminPhoto(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  if (!ID_PATTERN.test(String(body.entryId || ''))) return json({ error: '番号がおかしいです' }, 400, cors);
  const photo = await getPhoto(env, body.entryId);
  if (!photo) return json({ error: '写真がありません' }, 404, cors);
  return new Response(photo, { headers: { ...cors, 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
}

// POST /admin/avatar { publicId } … 確認中で隠しているアイコンも見る
async function handleAdminAvatar(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const publicId = String(body.publicId || '');
  const user = ID_PATTERN.test(publicId) && await env.DB.prepare('SELECT uid FROM users WHERE public_id = ?').bind(publicId).first();
  const image = user && await getAvatar(env, user.uid);
  if (!image) return json({ error: 'アイコンがありません' }, 404, cors);
  return new Response(image, { headers: { ...cors, 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
}

// POST /admin/action { action, entryId?, contactId? }
//   restore … 問題なし。表示に戻して、通報の記録を消す
//   delete  … その投稿を削除する（持ち主の図鑑からも消える）
//   ban     … その投稿の持ち主を利用停止にして、公開していた記録を全部非公開にする
//   done    … お問い合わせを片付ける
async function handleAdminAction(request, env, cors) {
  const body = await request.json().catch(() => null);
  if (!(await isAdmin(env, body))) return json({ error: '管理者の合言葉が違います' }, 403, cors);
  const { action, entryId } = body;
  // spec-delete … 共有の図鑑ページを消す（次にその車種を開いた人のときに、AIが作り直す。v0.34〜）
  // spec-ok     … 共有の図鑑ページは問題なし。まちがいの報告を消す
  if (action === 'spec-delete' || action === 'spec-ok') {
    const specId = String(body.specId || '').slice(0, 200);
    const batch = [env.DB.prepare('DELETE FROM spec_reports WHERE spec_id = ?').bind(specId)];
    batch.push(action === 'spec-delete'
      ? env.DB.prepare('DELETE FROM specs WHERE id = ?').bind(specId)
      : env.DB.prepare('UPDATE specs SET reports = 0 WHERE id = ?').bind(specId));
    await env.DB.batch(batch);
    return json({ ok: true }, 200, cors);
  }
  // clear-errors … エラーの記録を全部消す（直し終わったとき）
  if (action === 'clear-errors') {
    await env.DB.prepare('DELETE FROM errors').run();
    return json({ ok: true }, 200, cors);
  }
  // test-notify … Discord に試しの知らせを送る（設定を確かめるため。10分に1回まで）
  if (action === 'test-notify') {
    if (!env.DISCORD_WEBHOOK_URL) return json({ error: 'DISCORD_WEBHOOK_URL がまだ設定されていません' }, 400, cors);
    await notifyAdmin(env, 'test', '🔔 車図鑑からのテストの知らせです。これが届けば設定はできています。');
    return json({ ok: true }, 200, cors);
  }
  // recount-storage … 写真の合計の大きさを数え直す（ずれていそうなとき）
  if (action === 'recount-storage') {
    const total = await recountPhotos(env);
    return json({ ok: true, total, limit: photoLimit(env) }, 200, cors);
  }
  // migrate-photos … KV にある写真を R2 へ写す（{ after: 前回の最後の番号 } から10枚ずつ）
  if (action === 'migrate-photos') {
    if (!env.PHOTOS) return json({ error: 'R2（PHOTOS）がまだ設定されていません。Worker の設定で R2 をつないでください' }, 400, cors);
    const after = String(body.after || '');
    const { results } = await env.DB.prepare('SELECT id FROM entries WHERE has_photo = 1 AND id > ? ORDER BY id LIMIT ?')
      .bind(after, PHOTO_MIGRATE_BATCH).all();
    let moved = 0; let already = 0; let missing = 0;
    for (const { id } of results) {
      if (await env.PHOTOS.head(photoKey(id))) { already += 1; continue; }
      const old = await env.PUBLIC.get(photoKey(id), 'arrayBuffer');
      if (!old) { missing += 1; continue; }
      await env.PHOTOS.put(photoKey(id), old, PHOTO_META);
      moved += 1;
    }
    const last = results.length > 0 ? results[results.length - 1].id : after;
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE has_photo = 1').first('n');
    const done = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE has_photo = 1 AND id <= ?').bind(last).first('n');
    return json({ moved, already, missing, next: results.length === PHOTO_MIGRATE_BATCH ? last : null, done, total }, 200, cors);
  }
  if (action === 'done') {
    await env.DB.prepare('DELETE FROM contacts WHERE id = ?').bind(String(body.contactId || '')).run();
    return json({ ok: true }, 200, cors);
  }
  // アカウントの通報への対応
  //   user-restore … 問題なし。ニックネームを元に戻し、通報の記録を消す
  //   user-rename  … ニックネームを「名無しの車好き」に変えて表示に戻し、通報の記録を消す
  //   user-ban     … 利用停止にして、公開していた記録を全部非公開にする
  //   user-clear-profile … 自己紹介・アイコン・飾った実績を消して表示に戻し、通報の記録を消す（v0.30〜）
  if (String(action).startsWith('user-')) {
    const publicId = String(body.publicId || '');
    if (!ID_PATTERN.test(publicId)) return json({ error: 'アカウントの番号がおかしいです' }, 400, cors);
    const clear = env.DB.prepare('DELETE FROM user_reports WHERE public_id = ?').bind(publicId);
    if (action === 'user-restore') {
      await env.DB.batch([env.DB.prepare('UPDATE users SET name_hidden = 0 WHERE public_id = ?').bind(publicId), clear]);
    } else if (action === 'user-rename') {
      await env.DB.batch([env.DB.prepare('UPDATE users SET nickname = ?, name_hidden = 0 WHERE public_id = ?').bind(DEFAULT_NICKNAME, publicId), clear]);
    } else if (action === 'user-clear-profile') {
      const user = await env.DB.prepare('SELECT uid FROM users WHERE public_id = ?').bind(publicId).first();
      if (user) await deleteAvatar(env, user.uid);
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET bio = '', showcase = '[]', avatar_at = 0, name_hidden = 0 WHERE public_id = ?").bind(publicId), clear]);
    } else if (action === 'user-ban') {
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET banned = 1 WHERE public_id = ?').bind(publicId),
        env.DB.prepare(`UPDATE entries SET is_public = 0, publish_at = NULL, prefecture = '', public_memo = '', caption = ''
          WHERE uid = (SELECT uid FROM users WHERE public_id = ?)`).bind(publicId),
        clear,
      ]);
    } else {
      return json({ error: 'その操作はありません' }, 400, cors);
    }
    return json({ ok: true }, 200, cors);
  }
  if (!ID_PATTERN.test(String(entryId || ''))) return json({ error: '記録の番号がおかしいです' }, 400, cors);
  if (action === 'restore') {
    await env.DB.batch([
      env.DB.prepare('UPDATE entries SET hidden = 0 WHERE id = ?').bind(entryId),
      env.DB.prepare('DELETE FROM reports WHERE entry_id = ?').bind(entryId),
    ]);
    return json({ ok: true }, 200, cors);
  }
  // clear-text … ひとことと公開メモだけを消して、表示に戻す（写真は問題ないとき。v0.31〜）
  if (action === 'clear-text') {
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET caption = '', public_memo = '', hidden = 0 WHERE id = ?").bind(entryId),
      env.DB.prepare('DELETE FROM reports WHERE entry_id = ?').bind(entryId),
    ]);
    return json({ ok: true }, 200, cors);
  }
  if (action === 'delete') {
    const size = await env.DB.prepare(`SELECT ${PHOTO_SIZE_SQL} AS n FROM entries WHERE id = ? AND has_photo = 1`).bind(entryId).first('n');
    await deletePhoto(env, entryId);
    await addPhotoTotal(env, -(size || 0));
    await env.DB.batch([
      env.DB.prepare('DELETE FROM entries WHERE id = ?').bind(entryId),
      env.DB.prepare('DELETE FROM reports WHERE entry_id = ?').bind(entryId),
      env.DB.prepare('DELETE FROM likes WHERE entry_id = ?').bind(entryId),
    ]);
    return json({ ok: true }, 200, cors);
  }
  if (action === 'ban') {
    const row = await env.DB.prepare('SELECT uid FROM entries WHERE id = ?').bind(entryId).first();
    if (!row) return json({ error: 'その投稿はもうありません' }, 404, cors);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET banned = 1 WHERE uid = ?').bind(row.uid),
      env.DB.prepare(`UPDATE entries SET is_public = 0, publish_at = NULL, prefecture = '', public_memo = '', caption = '' WHERE uid = ?`).bind(row.uid),
      env.DB.prepare('DELETE FROM reports WHERE entry_id IN (SELECT id FROM entries WHERE uid = ?)').bind(row.uid),
    ]);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: 'その操作はありません' }, 400, cors);
}

// ===== 部品 =====

// 1日あたりの回数を数える（日本時間で数える）。上限を超えていたら ok: false
async function countDaily(env, name, max) {
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const key = `${name}:${today}`;
  const row = await env.DB.prepare(
    `INSERT INTO counters (key, count, expires) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count`,
  ).bind(key, Date.now() + 2 * 24 * 60 * 60 * 1000).first();
  // 古い数字はときどき掃除する（約50回に1回）
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM counters WHERE expires < ?').bind(Date.now()).run();
  if (row.count > max) return { ok: false, message: `今日の上限（${max}回）に達しました。明日またお試しください。` };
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
