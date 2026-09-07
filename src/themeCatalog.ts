import * as vscode from 'vscode';

export interface ThemeInfo {
  /** 設定に保存する識別子。VS Code の workbench.colorTheme と同じ値。 */
  id: string;
  label: string;
  uiTheme: string;
  path: vscode.Uri;
  extensionName: string;
}

/** WebView に渡す配色。CSS 変数名 → 色。 */
export type ThemeColors = Record<string, string>;

const MAX_INCLUDE_DEPTH = 8;

/**
 * この拡張が持つ配色。長文の日本語を読むことを優先して組んでいる。
 * - 白は純白を避けてわずかに落とし、黒は純黒を避けて明度を上げる（どちらも眩しさとハレーションを抑えるため）
 * - 本文とリンクは背景に対して 5:1 以上のコントラストを確保する
 */
export interface ThemeDefinition {
  label: string;
  dark: boolean;
  colors: ThemeColors;
}

export const BUILT_IN_THEMES: Record<string, ThemeDefinition> = {
  paper: {
    label: 'Paper（白系・この拡張の配色）',
    dark: false,
    colors: {
      '--bg': '#f3f6f8',
      '--fg': '#24323d',
      '--link': '#0b7285',
      '--link-active': '#075766',
      '--border-soft': '#dce4e9',
      '--code-bg': '#ffffff',
      '--muted': '#5c6b78',
      '--hover-bg': '#e7f5f7',
      '--row-alt-bg': '#f8fafb',
      '--widget-bg': '#ffffff',
      '--input-bg': '#ffffff',
      '--input-fg': '#24323d',
      '--input-border': '#dce4e9',
      '--button-bg': '#0b7285',
      '--button-fg': '#ffffff',
      '--button-secondary-bg': '#e7f5f7',
      '--button-secondary-fg': '#075766',
      '--scrollbar': 'rgba(36, 50, 61, 0.22)',
      '--scrollbar-hover': 'rgba(36, 50, 61, 0.38)',
      '--accent': '#0b7285',
      '--accent-soft': '#e7f5f7',
      '--accent-strong': '#075766',
      '--accent-border': 'rgba(11, 114, 133, 0.2)',
    },
  },
  ink: {
    label: 'Ink（黒系・この拡張の配色）',
    dark: true,
    colors: {
      '--bg': '#1b1d1f',
      '--fg': '#d6d8da',
      '--link': '#6fb3f2',
      '--link-active': '#8cc4f7',
      '--border-soft': '#34383c',
      '--code-bg': '#24272a',
      '--muted': '#9aa0a6',
      '--hover-bg': '#2a2e32',
      '--row-alt-bg': '#212427',
      '--widget-bg': '#232629',
      '--input-bg': '#232629',
      '--input-fg': '#d6d8da',
      '--input-border': '#3d4247',
      '--button-bg': '#3573cc',
      '--button-fg': '#ffffff',
      '--button-secondary-bg': '#2a2e32',
      '--button-secondary-fg': '#d6d8da',
      '--scrollbar': 'rgba(255, 255, 255, 0.20)',
      '--scrollbar-hover': 'rgba(255, 255, 255, 0.35)',
      '--accent': '#65c3d0',
      '--accent-soft': '#15363d',
      '--accent-strong': '#8ad5df',
      '--accent-border': 'rgba(101, 195, 208, 0.28)',
    },
  },
  sepia: {
    label: 'Sepia（紙色・この拡張の配色）',
    dark: false,
    colors: {
      '--bg': '#f6eedd',
      '--fg': '#4a4034',
      '--link': '#175e7a',
      '--link-active': '#175e7a',
      '--border-soft': '#e0d3b8',
      '--code-bg': '#efe4cc',
      '--muted': '#6e6048',
      '--hover-bg': '#ede1c8',
      '--row-alt-bg': '#f1e8d4',
      '--widget-bg': '#fbf5e8',
      '--input-bg': '#fdf9ef',
      '--input-fg': '#4a4034',
      '--input-border': '#ddcfb2',
      '--button-bg': '#8a5a2b',
      '--button-fg': '#fdf9ef',
      '--button-secondary-bg': '#ede1c8',
      '--button-secondary-fg': '#4a4034',
      '--scrollbar': 'rgba(90, 70, 40, 0.28)',
      '--scrollbar-hover': 'rgba(90, 70, 40, 0.45)',
      '--accent': '#8a5a2b',
      '--accent-soft': '#ede1c8',
      '--accent-strong': '#6b4520',
      '--accent-border': 'rgba(138, 90, 43, 0.25)',
    },
  },
};

/** 色を 1 つも書かなくても破綻しないよう、明暗に応じた既定値を用意する。 */
function defaultColors(dark: boolean): ThemeColors {
  return toCssVariables({}, dark ? 'vs-dark' : 'vs');
}

/**
 * 設定 `markdownReviewMemo.preview.themes` で定義された配色を読む。
 * 同じ名前の組み込みテーマがあれば、書かれた色だけを上書きする（全色を書き写す必要はない）。
 */
export function configuredThemes(): Record<string, ThemeDefinition> {
  const configured = vscode.workspace
    .getConfiguration('markdownReviewMemo.preview')
    .get<Record<string, unknown>>('themes');
  const result: Record<string, ThemeDefinition> = {};
  if (!configured || typeof configured !== 'object') {
    return result;
  }

  for (const [key, value] of Object.entries(configured)) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const entry = value as { label?: unknown; dark?: unknown; colors?: unknown };
    const builtIn = BUILT_IN_THEMES[key];
    const dark = typeof entry.dark === 'boolean' ? entry.dark : (builtIn?.dark ?? false);
    const colors =
      entry.colors && typeof entry.colors === 'object'
        ? (entry.colors as Record<string, unknown>)
        : {};

    const merged: ThemeColors = { ...(builtIn?.colors ?? defaultColors(dark)) };
    for (const [name, color] of Object.entries(colors)) {
      if (typeof color === 'string' && color.length > 0) {
        merged[name.startsWith('--') ? name : `--${name}`] = color;
      }
    }

    result[key] = {
      label: typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : (builtIn?.label ?? key),
      dark,
      colors: merged,
    };
  }
  return result;
}

/** 組み込みと設定を合わせた一覧。同じ名前なら設定が勝つ。 */
export function allDefinedThemes(): Record<string, ThemeDefinition> {
  return { ...BUILT_IN_THEMES, ...configuredThemes() };
}

export function findBuiltInTheme(name: string): ThemeDefinition | undefined {
  return allDefinedThemes()[name];
}


/**
 * インストール済みの拡張が提供するカラーテーマを集める。
 * VS Code 同梱のテーマも拡張として登録されているので同じ経路で拾える。
 */
export function listThemes(): ThemeInfo[] {
  const themes: ThemeInfo[] = [];
  for (const extension of vscode.extensions.all) {
    const contributed = extension.packageJSON?.contributes?.themes;
    if (!Array.isArray(contributed)) {
      continue;
    }
    for (const entry of contributed) {
      if (typeof entry?.path !== 'string') {
        continue;
      }
      const label = typeof entry.label === 'string' ? entry.label : entry.id;
      if (!label) {
        continue;
      }
      themes.push({
        id: typeof entry.id === 'string' ? entry.id : label,
        label,
        uiTheme: typeof entry.uiTheme === 'string' ? entry.uiTheme : 'vs-dark',
        path: vscode.Uri.joinPath(extension.extensionUri, entry.path),
        extensionName: extension.packageJSON?.displayName ?? extension.id,
      });
    }
  }
  return themes.sort((a, b) => a.label.localeCompare(b.label));
}

/** 設定値（id または label）に一致するテーマを探す。 */
export function findTheme(nameOrId: string): ThemeInfo | undefined {
  const themes = listThemes();
  return (
    themes.find((theme) => theme.id === nameOrId) ??
    themes.find((theme) => theme.label === nameOrId)
  );
}

/**
 * テーマ JSON から行コメント・ブロックコメント・末尾カンマを取り除く。
 * "vscode://schemas/..." のような文字列を壊さないよう、文字列の内側は素通しする。
 */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
        out += char;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += char;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** include を辿って colors をマージする（親の色を子が上書きする）。 */
async function readColors(uri: vscode.Uri, depth = 0): Promise<ThemeColors> {
  if (depth > MAX_INCLUDE_DEPTH) {
    return {};
  }
  const raw = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  const json = JSON.parse(stripJsonComments(raw)) as {
    include?: string;
    colors?: ThemeColors;
  };

  let inherited: ThemeColors = {};
  if (typeof json.include === 'string') {
    try {
      inherited = await readColors(vscode.Uri.joinPath(uri, '..', json.include), depth + 1);
    } catch {
      // include 先が読めなくても、自分の colors だけで続行する
    }
  }
  return { ...inherited, ...(json.colors ?? {}) };
}

/**
 * VS Code が内部で持つ既定色は API から取れないため、
 * テーマが定義していないキーはここで補う。
 */
function fallbacks(dark: boolean) {
  return {
    bg: dark ? '#1f1f1f' : '#ffffff',
    fg: dark ? '#cccccc' : '#1f2328',
    link: dark ? '#4daafc' : '#005fb8',
    border: dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.16)',
    codeBg: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)',
    muted: dark ? '#9d9d9d' : '#59636e',
    hover: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    rowAlt: dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.03)',
    buttonBg: dark ? '#0078d4' : '#005fb8',
    buttonFg: '#ffffff',
    secondaryBg: dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.06)',
    scrollbar: dark ? 'rgba(121, 121, 121, 0.4)' : 'rgba(100, 100, 100, 0.4)',
    scrollbarHover: dark ? 'rgba(100, 100, 100, 0.7)' : 'rgba(100, 100, 100, 0.6)',
  };
}

/** テーマの colors をプレビューの CSS 変数に対応づける。 */
export function toCssVariables(colors: ThemeColors, uiTheme: string): ThemeColors {
  const dark = uiTheme === 'vs-dark' || uiTheme === 'hc-black';
  const base = fallbacks(dark);
  const pick = (keys: string[], fallback: string): string => {
    for (const key of keys) {
      const value = colors[key];
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
    return fallback;
  };

  const bg = pick(['editor.background'], base.bg);
  const fg = pick(['editor.foreground', 'foreground'], base.fg);
  const link = pick(['textLink.foreground'], base.link);
  const border = pick(['panel.border', 'editorGroup.border', 'contrastBorder'], base.border);
  const muted = pick(['descriptionForeground'], base.muted);
  const widgetBg = pick(['editorWidget.background', 'editor.background'], bg);

  return {
    '--bg': bg,
    '--fg': fg,
    '--link': link,
    '--link-active': pick(['textLink.activeForeground', 'textLink.foreground'], link),
    '--border-soft': border,
    '--code-bg': pick(['textCodeBlock.background', 'textBlockQuote.background'], base.codeBg),
    '--muted': muted,
    '--hover-bg': pick(['list.hoverBackground'], base.hover),
    '--row-alt-bg': pick(['list.hoverBackground'], base.rowAlt),
    '--widget-bg': widgetBg,
    '--input-bg': pick(['input.background'], widgetBg),
    '--input-fg': pick(['input.foreground'], fg),
    '--input-border': pick(['input.border'], border),
    '--button-bg': pick(['button.background'], base.buttonBg),
    '--button-fg': pick(['button.foreground'], base.buttonFg),
    '--button-secondary-bg': pick(['button.secondaryBackground'], base.secondaryBg),
    '--button-secondary-fg': pick(['button.secondaryForeground'], fg),
    '--scrollbar': pick(['scrollbarSlider.background'], base.scrollbar),
    '--scrollbar-hover': pick(['scrollbarSlider.hoverBackground'], base.scrollbarHover),
    // アクセントに相当する色はテーマに無いので、リンク色とコード背景で代用する
    '--accent': link,
    '--accent-soft': pick(['textCodeBlock.background', 'textBlockQuote.background'], base.codeBg),
    '--accent-strong': link,
    '--accent-border': border,
  };
}

export function isDarkUiTheme(uiTheme: string): boolean {
  return uiTheme === 'vs-dark' || uiTheme === 'hc-black';
}

/** 指定テーマの配色を読み込む。読めなければ undefined。 */
export async function loadThemeColors(theme: ThemeInfo): Promise<ThemeColors | undefined> {
  try {
    const colors = await readColors(theme.path);
    return toCssVariables(colors, theme.uiTheme);
  } catch {
    return undefined;
  }
}
