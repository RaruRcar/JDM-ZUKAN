// ===== ナンバーの自動検出（スマホの中だけで動く。写真はどこにも送らない） =====
// しくみ（AIではなく、昔ながらの画像処理）：
//   1. ナンバープレートは「白（または黄色）の板」に「濃い文字」が並んでいる。
//      文字のふちでは、横方向に明るさが急に変わる（＝縦のふちが多い）。
//   2. 写真の中を、ナンバーくらいの横長の四角（横:縦＝約2:1）で少しずつずらしながら調べ、
//      ・中に白／黄色の部分が多い
//      ・中に縦のふちが、ほどよい量ある（文字がある）
//      ・すぐ外側より、中のほうが縦のふちが多い（ラジエーターグリルのように、まわりもしま模様の所は除く）
//      がそろった四角を「ナンバーらしい場所」として返す。
//   3. まちがえることがあるので、結果は「ぼかしの候補」として使い、最後は人が確かめて確定する。
//
// 使い方：detectPlates(imageData) → [{x, y, w, h, score}, …]（imageData と同じ座標。見つからなければ空）

(function () {
  const EDGE_THRESHOLD = 40;   // 横の明るさの差がこれ以上なら「ふち」とみなす（0〜255）
  const MIN_SCORE = 0.35;      // これより低い候補は捨てる
  const ASPECTS = [2.0, 1.7, 2.4]; // 横:縦（正面から＝2.0、斜めから見ると横長や縦長に見える）

  function detectPlates(image, debugRects) {
    const { width: W, height: H, data } = image;
    if (W < 40 || H < 30) return [];

    // 1. 明るさ、ふち、プレートの色、文字の色（濃い色）の地図を作る
    const gray = new Float32Array(W * H);
    const plate = new Uint8Array(W * H);
    const ink = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < W * H; i += 1, p += 4) {
      const r = data[p]; const g = data[p + 1]; const b = data[p + 2];
      gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const white = max >= 140 && (max - min) <= max * 0.2; // 空の水色は白に入れない
      const yellow = r >= 150 && g >= 110 && r - b >= 70 && g - b >= 50 && Math.abs(r - g) <= 80;
      plate[i] = white || yellow ? 1 : 0;
      ink[i] = !plate[i] && gray[i] < 130 ? 1 : 0;
    }
    const edge = new Uint8Array(W * H);
    for (let y = 0; y < H; y += 1) {
      for (let x = 1; x < W - 1; x += 1) {
        const i = y * W + x;
        if (Math.abs(gray[i + 1] - gray[i - 1]) >= EDGE_THRESHOLD) edge[i] = 1;
      }
    }

    // 2. 四角の中の合計をすぐ出せるように「積み上げ表（積分画像）」を作る
    const edgeSum = integral(edge, W, H);
    const plateSum = integral(plate, W, H);
    const inkSum = integral(ink, W, H);
    const w1 = W + 1;
    const sum = (table, x0, y0, x1, y1) =>
      table[y1 * w1 + x1] - table[y0 * w1 + x1] - table[y1 * w1 + x0] + table[y0 * w1 + x0];

    // 1つの四角の「ナンバーらしさ」を0〜1で返す（条件に合わなければ0）
    function scoreWindow(x, y, w, h, details) {
      const area = w * h;
      const plateRatio = sum(plateSum, x, y, x + w, y + h) / area;
      const inkRatio = sum(inkSum, x, y, x + w, y + h) / area;
      const edgeIn = sum(edgeSum, x, y, x + w, y + h);
      const edgeRatio = edgeIn / area;
      const m = { plateRatio, inkRatio, edgeRatio };
      const fail = (why) => { if (details) Object.assign(details, m, { why }); return 0; };
      // ナンバーは「板の色」と「文字の色」だけでほぼできている
      if (plateRatio < 0.35) return fail('板の色が少ない');
      if (inkRatio < 0.05 || inkRatio > 0.5) return fail('文字の量が合わない');
      if (plateRatio + inkRatio < 0.78) return fail('ほかの色が多い');
      if (edgeRatio < 0.03 || edgeRatio > 0.45) return fail('ふちの量が合わない');

      // 文字は横いっぱいに並ぶ：左・中・右のどこにも、ふちがある
      const t = Math.floor(w / 3);
      const thirds = [0, 1, 2].map((k) => sum(edgeSum, x + k * t, y, x + (k + 1) * t, y + h));
      const even = Math.min(...thirds) / (edgeIn / 3 + 1e-6);
      if (even < 0.3) return fail('文字がかたよっている');
      // 上の段（地名・番号）と下の段（ひらがな・4けた）の両方に、ふちがある
      const half = Math.floor(h / 2);
      const top = sum(edgeSum, x, y, x + w, y + half);
      const bottom = edgeIn - top;
      if (Math.min(top, bottom) / (edgeIn / 2 + 1e-6) < 0.2) return fail('2段になっていない');

      // すぐ外側より、中のほうが文字（ふち）が多い
      const padX = Math.round(w * 0.25);
      const padY = Math.round(h * 0.35);
      const ox0 = Math.max(0, x - padX); const oy0 = Math.max(0, y - padY);
      const ox1 = Math.min(W, x + w + padX); const oy1 = Math.min(H, y + h + padY);
      const outerArea = (ox1 - ox0) * (oy1 - oy0) - area;
      if (outerArea <= 0) return fail('外側がない');
      const edgeRing = (sum(edgeSum, ox0, oy0, ox1, oy1) - edgeIn) / outerArea;
      const contrast = Math.max(0, Math.min(1, (edgeRatio - edgeRing) / edgeRatio));
      // 外側は、板の色が少ない（車体・バンパーの色）。白い車では差が出にくいので、点数を下げすぎないようにする
      const ringPlate = (sum(plateSum, ox0, oy0, ox1, oy1) - plateRatio * area) / outerArea;
      const frame = Math.max(0, Math.min(1, (plateRatio - ringPlate) / 0.3));

      const fit = Math.min(1, (plateRatio + inkRatio - 0.75) / 0.15);
      const score = fit * contrast * Math.min(1, even / 0.6) * (0.5 + 0.5 * frame);
      if (details) Object.assign(details, m, { even, contrast, frame, fit, score });
      return score;
    }

    if (debugRects) return debugRects.map(([x, y, w, h]) => { const d = {}; scoreWindow(x, y, w, h, d); return d; });

    // 3. いろいろな大きさの四角で写真をなめる
    const candidates = [];
    const minW = Math.max(24, Math.round(W * 0.06));
    const maxW = Math.round(W * 0.55);
    for (let w = minW; w <= maxW; w = Math.round(w * 1.12) + 1) {
      for (const aspect of ASPECTS) {
        const h = Math.max(10, Math.round(w / aspect));
        if (h >= H) continue;
        const stepX = Math.max(2, Math.round(w / 12));
        const stepY = Math.max(2, Math.round(h / 8));
        for (let y = 0; y + h <= H; y += stepY) {
          for (let x = 0; x + w <= W; x += stepX) {
            const score = scoreWindow(x, y, w, h);
            if (score >= MIN_SCORE) candidates.push({ x, y, w, h, score });
          }
        }
      }
    }

    // 4. 重なった候補は、点数の一番高いものだけ残す。2つめ以降は、1つめとほぼ同じ点数のときだけ（最大3か所。2台写っているときなど）
    // 点数がほぼ同じなら、小さい（ぴったりの）四角を先にする
    candidates.sort((a, b) => (Math.abs(b.score - a.score) > 0.02 ? b.score - a.score : a.w * a.h - b.w * b.h));
    const picked = [];
    for (const c of candidates) {
      if (picked.length >= 3) break;
      if (picked.length > 0 && c.score < picked[0].score * 0.95) break;
      if (picked.some((p) => overlap(p, c) > 0.15)) continue;
      picked.push(c);
    }
    return picked;
  }

  function integral(map, W, H) {
    const w1 = W + 1;
    const table = new Float64Array(w1 * (H + 1));
    for (let y = 1; y <= H; y += 1) {
      let row = 0;
      for (let x = 1; x <= W; x += 1) {
        row += map[(y - 1) * W + (x - 1)];
        table[y * w1 + x] = table[(y - 1) * w1 + x] + row;
      }
    }
    return table;
  }

  // 2つの四角の重なりぐあい（小さいほうの面積に対する、重なった面積の割合）
  function overlap(a, b) {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return (ix * iy) / Math.min(a.w * a.h, b.w * b.h);
  }

  // 写真（canvas）からナンバーらしい場所を探し、その canvas の座標で返す。
  // 計算を軽くするため、長い辺 480 画素に縮めて調べ、見つけた四角は少し大きめにして返す。
  function detectPlatesOnCanvas(canvas) {
    const scale = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    const found = detectPlates(ctx.getImageData(0, 0, w, h));
    return found.map((r) => {
      const padX = r.w * 0.12;
      const padY = r.h * 0.18;
      const x = Math.max(0, (r.x - padX) / scale);
      const y = Math.max(0, (r.y - padY) / scale);
      return {
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(Math.min(canvas.width - x, (r.w + padX * 2) / scale)),
        h: Math.round(Math.min(canvas.height - y, (r.h + padY * 2) / scale)),
        score: r.score,
      };
    });
  }

  window.jdmPlate = { detectPlates, detectPlatesOnCanvas };
})();
