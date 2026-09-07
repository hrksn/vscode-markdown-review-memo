/**
 * メモが指す位置。行番号だけでは本文編集ですぐズレるため、
 * 対象行のテキストと前後の文脈を一緒に持たせて毎回照合し直す。
 */
export interface MemoAnchor {
  /** 最後に解決できた行（0 始まり）。次回の探索開始点として使う。 */
  line: number;
  /** 対象行のテキスト。 */
  text: string;
  /** 直前の非空行。同じ文言が複数あるときの絞り込みに使う。 */
  before: string;
  /** 直後の非空行。 */
  after: string;
}

export interface Memo {
  id: string;
  body: string;
  anchor: MemoAnchor;
  createdAt: string;
  updatedAt: string;
}

/** 現在の本文に照合した結果。line が null なら迷子（対象が見つからない）。 */
export interface ResolvedMemo {
  id: string;
  body: string;
  line: number | null;
  /** 迷子になったメモの一覧表示用に、元の対象テキストを残す。 */
  anchorText: string;
  updatedAt: string;
}

/**
 * あいまい一致の採用しきい値（Dice 係数）。
 * 「〜する。」→「〜します。」程度の手直しでも 0.65 前後まで落ちるため低めに取り、
 * 代わりに元の行からの距離をスコアに加えて誤検出を抑える。
 */
const SIMILARITY_THRESHOLD = 0.6;
/** これより短い行はあいまい一致に使わない（"end" のような行が誤って一致するため）。 */
const MIN_FUZZY_LENGTH = 4;
/**
 * 前後の文脈が一致した行を採用するための、内容の最低類似度。
 * 「## 日帰り」→「## 日帰りの取り扱い」のような加筆は救い、
 * 中身が別物に差し替わった行は迷子のままにする境目。
 */
const CONTEXT_SIMILARITY_FLOOR = 0.34;

function nonEmptyNeighbor(lines: string[], from: number, step: number): string {
  for (let i = from; i >= 0 && i < lines.length; i += step) {
    const line = lines[i].trim();
    if (line.length > 0) {
      return line;
    }
  }
  return '';
}

/** 照合用にマークダウンの記号と空白を落とす。 */
function normalize(text: string): string {
  return text
    .replace(/^[\s>*\-+#]+/, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function bigrams(text: string): Map<string, number> {
  const result = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const pair = text.slice(i, i + 2);
    result.set(pair, (result.get(pair) ?? 0) + 1);
  }
  return result;
}

/** Dice 係数。日本語でも短い文字列に強く、実装が軽い。 */
function similarity(a: string, b: string): number {
  if (a === b) {
    return 1;
  }
  if (a.length < 2 || b.length < 2) {
    return 0;
  }
  const left = bigrams(a);
  const right = bigrams(b);
  let shared = 0;
  for (const [pair, count] of left) {
    const other = right.get(pair);
    if (other) {
      shared += Math.min(count, other);
    }
  }
  return (2 * shared) / (a.length - 1 + (b.length - 1));
}

export function createAnchor(documentText: string, line: number): MemoAnchor {
  const lines = documentText.split(/\r?\n/);
  const clamped = Math.max(0, Math.min(line, lines.length - 1));
  return {
    line: clamped,
    text: lines[clamped] ?? '',
    before: nonEmptyNeighbor(lines, clamped - 1, -1),
    after: nonEmptyNeighbor(lines, clamped + 1, 1),
  };
}

/**
 * アンカーを現在の本文に照合して行番号を決める。
 * 完全一致 → 文脈で絞り込み → あいまい一致、の順に降りていく。
 */
function resolveAnchor(anchor: MemoAnchor, lines: string[]): number | null {
  const targetRaw = anchor.text.trim();
  const targetNormalized = normalize(anchor.text);
  if (targetNormalized.length === 0) {
    // 空行にはメモを付けられない想定だが、念のため元の行を返す
    return anchor.line < lines.length ? anchor.line : null;
  }

  const exact: number[] = [];
  const loose: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const candidate = lines[i];
    if (candidate.trim() === targetRaw) {
      exact.push(i);
    } else if (normalize(candidate) === targetNormalized) {
      loose.push(i);
    }
  }

  const candidates = exact.length > 0 ? exact : loose;
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length > 1) {
    return pickByContext(candidates, anchor, lines);
  }

  // 前後の行がどちらも変わっていなければ、その間の行が対象だと考えてよい。
  // 見出しのような短い行は類似度が出にくいため、あいまい一致より先に試す。
  const byContext = resolveByContext(anchor, lines, targetNormalized);
  if (byContext !== null) {
    return byContext;
  }

  // それでも決まらなければ、内容が書き換えられた可能性を見て類似行を探す
  if (targetNormalized.length < MIN_FUZZY_LENGTH) {
    return null;
  }
  const span = Math.max(lines.length, 1);
  let best: { line: number; score: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const score = similarity(normalize(lines[i]), targetNormalized);
    if (score < SIMILARITY_THRESHOLD) {
      continue;
    }
    // 同程度に似た行が複数あるときは、元の位置に近いほうを採る
    const adjusted = score - (Math.abs(i - anchor.line) / span) * 0.1;
    if (!best || adjusted > best.score) {
      best = { line: i, score: adjusted };
    }
  }
  return best ? best.line : null;
}

/**
 * 前後の非空行が両方とも一致する行を探す。
 * 位置は文脈で特定できているので、内容は「ある程度似ていること」だけ確認する。
 */
function resolveByContext(
  anchor: MemoAnchor,
  lines: string[],
  targetNormalized: string
): number | null {
  if (!anchor.before || !anchor.after) {
    return null;
  }
  const wantBefore = normalize(anchor.before);
  const wantAfter = normalize(anchor.after);

  let best: { line: number; score: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const candidate = normalize(lines[i]);
    if (candidate.length === 0) {
      continue;
    }
    if (
      normalize(nonEmptyNeighbor(lines, i - 1, -1)) !== wantBefore ||
      normalize(nonEmptyNeighbor(lines, i + 1, 1)) !== wantAfter
    ) {
      continue;
    }
    const score = similarity(candidate, targetNormalized);
    if (score < CONTEXT_SIMILARITY_FLOOR) {
      continue;
    }
    if (!best || score > best.score) {
      best = { line: i, score };
    }
  }
  return best ? best.line : null;
}

/** 同じ文言が複数あるときは、前後の文脈と元の位置の近さで選ぶ。 */
function pickByContext(candidates: number[], anchor: MemoAnchor, lines: string[]): number {
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    const before = nonEmptyNeighbor(lines, candidate - 1, -1);
    const after = nonEmptyNeighbor(lines, candidate + 1, 1);
    const contextScore =
      (anchor.before ? similarity(normalize(before), normalize(anchor.before)) : 0) +
      (anchor.after ? similarity(normalize(after), normalize(anchor.after)) : 0);
    // 文脈が同点なら、元の行に近いほうを採る
    const distancePenalty = Math.abs(candidate - anchor.line) / (lines.length || 1);
    const score = contextScore - distancePenalty;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

export function resolveMemos(memos: Memo[], documentText: string): ResolvedMemo[] {
  const lines = documentText.split(/\r?\n/);
  return memos.map((memo) => ({
    id: memo.id,
    body: memo.body,
    line: resolveAnchor(memo.anchor, lines),
    anchorText: memo.anchor.text.trim(),
    updatedAt: memo.updatedAt,
  }));
}
