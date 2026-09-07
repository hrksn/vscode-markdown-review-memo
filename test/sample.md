# Markdown Review Memo 動作確認

このファイルはプレビュー表示の確認用サンプルです。**太字**、*斜体*、`インラインコード`、~~打ち消し~~ が並びます。
日本語の長い文章でも行間と 1 行の長さが読みやすい範囲に収まるかを確認します。設計メモや議事録のように、日本語と英数字が混ざった文章でも視線が迷わないことが狙いです。

## 見出しの階層

### 第 3 レベル

#### 第 4 レベル

段落の直後にリストが来る場合の余白を確認します。

- 箇条書きの項目
- ネストの確認
  - 子の項目
  - もう 1 つの子
- [リンクつきの項目](https://example.com)

1. 番号付きリスト
2. 2 番目
3. 3 番目

## タスクリスト

- [ ] 未完了のタスク
- [x] 完了したタスク
- [ ] メモの一覧表示（今後の課題）

## コールアウト

> [!NOTE]
> 補足情報を目立たせます。

> [!WARNING]
> 注意が必要な内容です。

> [!CAUTION]
> 取り返しがつかない操作の警告です。

通常の引用は従来どおりの見た目です。

> これは普通の引用文です。
> 複数行にわたる引用も確認します。

## コードブロック

```ruby
# 貸出記録の集計（サンプル）
class LoanSummary
  def initialize(loans)
    @loans = loans
  end

  def total_days
    @loans.sum { |loan| (loan.returned_on - loan.borrowed_on).to_i }
  end
end
```

```typescript
export function slugify(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '-');
}
```

```
言語指定なしのブロック。
ハイライトはされません。
```

## 表

| 記法 | 書き方 | 表示のされ方 |
| --- | --- | --- |
| 強調 | `**太字**` | **太字** |
| コード | `` `inline_code` `` | `inline_code` |
| リンク | `[表示文字](URL)` | [表示文字](https://example.com) |
| 打ち消し | `~~取り消し~~` | ~~取り消し~~ |

長い識別子を含む表で、列幅が偏らないかも確認します。

| 設定キー | 既定値 | 説明 |
| --- | --- | --- |
| `markdownReviewMemo.preview.lineHeight` | `1.9` | 行の高さ。日本語は 1.7〜2.0 が読みやすい範囲です |
| `markdownReviewMemo.preview.allowRemoteContent` | `false` | 外部の画像・フォントを読み込むかどうか。既定では読み込みません |
| `markdownReviewMemo.preview.openInNewColumn` | `true` | プレビューを開くたびに新しい列へ開くかどうか |

## 水平線とリンク

---

外部リンク: [Visual Studio Code](https://code.visualstudio.com/)

## 長い文章

拡張機能のプレビューは、エディタとスクロール位置が同期します。エディタ側をスクロールするとプレビューが追従し、プレビュー側をスクロールするとエディタが追従します。同期の基準には各ブロック要素へ埋め込んだ `data-line` 属性を使っており、行ごとに残したメモとソース行を結びつける土台も兼ねています。

最後の見出しまでスクロールできることを確認するための段落です。
