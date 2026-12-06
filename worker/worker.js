// ===== JDM図鑑 AI中継サーバー（Cloudflare Workers 用）=====
// スマホから届いた写真（ぼかし済みのJPEG）を Claude API に送り、車種の候補を返す。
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

// AIへの指示文
const PROMPT = `あなたは日本車、特にJDMに詳しい自動車の専門家です。写真に写っている車を特定してください。
ルール：
- 候補を、確信度の高い順に最大3つ挙げる。
- maker はメーカー名、name は日本国内での車名（例：スカイラインGT-R）、model_code は型式（例：BNR32。わからなければ「不明」）。
- period は「前期」「中期」「後期」「不明」のいずれか。years は販売年の範囲（例：1989〜1994）。
- confidence は0〜100の整数。見た目だけで決められないこと（グレード、限定車、前期後期など）は断定せず「不明」とし、confidence を下げる。自信がないのに高い数値を付けるより、低く付けるほうがよい。
- reasons には、判断の根拠にした見た目の特徴（ヘッドライト、バンパー、テールランプの形など）を日本語で短く書く。
- エンブレムや車名の文字を読んで判断した場合は used_text を true にする。
- 背景の看板や説明パネルの文字は、車の年式などの根拠に使わない。
- 社外エアロ、ホイール交換などの改造が見える場合は note に書く。
- 車が写っていない、または判別できない場合は is_car を false にし、candidates は空にする。`;

// AIに返してほしい答えの形（この形のJSONで返すように指定する）
const RESPONSE_SCHEMA = {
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

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    // ブラウザが本番の送信の前に「送ってもいい？」と確認してくる（プリフライト）ので、許可を返す
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // 入口のチェック
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: '許可されていないページからのアクセスです' }, 403, cors);
    }
    if (request.method !== 'POST') {
      return json({ error: 'POSTで送ってください' }, 405, cors);
    }
    if (!env.ANTHROPIC_API_KEY) {
      return json({ error: 'サーバーに ANTHROPIC_API_KEY が設定されていません' }, 500, cors);
    }
    const type = request.headers.get('Content-Type') || '';
    if (!type.startsWith('image/jpeg')) {
      return json({ error: 'JPEG画像を送ってください' }, 415, cors);
    }

    // 写真を受け取る
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      return json({ error: '画像が空か、大きすぎます' }, 413, cors);
    }

    // Claude API に送る
    const model = env.MODEL || DEFAULT_MODEL;
    const body = {
      model,
      max_tokens: 1500,
      messages: [{
        role: 'user',
        content: [
          // 画像を先、指示文を後に置く（公式ドキュメントの推奨）
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: toBase64(bytes) } },
          { type: 'text', text: PROMPT },
        ],
      }],
      // 答えを決まった形のJSONで返させる設定
      output_config: {
        format: { type: 'json_schema', schema: RESPONSE_SCHEMA },
      },
    };

    const aiResponse = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY, // キーはここでだけ使い、スマホ側には一切渡さない
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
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
    return json({ model, usage: aiData.usage, result }, 200, cors);
  },
};

// 許可したページにだけ、ブラウザからの受け取りを認めるための設定
function corsHeaders(origin) {
  const headers = { Vary: 'Origin' };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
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
