/**
 * 見出しのアンカー（# 以降）の作り方と探し方。
 * 拡張機能本体と WebView の両方から使うため、VS Code にも DOM にも依存しない。
 */

/** アンカーを探すのに必要な見出しの情報。 */
export interface HeadingRef {
  text: string;
  slug: string;
}

/**
 * 見出しテキストから GitHub 風のアンカーを作る。
 * 日本語は落とさずそのまま残し、重複時のみ連番を付ける。
 */
export function slugify(text: string, used: Map<string, number>): string {
  const base =
    text
      .trim()
      .toLowerCase()
      .replace(/[\s]+/g, '-')
      .replace(/[!"#$%&'()*+,./:;<=>?@[\]^`{|}~]/g, '')
      .replace(/^-+|-+$/g, '') || 'section';
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

/**
 * 記号の違いを問わずに比べるためのキー。文字・数字・「-」「_」だけを残す。
 * GitHub や VS Code は「（」「）」「、」などの全角記号もアンカーから落とすため、
 * それに合わせて書かれたリンクもこのキーで突き合わせられる。
 * 濁点が分かれた形（NFD）で書かれていても一致するよう、NFC にそろえる。
 */
function looseKey(text: string): string {
  return text
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '');
}

/**
 * リンクの # 以降（デコード済み）に当たる見出しを返す。
 * まずプレビューが振った id と完全一致で探し、無ければ記号と大文字小文字の違いを無視して探す。
 */
export function findHeading<T extends HeadingRef>(
  headings: readonly T[],
  fragment: string
): T | undefined {
  const exact = headings.find((heading) => heading.slug === fragment);
  if (exact) {
    return exact;
  }
  const wanted = looseKey(fragment);
  if (wanted.length === 0) {
    return undefined;
  }
  // 同じ見出しが続くときは、2 つ目以降を「-1」「-2」で区別する（GitHub と同じ）
  const used = new Map<string, number>();
  for (const heading of headings) {
    const base = looseKey(heading.text);
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    if ((count === 0 ? base : `${base}-${count}`) === wanted) {
      return heading;
    }
  }
  return undefined;
}
