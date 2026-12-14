import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/common';
import { findHeading, slugify } from './headingSlug';

/** 目次の 1 項目。line はソース上の 0 始まり行番号。 */
export interface TocEntry {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export interface RenderResult {
  html: string;
  toc: TocEntry[];
}

export interface RenderOptions {
  /** 相対パスの画像・リンクを WebView から参照できる URI に変換する。 */
  resolveResource(src: string): string;
  /** ソースの改行をそのまま <br> にするか。 */
  breaks: boolean;
  /** Markdown に直接書かれた HTML を解釈するか。off ならそのまま文字として出す。 */
  allowHtml: boolean;
}

const ALERT_TYPES: Record<string, { label: string; icon: string }> = {
  NOTE: { label: 'Note', icon: 'ℹ' },
  TIP: { label: 'Tip', icon: '✓' },
  IMPORTANT: { label: 'Important', icon: '❗' },
  WARNING: { label: 'Warning', icon: '⚠' },
  CAUTION: { label: 'Caution', icon: '⛔' },
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlight(code: string, lang: string): string {
  if (lang && hljs.getLanguage(lang)) {
    try {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      // ハイライトに失敗したらエスケープだけして素のまま出す
    }
  }
  return escapeHtml(code);
}

/**
 * `- [ ] やること` 形式のリスト項目をチェックボックスに変換する。
 * markdown-it 本体は task list を扱わないため core ruler で後処理する。
 */
function taskListPlugin(md: MarkdownIt): void {
  md.core.ruler.after('inline', 'markdown-memo-task-list', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'list_item_open') {
        continue;
      }
      const inline = tokens[i + 2];
      if (!inline || inline.type !== 'inline' || !inline.children) {
        continue;
      }
      const first = inline.children[0];
      if (!first || first.type !== 'text') {
        continue;
      }
      const matched = /^\[([ xX])\][ \t]+/.exec(first.content);
      if (!matched) {
        continue;
      }
      const checked = matched[1] !== ' ';
      first.content = first.content.slice(matched[0].length);

      const checkbox = new state.Token('html_inline', '', 0);
      checkbox.content = `<input class="task-checkbox" type="checkbox" disabled${
        checked ? ' checked' : ''
      }> `;
      inline.children.unshift(checkbox);

      tokens[i].attrJoin('class', checked ? 'task-item task-item-done' : 'task-item');
      // list_item の親である ul にも印を付けてマーカーを消す
      for (let j = i - 1; j >= 0; j--) {
        if (tokens[j].type === 'bullet_list_open') {
          tokens[j].attrJoin('class', 'task-list');
          break;
        }
      }
    }
    return true;
  });
}

/**
 * GitHub 風の `> [!NOTE]` 記法を、見出し付きのコールアウトに変換する。
 */
function alertPlugin(md: MarkdownIt): void {
  md.core.ruler.after('inline', 'markdown-memo-alert', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'blockquote_open') {
        continue;
      }
      const inline = tokens[i + 2];
      if (!inline || inline.type !== 'inline' || !inline.children) {
        continue;
      }
      const matched = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i.exec(inline.content);
      if (!matched) {
        continue;
      }
      const kind = matched[1].toUpperCase();
      const alert = ALERT_TYPES[kind];

      inline.content = inline.content.slice(matched[0].length);
      // children 側からもマーカー行を取り除く
      const first = inline.children[0];
      if (first && first.type === 'text') {
        first.content = first.content.replace(/^\[!\w+\][ \t]*/i, '');
      }
      if (inline.children[1]?.type === 'softbreak') {
        inline.children.splice(1, 1);
      } else if (inline.children[0]?.type === 'softbreak') {
        inline.children.splice(0, 1);
      }

      tokens[i].attrJoin('class', `alert alert-${kind.toLowerCase()}`);
      const title = new state.Token('html_block', '', 0);
      title.content = `<p class="alert-title"><span class="alert-icon">${alert.icon}</span>${alert.label}</p>\n`;
      tokens.splice(i + 1, 0, title);
      i++;
    }
    return true;
  });
}

function createMarkdownIt(options: RenderOptions): MarkdownIt {
  const md = new MarkdownIt({
    html: options.allowHtml,
    linkify: true,
    breaks: options.breaks,
    typographer: false,
    highlight: () => '', // fence ルールで自前処理するため未使用
  });

  // 「詳細設計.md」「README.md」のようなファイル名を、.md（モルドバのドメイン）の URL と
  // 見なして http:// のリンクにしてしまう。GitHub と同じく、スキームの無いものは
  // www. で始まるときだけリンクにする（https:// やメールアドレスは従来どおり）。
  const matchLinks = md.linkify.match.bind(md.linkify);
  md.linkify.match = (text) =>
    (matchLinks(text) ?? []).filter((link) => link.schema !== '' || /^www\./i.test(link.raw));

  md.use(taskListPlugin);
  md.use(alertPlugin);

  // 全ブロックトークンにソース行を埋め込む（スクロール同期とメモ紐付けの基盤）
  const defaultRenderToken = md.renderer.renderToken.bind(md.renderer);
  md.renderer.renderToken = (tokens, idx, opts) => {
    const token = tokens[idx];
    if (token.map && token.nesting !== -1) {
      token.attrSet('data-line', String(token.map[0]));
    }
    return defaultRenderToken(tokens, idx, opts);
  };

  /**
   * インラインコードは、区切り文字の後ろに <wbr> を入れて折り返し位置を与える。
   * これが無いと long_identifier_like_this が 1 語として扱われ、
   * 表の中で列幅を独占したり、語の途中で改行されたりする。
   */
  md.renderer.rules.code_inline = (tokens, idx) => {
    const escaped = escapeHtml(tokens[idx].content);
    const withBreakPoints = escaped.replace(/([_\-.:/])(?=.)/g, '$1<wbr>');
    return `<code>${withBreakPoints}</code>`;
  };

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0];
    const line = token.map ? ` data-line="${token.map[0]}"` : '';
    const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : '';
    const langClass = lang ? ` language-${escapeHtml(lang)}` : '';
    return `<pre class="code-block"${line}${langAttr}><code class="hljs${langClass}">${highlight(
      token.content,
      lang
    )}</code></pre>\n`;
  };

  // 画像の相対パスを WebView から読める URI に差し替える
  const defaultImage = md.renderer.rules.image;
  md.renderer.rules.image = (tokens, idx, opts, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet('src');
    if (src) {
      token.attrSet('src', options.resolveResource(src));
    }
    return defaultImage
      ? defaultImage(tokens, idx, opts, env, self)
      : self.renderToken(tokens, idx, opts);
  };

  return md;
}

/** 見出しに id を振りつつ目次を組み立てる。 */
function applyHeadings(tokens: MarkdownIt.Token[]): TocEntry[] {
  const toc: TocEntry[] = [];
  const used = new Map<string, number>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'heading_open') {
      continue;
    }
    const inline = tokens[i + 1];
    const text = inline?.type === 'inline' ? inline.content : '';
    const slug = slugify(text, used);
    token.attrSet('id', slug);
    toc.push({
      level: Number(token.tag.slice(1)),
      text,
      slug,
      line: token.map ? token.map[0] : 0,
    });
  }
  return toc;
}

export function render(markdown: string, options: RenderOptions): RenderResult {
  const md = createMarkdownIt(options);
  const env = {};
  const tokens = md.parse(markdown, env);
  const toc = applyHeadings(tokens);
  const html = md.renderer.render(tokens, md.options, env);
  return { html, toc };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * リンクの # 以降（デコード済み）が指す行を、0 始まりの行番号で返す。見つからなければ undefined。
 * 見出しは Markdown として解析して探すので、コードブロック内の「# コメント」には反応しない。
 * 見出しで見つからなければ、本文に直接書かれた HTML の id / name 属性を探す。
 */
export function findHeadingLine(markdown: string, fragment: string): number | undefined {
  const tokens = new MarkdownIt({ html: true }).parse(markdown, {});
  const heading = findHeading(applyHeadings(tokens), fragment);
  if (heading) {
    return heading.line;
  }
  const attribute = new RegExp(`\\b(?:id|name)\\s*=\\s*["']${escapeRegExp(fragment)}["']`);
  const index = markdown.split(/\r?\n/).findIndex((line) => attribute.test(line));
  return index >= 0 ? index : undefined;
}
