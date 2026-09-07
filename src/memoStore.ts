import * as vscode from 'vscode';
import * as path from 'node:path';
import { createAnchor, type Memo, type ResolvedMemo } from './memoAnchor';

const STORAGE_DIR = '.markdown-review-memo';

interface MemoFile {
  version: 1;
  memos: Memo[];
}

/** メモを JSON ファイルとして読み書きする。本文の Markdown には一切触らない。 */
export class MemoStore {
  private readonly cache = new Map<string, Memo[]>();

  public storageUri(documentUri: vscode.Uri): vscode.Uri {
    const folder = vscode.workspace.getWorkspaceFolder(documentUri);
    if (folder) {
      const relative = path.relative(folder.uri.fsPath, documentUri.fsPath);
      return vscode.Uri.joinPath(folder.uri, STORAGE_DIR, `${relative}.json`);
    }
    // ワークスペース外のファイルは、そのファイルの隣に置く
    const dir = path.dirname(documentUri.fsPath);
    return vscode.Uri.file(path.join(dir, STORAGE_DIR, `${path.basename(documentUri.fsPath)}.json`));
  }

  public async load(documentUri: vscode.Uri): Promise<Memo[]> {
    const key = documentUri.toString();
    const cached = this.cache.get(key);
    if (cached) {
      return cached;
    }
    let memos: Memo[] = [];
    try {
      const raw = await vscode.workspace.fs.readFile(this.storageUri(documentUri));
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as MemoFile;
      memos = Array.isArray(parsed.memos) ? parsed.memos : [];
    } catch {
      // ファイルが無い場合はメモ 0 件として扱う
    }
    this.cache.set(key, memos);
    return memos;
  }

  public async save(documentUri: vscode.Uri, memos: Memo[]): Promise<void> {
    this.cache.set(documentUri.toString(), memos);
    const target = this.storageUri(documentUri);
    if (memos.length === 0) {
      try {
        await vscode.workspace.fs.delete(target);
      } catch {
        // 元から無ければ何もしない
      }
      return;
    }
    const payload: MemoFile = { version: 1, memos };
    const body = new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`);
    await vscode.workspace.fs.createDirectory(
      vscode.Uri.joinPath(target, '..')
    );
    await vscode.workspace.fs.writeFile(target, body);
  }

  /** メモを追加し、保存後の一覧を返す。 */
  public async add(
    documentUri: vscode.Uri,
    documentText: string,
    line: number,
    body: string
  ): Promise<Memo[]> {
    const memos = [...(await this.load(documentUri))];
    const now = new Date().toISOString();
    memos.push({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      body,
      anchor: createAnchor(documentText, line),
      createdAt: now,
      updatedAt: now,
    });
    await this.save(documentUri, memos);
    return memos;
  }

  public async update(documentUri: vscode.Uri, id: string, body: string): Promise<Memo[]> {
    const memos = (await this.load(documentUri)).map((memo) =>
      memo.id === id ? { ...memo, body, updatedAt: new Date().toISOString() } : memo
    );
    await this.save(documentUri, memos);
    return memos;
  }

  public async remove(documentUri: vscode.Uri, id: string): Promise<Memo[]> {
    const memos = (await this.load(documentUri)).filter((memo) => memo.id !== id);
    await this.save(documentUri, memos);
    return memos;
  }

  /**
   * メモを別の行へ移す。アンカーを移動先の行で作り直す。
   * 行のマーカーをドラッグしたときはその行のメモをまとめて渡す。
   */
  public async move(
    documentUri: vscode.Uri,
    documentText: string,
    ids: string[],
    line: number
  ): Promise<Memo[]> {
    const targets = new Set(ids);
    const now = new Date().toISOString();
    const memos = (await this.load(documentUri)).map((memo) =>
      targets.has(memo.id)
        ? { ...memo, anchor: createAnchor(documentText, line), updatedAt: now }
        : memo
    );
    await this.save(documentUri, memos);
    return memos;
  }

  /** 解決できた行を次回の探索起点として書き戻す（本文編集への追随）。 */
  public async syncResolvedLines(
    documentUri: vscode.Uri,
    documentText: string,
    resolved: ResolvedMemo[]
  ): Promise<void> {
    const memos = await this.load(documentUri);
    let changed = false;
    const next = memos.map((memo) => {
      const match = resolved.find((item) => item.id === memo.id);
      if (!match || match.line === null || match.line === memo.anchor.line) {
        return memo;
      }
      changed = true;
      return { ...memo, anchor: createAnchor(documentText, match.line) };
    });
    if (changed) {
      await this.save(documentUri, next);
    }
  }

  public invalidate(documentUri: vscode.Uri): void {
    this.cache.delete(documentUri.toString());
  }
}
