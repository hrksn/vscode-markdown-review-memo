import * as vscode from 'vscode';
import * as path from 'node:path';
import { findHeadingLine, render, type TocEntry } from './renderer';
import { MemoStore } from './memoStore';
import { resolveMemos } from './memoAnchor';
import {
  findBuiltInTheme,
  findTheme,
  isDarkUiTheme,
  loadThemeColors,
  type ThemeColors,
} from './themeCatalog';

interface PreviewSettings {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  breaks: boolean;
  allowHtml: boolean;
  allowRemoteContent: boolean;
  confirmExternalLinks: boolean;
  theme: string;
  showToc: boolean;
  scrollSync: boolean;
  openInNewColumn: boolean;
  codeTheme: 'auto' | 'light' | 'dark';
}

/** WebView → 拡張機能 のメッセージ */
type InboundMessage =
  | { type: 'ready' }
  | { type: 'scrolled'; line: number }
  | { type: 'openLink'; href: string }
  | { type: 'describeLink'; id: number; href: string }
  | { type: 'addMemo'; line: number; body: string }
  | { type: 'updateMemo'; id: string; body: string }
  | { type: 'removeMemo'; id: string }
  | { type: 'moveMemo'; ids: string[]; line: number };

const UPDATE_DEBOUNCE_MS = 150;
/** これより大きいファイルは、ホバー時に見出しの有無を調べない */
const HEADING_CHECK_MAX_BYTES = 2 * 1024 * 1024;

/** プレビューを作るときの指定。 */
interface CreateOptions {
  /** 開いたあとに表示する見出し（リンクの # 以降をデコードしたもの） */
  fragment?: string;
  /**
   * エディタに出ていないドキュメントでもプレビューを保つか。
   * VS Code は、拡張機能が開いただけでエディタに出ていないドキュメントを
   * 3 分ほどで閉じる。そのままではプレビューも一緒に消えるため、閉じられたら開き直す。
   */
  keepAlive?: boolean;
  /** true ならフォーカスを今の場所に残す */
  preserveFocus?: boolean;
}

/** プレビュー内のリンクの行き先。 */
type LinkTarget =
  | { kind: 'external'; href: string }
  /** fragment は # 以降をデコードしたもの。無ければ空文字 */
  | { kind: 'file'; uri: vscode.Uri; fragment: string };

/** %E8%A9%B3 のようにエンコードされた部分を戻す。壊れた並びはそのまま返す。 */
function safeDecode(text: string, decode: (text: string) => string = decodeURIComponent): string {
  try {
    return decode(text);
  } catch {
    return text;
  }
}

function isMarkdownPath(filePath: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(filePath);
}

function readSettings(): PreviewSettings {
  const config = vscode.workspace.getConfiguration('markdownReviewMemo.preview');
  return {
    fontFamily: config.get('fontFamily', 'sans-serif'),
    fontSize: config.get('fontSize', 15),
    lineHeight: config.get('lineHeight', 1.8),
    maxWidth: config.get('maxWidth', 900),
    breaks: config.get('breaks', false),
    allowHtml: config.get('allowHtml', true),
    allowRemoteContent: config.get('allowRemoteContent', false),
    confirmExternalLinks: config.get('confirmExternalLinks', true),
    theme: (config.get('theme', '') ?? '').trim(),
    showToc: config.get('showToc', true),
    scrollSync: config.get('scrollSync', true),
    openInNewColumn: config.get('openInNewColumn', true),
    codeTheme: config.get('codeTheme', 'auto'),
  };
}

function isDarkTheme(): boolean {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
}

function createNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

export class PreviewPanel {
  public static readonly viewType = 'markdownReviewMemo.preview';
  /** ドキュメント URI ごとに、開いているプレビューを保持する（同じファイルを複数枚開ける）。 */
  private static readonly panels = new Map<string, PreviewPanel[]>();

  private readonly disposables: vscode.Disposable[] = [];
  private updateTimer: NodeJS.Timeout | undefined;
  /** WebView 発のスクロールでエディタを動かした直後は、その反射を無視する */
  private suppressEditorSyncUntil = 0;
  private webviewReady = false;
  private disposed = false;
  /** 右クリックメニューから、どのプレビューで操作されたかを見分けるための番号 */
  private readonly id = createNonce();
  /** WebView の準備ができたら表示する見出し */
  private pendingFragment: string | undefined;
  private readonly keepAlive: boolean;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly store: MemoStore,
    private document: vscode.TextDocument,
    /**
     * エディタとスクロールを同期するか。
     * 2 枚目以降は false。離れた 2 箇所を並べて見るのが目的なので、
     * 両方が追従すると片方を動かしたときにもう片方も動いて用をなさない。
     */
    private readonly syncScroll: boolean,
    options: CreateOptions = {}
  ) {
    this.pendingFragment = options.fragment || undefined;
    this.keepAlive = options.keepAlive === true;
    this.panel.webview.html = this.buildHtml();

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      (message: InboundMessage) => this.handleMessage(message),
      null,
      this.disposables
    );

    vscode.workspace.onDidChangeTextDocument(
      (event) => {
        if (event.document.uri.toString() === this.document.uri.toString()) {
          this.scheduleUpdate();
        }
      },
      null,
      this.disposables
    );

    vscode.workspace.onDidSaveTextDocument(
      (saved) => {
        if (saved.uri.toString() === this.document.uri.toString()) {
          void this.persistResolvedAnchors();
        }
      },
      null,
      this.disposables
    );

    vscode.workspace.onDidCloseTextDocument(
      (closed) => {
        if (closed.uri.toString() !== this.document.uri.toString()) {
          return;
        }
        if (this.keepAlive) {
          void this.reopenDocument();
          return;
        }
        this.panel.dispose();
      },
      null,
      this.disposables
    );

    vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (!event.affectsConfiguration('markdownReviewMemo.preview')) {
          return;
        }
        // CSP は HTML に埋め込んでいるため、外部読み込みの可否が変わったら作り直す
        if (event.affectsConfiguration('markdownReviewMemo.preview.allowRemoteContent')) {
          this.webviewReady = false;
          this.panel.webview.html = this.buildHtml();
          return;
        }
        this.postSettings();
        this.update();
      },
      null,
      this.disposables
    );

    vscode.window.onDidChangeActiveColorTheme(() => this.postSettings(), null, this.disposables);

    vscode.window.onDidChangeTextEditorVisibleRanges(
      (event) => {
        if (event.textEditor.document.uri.toString() === this.document.uri.toString()) {
          this.syncPreviewScroll(event.visibleRanges);
        }
      },
      null,
      this.disposables
    );
  }

  /** 今プレビューが置かれている列。 */
  private static previewColumns(): number[] {
    const columns: number[] = [];
    for (const previews of PreviewPanel.panels.values()) {
      for (const preview of previews) {
        if (typeof preview.panel.viewColumn === 'number') {
          columns.push(preview.panel.viewColumn);
        }
      }
    }
    return columns;
  }

  /** 既にあるプレビューの右隣。並べて見るための列。 */
  private static nextColumn(fallback: vscode.ViewColumn): vscode.ViewColumn {
    const columns = PreviewPanel.previewColumns();
    if (columns.length === 0) {
      return fallback;
    }
    // ViewColumn は 9 までしか無いので、それ以上は増やさない
    return Math.min(Math.max(...columns) + 1, 9) as vscode.ViewColumn;
  }

  /** 既にプレビューが置かれている一番左の列。1 つにまとめるための列。 */
  private static sharedColumn(fallback: vscode.ViewColumn): vscode.ViewColumn {
    const columns = PreviewPanel.previewColumns();
    return columns.length === 0 ? fallback : (Math.min(...columns) as vscode.ViewColumn);
  }

  /**
   * プレビューを開く。
   * 既定（openInNewColumn）では、同じファイルでも開くたびに右隣の列へ 1 枚増やす。
   * off のときはプレビューを 1 つの列にまとめ、同じファイルなら 2 枚目を作らず手前に出す。
   */
  public static show(
    extensionUri: vscode.Uri,
    store: MemoStore,
    document: vscode.TextDocument,
    viewColumn: vscode.ViewColumn
  ): PreviewPanel {
    if (readSettings().openInNewColumn) {
      return PreviewPanel.create(extensionUri, store, document, PreviewPanel.nextColumn(viewColumn));
    }

    const existing = PreviewPanel.panels.get(document.uri.toString());
    if (existing && existing.length > 0) {
      // 列を渡すとパネルが移動してしまうので、今いる場所で手前に出すだけにする
      existing[0].panel.reveal(undefined, true);
      return existing[0];
    }
    // 別のファイルでも、既にプレビューがある列へ入れて列を増やさない
    return PreviewPanel.create(extensionUri, store, document, PreviewPanel.sharedColumn(viewColumn));
  }

  private static create(
    extensionUri: vscode.Uri,
    store: MemoStore,
    document: vscode.TextDocument,
    viewColumn: vscode.ViewColumn,
    options: CreateOptions = {}
  ): PreviewPanel {
    const key = document.uri.toString();
    const siblings = PreviewPanel.panels.get(key) ?? [];
    const isFirst = siblings.length === 0;
    const name = path.basename(document.fileName);

    const panel = vscode.window.createWebviewPanel(
      PreviewPanel.viewType,
      isFirst ? `プレビュー: ${name}` : `プレビュー: ${name} (${siblings.length + 1})`,
      { viewColumn, preserveFocus: options.preserveFocus ?? true },
      {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: true,
        localResourceRoots: PreviewPanel.resourceRoots(extensionUri, document),
      }
    );

    const preview = new PreviewPanel(panel, extensionUri, store, document, isFirst, options);
    PreviewPanel.panels.set(key, [...siblings, preview]);
    return preview;
  }

  /** 右クリックメニューで操作されたプレビュー。 */
  public static byId(id: string): PreviewPanel | undefined {
    for (const previews of PreviewPanel.panels.values()) {
      const found = previews.find((preview) => preview.id === id);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  /**
   * VS Code 再起動後に復元されたパネルを、元のドキュメントに繋ぎ直す。
   * keepAlive は、右クリックで新しいタブとして開いたプレビューを、復元後も同じ扱いにするため。
   */
  public static revive(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    store: MemoStore,
    document: vscode.TextDocument,
    keepAlive = false
  ): void {
    const key = document.uri.toString();
    const siblings = PreviewPanel.panels.get(key) ?? [];
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: PreviewPanel.resourceRoots(extensionUri, document),
    };
    const preview = new PreviewPanel(panel, extensionUri, store, document, siblings.length === 0, {
      keepAlive,
    });
    PreviewPanel.panels.set(key, [...siblings, preview]);
  }

  /** 現在アクティブなプレビュー（複数開いていれば表示中のもの）を返す。 */
  public static active(): PreviewPanel | undefined {
    for (const previews of PreviewPanel.panels.values()) {
      for (const preview of previews) {
        if (preview.panel.active) {
          return preview;
        }
      }
    }
    return undefined;
  }

  public static any(): PreviewPanel | undefined {
    for (const previews of PreviewPanel.panels.values()) {
      if (previews.length > 0) {
        return previews[0];
      }
    }
    return undefined;
  }

  private static resourceRoots(
    extensionUri: vscode.Uri,
    document: vscode.TextDocument
  ): vscode.Uri[] {
    const roots = [vscode.Uri.joinPath(extensionUri, 'media')];
    if (document.uri.scheme === 'file') {
      roots.push(vscode.Uri.file(path.dirname(document.uri.fsPath)));
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      roots.push(folder.uri);
    }
    return roots;
  }

  public toggleToc(): void {
    const config = vscode.workspace.getConfiguration('markdownReviewMemo.preview');
    const current = config.get('showToc', true);
    void config.update('showToc', !current, vscode.ConfigurationTarget.Global);
  }

  private handleMessage(message: InboundMessage): void {
    switch (message.type) {
      case 'ready':
        this.webviewReady = true;
        void this.panel.webview.postMessage({
          type: 'documentUri',
          uri: this.document.uri.toString(),
          previewId: this.id,
          keepAlive: this.keepAlive,
        });
        this.postSettings();
        this.update();
        if (this.pendingFragment) {
          void this.panel.webview.postMessage({ type: 'revealFragment', fragment: this.pendingFragment });
          this.pendingFragment = undefined;
        }
        break;
      case 'scrolled':
        this.revealEditorLine(message.line);
        break;
      case 'openLink':
        void this.openLink(message.href);
        break;
      case 'describeLink':
        void this.describeLink(message.id, message.href);
        break;
      case 'addMemo':
        void this.mutateMemos((store) =>
          store.add(this.document.uri, this.document.getText(), message.line, message.body)
        );
        break;
      case 'updateMemo':
        void this.mutateMemos((store) => store.update(this.document.uri, message.id, message.body));
        break;
      case 'removeMemo':
        void this.mutateMemos((store) => store.remove(this.document.uri, message.id));
        break;
      case 'moveMemo':
        void this.mutateMemos((store) =>
          store.move(this.document.uri, this.document.getText(), message.ids, message.line)
        );
        break;
    }
  }

  /** ワークスペース（無ければ対象ファイルのあるディレクトリ）の内側か。 */
  private isInsideWorkspace(uri: vscode.Uri): boolean {
    if (vscode.workspace.getWorkspaceFolder(uri)) {
      return true;
    }
    const base = path.dirname(this.document.uri.fsPath);
    const relative = path.relative(base, uri.fsPath);
    return relative.length === 0 || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  private async confirm(detail: string, message: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
      message,
      { modal: true, detail },
      '開く'
    );
    return choice === '開く';
  }

  /**
   * リンクの行き先を求める。
   * markdown-it は日本語などを %E8%A9%B3 の形にエンコードして href に入れるため、
   * パスと # 以降をそれぞれデコードしてから使う。
   */
  private resolveLink(href: string): LinkTarget {
    if (/^(https?|mailto):/i.test(href)) {
      return { kind: 'external', href };
    }
    const hashIndex = href.indexOf('#');
    const beforeHash = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
    const fragment = hashIndex >= 0 ? safeDecode(href.slice(hashIndex + 1)) : '';
    const target = safeDecode(beforeHash.split('?')[0]);
    if (target.length === 0) {
      // 「#見出し」だけのリンクは、このファイルの中を指す
      return { kind: 'file', uri: this.document.uri, fragment };
    }
    const base = path.dirname(this.document.uri.fsPath);
    return { kind: 'file', uri: vscode.Uri.file(path.resolve(base, target)), fragment };
  }

  /** ワークスペースからの相対パス。ワークスペースの外なら絶対パス。 */
  private displayPath(uri: vscode.Uri): string {
    return vscode.workspace.asRelativePath(uri);
  }

  /** エディタで開いていれば未保存の内容を、開いていなければファイルの内容を返す。 */
  private async readText(uri: vscode.Uri): Promise<string> {
    const open = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === uri.toString()
    );
    if (open) {
      return open.getText();
    }
    return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
  }

  /** ホバーで出す内容。label は行き先のパス、problem はクリックしても辿れない理由。 */
  private async inspectLink(href: string): Promise<{ label: string; problem: string | null }> {
    const target = this.resolveLink(href);
    if (target.kind === 'external') {
      // ホスト名は xn-- の形のまま残し、パスの %E3%83%91 などだけを戻す
      return { label: safeDecode(target.href, decodeURI), problem: null };
    }

    const label = this.displayPath(target.uri) + (target.fragment ? `#${target.fragment}` : '');
    if (target.uri.toString() === this.document.uri.toString()) {
      // このファイル自身。未保存（Untitled）でも調べられるよう、ファイルではなく本文を見る
      const found =
        !target.fragment || findHeadingLine(this.document.getText(), target.fragment) !== undefined;
      return { label, problem: found ? null : `見出し「${target.fragment}」が見つかりません` };
    }
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(target.uri);
    } catch {
      return { label, problem: 'ファイルが見つかりません' };
    }
    if (stat.type & vscode.FileType.Directory) {
      return { label, problem: 'フォルダのため開けません' };
    }
    if (target.fragment && isMarkdownPath(target.uri.fsPath) && stat.size <= HEADING_CHECK_MAX_BYTES) {
      try {
        if (findHeadingLine(await this.readText(target.uri), target.fragment) === undefined) {
          return { label, problem: `見出し「${target.fragment}」が見つかりません` };
        }
      } catch {
        // 読めないときは、見出しの有無を言わずにパスだけ出す
      }
    }
    return { label, problem: null };
  }

  private async describeLink(id: number, href: string): Promise<void> {
    const info = await this.inspectLink(href);
    void this.panel.webview.postMessage({ type: 'linkInfo', id, ...info });
  }

  /**
   * リンク先のファイルを TextDocument として開く。エディタにはまだ出さない。
   * ワークスペースの外なら確認し、見つからない・開けないときは知らせて undefined を返す。
   */
  private async openLinkedDocument(resolved: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    if (
      readSettings().confirmExternalLinks &&
      !this.isInsideWorkspace(resolved) &&
      !(await this.confirm(resolved.fsPath, 'ワークスペースの外にあるファイルを開こうとしています。'))
    ) {
      return undefined;
    }

    const label = this.displayPath(resolved);
    try {
      await vscode.workspace.fs.stat(resolved);
    } catch {
      vscode.window.showWarningMessage(`リンク先のファイルが見つかりません: ${label}`);
      return undefined;
    }
    try {
      return await vscode.workspace.openTextDocument(resolved);
    } catch {
      vscode.window.showWarningMessage(`リンク先を開けませんでした: ${label}`);
      return undefined;
    }
  }

  private async openLink(href: string): Promise<void> {
    const target = this.resolveLink(href);

    if (target.kind === 'external') {
      if (
        readSettings().confirmExternalLinks &&
        !(await this.confirm(target.href, 'プレビューの外部リンクを開こうとしています。'))
      ) {
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(target.href));
      return;
    }

    // 相対パスのリンクはファイルとして開く
    const resolved = target.uri;
    const opened = await this.openLinkedDocument(resolved);
    if (!opened) {
      return;
    }
    let editor: vscode.TextEditor;
    try {
      editor = await vscode.window.showTextDocument(opened, vscode.ViewColumn.One);
    } catch {
      vscode.window.showWarningMessage(`リンク先を開けませんでした: ${this.displayPath(resolved)}`);
      return;
    }

    // # 以降を見出しとして扱うのは Markdown だけ
    if (
      !target.fragment ||
      !(editor.document.languageId === 'markdown' || isMarkdownPath(resolved.fsPath))
    ) {
      return;
    }
    const line = findHeadingLine(editor.document.getText(), target.fragment);
    if (line === undefined) {
      vscode.window.showWarningMessage(
        `見出し「${target.fragment}」が ${path.basename(resolved.fsPath)} に見つかりませんでした。`
      );
      return;
    }
    const position = new vscode.Position(line, 0);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.AtTop);
  }

  /**
   * 右クリックメニューの「リンク先を新しいタブで開く」。
   * Markdown はこのプレビューと同じ列に、新しいタブのプレビューとして開く（今のプレビューは残る）。
   * Markdown 以外は、エディタの新しいタブで開く（仮のタブにしないので、次に開いたもので置き換わらない）。
   */
  public async openLinkInNewTab(href: string): Promise<void> {
    const target = this.resolveLink(href);
    if (target.kind === 'external') {
      await this.openLink(href);
      return;
    }
    const opened = await this.openLinkedDocument(target.uri);
    if (!opened) {
      return;
    }

    if (opened.languageId === 'markdown' || isMarkdownPath(target.uri.fsPath)) {
      if (target.fragment && findHeadingLine(opened.getText(), target.fragment) === undefined) {
        vscode.window.showWarningMessage(
          `見出し「${target.fragment}」が ${path.basename(target.uri.fsPath)} に見つかりませんでした。`
        );
      }
      PreviewPanel.create(
        this.extensionUri,
        this.store,
        opened,
        this.panel.viewColumn ?? vscode.ViewColumn.Active,
        { fragment: target.fragment, keepAlive: true, preserveFocus: false }
      );
      return;
    }

    try {
      await vscode.window.showTextDocument(opened, { viewColumn: vscode.ViewColumn.One, preview: false });
    } catch {
      vscode.window.showWarningMessage(`リンク先を開けませんでした: ${this.displayPath(target.uri)}`);
    }
  }

  /** エディタに出ていないため VS Code に閉じられたドキュメントを開き直し、プレビューを保つ。 */
  private async reopenDocument(): Promise<void> {
    try {
      const reopened = await vscode.workspace.openTextDocument(this.document.uri);
      if (this.disposed) {
        return;
      }
      this.document = reopened;
      this.update();
    } catch {
      // ファイルが消えたなど、開き直せないときはプレビューも閉じる
      if (!this.disposed) {
        this.panel.dispose();
      }
    }
  }

  private revealEditorLine(line: number): void {
    if (!this.syncScroll) {
      return;
    }
    const editor = vscode.window.visibleTextEditors.find(
      (candidate) => candidate.document.uri.toString() === this.document.uri.toString()
    );
    if (!editor) {
      return;
    }
    const clamped = Math.max(0, Math.min(line, editor.document.lineCount - 1));
    this.suppressEditorSyncUntil = Date.now() + 400;
    editor.revealRange(
      new vscode.Range(clamped, 0, clamped, 0),
      vscode.TextEditorRevealType.AtTop
    );
  }

  private syncPreviewScroll(ranges: readonly vscode.Range[]): void {
    if (!this.syncScroll || !this.webviewReady || Date.now() < this.suppressEditorSyncUntil) {
      return;
    }
    if (!readSettings().scrollSync || ranges.length === 0) {
      return;
    }
    void this.panel.webview.postMessage({ type: 'scrollToLine', line: ranges[0].start.line });
  }

  private scheduleUpdate(): void {
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
    }
    this.updateTimer = setTimeout(() => this.update(), UPDATE_DEBOUNCE_MS);
  }

  private postSettings(): void {
    void this.postSettingsAsync();
  }

  private async postSettingsAsync(): Promise<void> {
    const settings = readSettings();

    // プレビュー専用テーマが指定されていれば、その配色を読み込んで送る。
    // 未指定なら colors は null で、WebView は VS Code のテーマ変数に戻る。
    let colors: ThemeColors | undefined;
    let previewDark = isDarkTheme();
    const builtIn = settings.theme.length > 0 ? findBuiltInTheme(settings.theme) : undefined;
    if (builtIn) {
      colors = builtIn.colors;
      previewDark = builtIn.dark;
    } else if (settings.theme.length > 0) {
      const theme = findTheme(settings.theme);
      if (theme) {
        colors = await loadThemeColors(theme);
        if (colors) {
          previewDark = isDarkUiTheme(theme.uiTheme);
        } else {
          vscode.window.showWarningMessage(
            `テーマ「${settings.theme}」の配色を読み込めませんでした。エディタのテーマを使います。`
          );
        }
      } else {
        vscode.window.showWarningMessage(
          `テーマ「${settings.theme}」が見つかりません。エディタのテーマを使います。`
        );
      }
    }

    void this.panel.webview.postMessage({
      type: 'settings',
      // 2 枚目以降はプレビュー側からエディタへの通知も止める
      settings: { ...settings, scrollSync: settings.scrollSync && this.syncScroll },
      colors: colors ?? null,
      dark: settings.codeTheme === 'auto' ? previewDark : settings.codeTheme === 'dark',
    });
  }

  private async mutateMemos(
    operation: (store: MemoStore) => Promise<unknown>
  ): Promise<void> {
    try {
      await operation(this.store);
    } catch (error) {
      vscode.window.showErrorMessage(`メモを保存できませんでした: ${String(error)}`);
      this.store.invalidate(this.document.uri);
    }
    await this.postMemos();
  }

  /** 現在の本文にメモを照合して WebView へ送る。 */
  private async postMemos(): Promise<void> {
    if (!this.webviewReady) {
      return;
    }
    const memos = await this.store.load(this.document.uri);
    const resolved = resolveMemos(memos, this.document.getText());
    void this.panel.webview.postMessage({ type: 'memos', memos: resolved });
  }

  /**
   * 解決できた行をメモ側へ書き戻す。編集のたびに書くと保存が頻発するため、
   * ドキュメントの保存時にだけ実行する。
   */
  private async persistResolvedAnchors(): Promise<void> {
    const text = this.document.getText();
    const memos = await this.store.load(this.document.uri);
    if (memos.length === 0) {
      return;
    }
    await this.store.syncResolvedLines(this.document.uri, text, resolveMemos(memos, text));
  }

  public update(): void {
    if (!this.webviewReady) {
      return;
    }
    const webview = this.panel.webview;
    const baseDir = path.dirname(this.document.uri.fsPath);

    const result = render(this.document.getText(), {
      breaks: readSettings().breaks,
      allowHtml: readSettings().allowHtml,
      resolveResource: (src) => {
        if (/^(https?:|data:|vscode-|\/\/)/i.test(src)) {
          return src;
        }
        try {
          const resolved = vscode.Uri.file(path.resolve(baseDir, decodeURIComponent(src)));
          return webview.asWebviewUri(resolved).toString();
        } catch {
          return src;
        }
      },
    });

    void webview.postMessage({
      type: 'update',
      html: result.html,
      toc: result.toc satisfies TocEntry[],
    });
    void this.postMemos();
  }

  private buildHtml(): string {
    const webview = this.panel.webview;
    const nonce = createNonce();
    const asset = (name: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', name)).toString();

    // 外部読み込みを許さない間は https: を含めない。
    // これを含めると、本文中の <img src="https://..."> だけで
    // 「いつ開いたか」を相手のサーバーに知らせてしまう。
    const remote = readSettings().allowRemoteContent ? ' https:' : '';
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data:${remote}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}${remote}`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('preview.css')}">
<link rel="stylesheet" href="${asset('highlight-light.css')}" id="hljs-light">
<link rel="stylesheet" href="${asset('highlight-dark.css')}" id="hljs-dark" disabled>
<title>Markdown Preview</title>
</head>
<body>
<div class="layout">
  <nav class="toc" id="toc" aria-label="目次"></nav>
  <div class="main">
    <div class="orphans" id="orphans" hidden></div>
    <main class="content" id="content" tabindex="0"></main>
  </div>
</div>
<div class="memo-popover" id="memo-popover" hidden></div>
<div class="move-hint" id="move-hint" hidden></div>
<div class="link-tip" id="link-tip" role="tooltip" hidden></div>
<script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    this.disposed = true;
    const key = this.document.uri.toString();
    const remaining = (PreviewPanel.panels.get(key) ?? []).filter((preview) => preview !== this);
    if (remaining.length === 0) {
      PreviewPanel.panels.delete(key);
    } else {
      PreviewPanel.panels.set(key, remaining);
    }
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
    }
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}
