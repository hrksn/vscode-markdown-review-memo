import * as vscode from 'vscode';
import { PreviewPanel } from './previewPanel';
import { MemoStore } from './memoStore';
import { allDefinedThemes, listThemes } from './themeCatalog';

function activeMarkdownDocument(): vscode.TextDocument | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === 'markdown') {
    return editor.document;
  }
  return vscode.window.visibleTextEditors.find(
    (candidate) => candidate.document.languageId === 'markdown'
  )?.document;
}

function openPreview(
  context: vscode.ExtensionContext,
  store: MemoStore,
  viewColumn: vscode.ViewColumn
): void {
  const document = activeMarkdownDocument();
  if (!document) {
    vscode.window.showInformationMessage('Markdown ファイルを開いた状態で実行してください。');
    return;
  }
  PreviewPanel.show(context.extensionUri, store, document, viewColumn);
}

export function activate(context: vscode.ExtensionContext): void {
  const store = new MemoStore();

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownReviewMemo.openPreview', () => {
      openPreview(context, store, vscode.ViewColumn.Active);
    }),
    vscode.commands.registerCommand('markdownReviewMemo.openPreviewToSide', () => {
      openPreview(context, store, vscode.ViewColumn.Beside);
    }),
    vscode.commands.registerCommand('markdownReviewMemo.selectTheme', async () => {
      const config = vscode.workspace.getConfiguration('markdownReviewMemo.preview');
      const current = (config.get('theme', '') ?? '').trim();

      const items: Array<vscode.QuickPickItem & { value: string }> = [
        {
          label: 'エディタのテーマに追従',
          description: current === '' ? '（現在の設定）' : undefined,
          detail: 'VS Code のカラーテーマをそのまま使います',
          value: '',
        },
        {
          label: 'この拡張の配色',
          kind: vscode.QuickPickItemKind.Separator,
          value: '',
        },
        ...Object.entries(allDefinedThemes()).map(([key, theme]) => ({
          label: theme.label,
          description: current === key ? '（現在の設定）' : undefined,
          detail: `設定名: ${key}`,
          value: key,
        })),
        {
          label: 'インストール済みのテーマ',
          kind: vscode.QuickPickItemKind.Separator,
          value: '',
        },
        ...listThemes().map((theme) => ({
          label: theme.label,
          description: current === theme.label || current === theme.id ? '（現在の設定）' : undefined,
          detail: theme.extensionName,
          value: theme.label,
        })),
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: 'プレビューの配色',
        placeHolder: 'プレビューだけに使うカラーテーマを選びます',
        matchOnDetail: true,
      });
      if (!picked) {
        return;
      }
      await config.update('theme', picked.value, vscode.ConfigurationTarget.Global);
    }),

    // プレビュー内のリンクの右クリックメニューから呼ばれる。引数は WebView の data-vscode-context の値
    vscode.commands.registerCommand(
      'markdownReviewMemo.openLinkInNewTab',
      (context?: { href?: string; previewId?: string }) => {
        const preview =
          (context?.previewId ? PreviewPanel.byId(context.previewId) : undefined) ?? PreviewPanel.active();
        if (!preview || !context?.href) {
          return;
        }
        void preview.openLinkInNewTab(context.href);
      }
    ),

    vscode.commands.registerCommand('markdownReviewMemo.toggleToc', () => {
      const preview = PreviewPanel.active() ?? PreviewPanel.any();
      if (!preview) {
        vscode.window.showInformationMessage('プレビューが開かれていません。');
        return;
      }
      preview.toggleToc();
    })
  );

  // VS Code 再起動時に、開いていたプレビューを元のドキュメントで復元する
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(PreviewPanel.viewType, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
        const saved = state as { uri?: string; keepAlive?: boolean } | undefined;
        const uri = saved?.uri;
        if (!uri) {
          panel.dispose();
          return;
        }
        try {
          const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
          PreviewPanel.revive(panel, context.extensionUri, store, document, saved?.keepAlive === true);
        } catch {
          panel.dispose();
        }
      },
    })
  );
}

export function deactivate(): void {
  // 後始末は各 PreviewPanel の dispose に任せる
}
