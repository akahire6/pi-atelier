// Locales of the harness. `ja` is a test bundle for the shell's strings (lane 4); strings other lanes add show in
// English until they are translated here or in the real l10n/bundle.l10n.ja.json. `pseudo` wraps every string
// that goes through `l10n.t` in ⟦…⟧ and lengthens it, so untranslated (hard-coded) text stands out.
//
// The real bundle is produced with `npx @vscode/l10n-dev export --outDir l10n src/host src/webview`; this file is
// only for eyeballing layouts.

export type HarnessLocale = "en" | "ja" | "pseudo";

export const JA_BUNDLE: Record<string, string> = {
  "Dismiss notification": "通知を閉じる",
  Notifications: "通知",
  Dismiss: "閉じる",
  "Density: focus": "表示密度: フォーカス",
  "Density: standard": "表示密度: 標準",
  "Density: verbose": "表示密度: 詳細",
  "Your message was replaced. The previous text was kept.":
    "入力中のメッセージが置き換えられました。元のテキストは保持されています。",
  Undo: "元に戻す",
  "The request was not valid.": "要求が正しくありません。",
  "Pi is not ready yet.": "Pi の準備がまだできていません。",
  "Not possible while the agent is running.": "エージェントの実行中はできません。",
  "That item no longer exists.": "その項目はもう存在しません。",
  "That request was already answered.": "その要求にはすでに応答済みです。",
  "This action is not allowed here.": "ここではこの操作は許可されていません。",
  "The extension did not answer in time.": "拡張機能から時間内に応答がありませんでした。",
  "The view was closed.": "ビューが閉じられました。",
  "Something went wrong. See the Pi Atelier log for details.":
    "問題が発生しました。詳細は Pi Atelier のログを参照してください。",
  "Notification from a Pi extension": "Pi 拡張機能からの通知",
  "A Pi extension replaced your message. Your text was kept.":
    "Pi 拡張機能が入力中のメッセージを置き換えました。元のテキストは保持されています。",
  "Copied to the clipboard.": "クリップボードにコピーしました。",
  "Restored 1 file.": "1 個のファイルを復元しました。",
  "Restored {0} files.": "{0} 個のファイルを復元しました。",
  "1 file changed outside the agent and was left alone.":
    "1 個のファイルはエージェント外で変更されていたため、そのままにしました。",
  "{0} files changed outside the agent and were left alone.":
    "{0} 個のファイルはエージェント外で変更されていたため、そのままにしました。",
  "The current model cannot read images, so the image was not attached.":
    "現在のモデルは画像を読めないため、画像は添付されませんでした。",
  Ready: "待機中",
  Connecting: "接続中",
  "Evaluating prompt": "プロンプトを評価中",
  Thinking: "思考中",
  Generating: "生成中",
  "Running tool": "ツールを実行中",
  "Waiting for you": "あなたの操作待ち",
  Compacting: "圧縮中",
  Retrying: "再試行中",
  "New session": "新しいセッション",
  "Another program changed this session file.": "別のプログラムがこのセッション ファイルを変更しました。",
  "Changed outside": "外部で変更",
  "Show the session tree": "セッション ツリーを表示",
  "More actions": "その他の操作",
  "Rename session…": "セッション名を変更…",
  "Open session file": "セッション ファイルを開く",
  "Continue in Pi's terminal": "Pi のターミナルで続ける",
  Density: "表示密度",
  "Prompts and answers; tools fold into one line": "プロンプトと回答のみ。ツールは 1 行に折りたたみ",
  Focus: "フォーカス",
  "One line per tool; diffs and errors open": "ツールごとに 1 行。差分とエラーは展開",
  Standard: "標準",
  "Everything expanded, including hidden messages": "非表示のメッセージも含めてすべて展開",
  Verbose: "詳細",
  Settings: "設定",
  "Show logs": "ログを表示",
  "Approval needed": "承認が必要です",
  "{0} approvals needed": "{0} 件の承認が必要です",
  "A Pi extension is asking a question": "Pi 拡張機能が質問しています",
  "Pi started working": "Pi が作業を開始しました",
  "Pi finished": "Pi が完了しました",
  "Running a tool": "ツールを実行しています",
  "Compacting the context": "コンテキストを圧縮しています",
  "Pi was not found": "Pi が見つかりません",
  "How to install Pi": "Pi のインストール方法",
  "Choose the pi executable…": "pi の実行ファイルを選択…",
  "Search again": "再検索",
  "Pi Atelier is a chat for the Pi coding agent, which needs to be installed first.":
    "Pi Atelier は Pi コーディング エージェントのチャットです。先に Pi をインストールしてください。",
  "Configured path:": "設定されたパス:",
  "These locations were searched:": "次の場所を検索しました:",
  "Pi {0} is too old": "Pi {0} は古すぎます",
  "How to update Pi": "Pi の更新方法",
  "Check again": "再確認",
  "Pi Atelier needs Pi {0} or later. Found {1}.": "Pi Atelier には Pi {0} 以降が必要です。見つかったのは {1} です。",
  "Set up a model": "モデルを設定する",
  "Detect local servers": "ローカル サーバーを検出",
  "Open model settings": "モデル設定を開く",
  "Pi has no model to talk to yet. Connect a local server such as llama.cpp or Ollama, or add a provider.":
    "Pi が使えるモデルがまだありません。llama.cpp や Ollama などのローカル サーバーに接続するか、プロバイダーを追加してください。",
  "No local model server was found.": "ローカルのモデル サーバーは見つかりませんでした。",
  "Found 1 local model server.": "ローカルのモデル サーバーが 1 台見つかりました。",
  "Found {0} local model servers.": "ローカルのモデル サーバーが {0} 台見つかりました。",
  "Pi keeps stopping": "Pi が停止を繰り返しています",
  "Restart Pi": "Pi を再起動",
  "The Pi process exited several times in a row.": "Pi のプロセスが続けて何度も終了しました。",
  "Can't reach the model server for {0}": "{0} のモデル サーバーに接続できません",
  Retry: "再試行",
  "Model settings": "モデル設定",
  "Restricted Mode": "制限モード",
  "Manage workspace trust": "ワークスペースの信頼を管理",
  "Only the Ask and Plan modes are available, and project resources in .pi are ignored.":
    "使用できるのは確認モードと計画モードだけです。.pi 内のプロジェクト リソースは無視されます。",
  "Retrying in {0} s (attempt {1}/{2})": "{0} 秒後に再試行 ({1}/{2} 回目)",
  "{0} {1}/A run phase followed by its elapsed time, for example 'Thinking 12s'": "{0} {1}",
  "≈{0} tok/s": "≈{0} トークン/秒",
  "{0} tok/s": "{0} トークン/秒",
  "TTFT {0}": "初回応答 {0}",
  "Estimated from characters: the server reported no usage.":
    "文字数からの推定値です (サーバーが使用量を返しませんでした)。",
  "No response for {0}. The local server may be busy.":
    "{0} 応答がありません。ローカル サーバーが混雑している可能性があります。",
  Stop: "停止",
  "Pi stopped unexpectedly.": "Pi が予期せず停止しました。",
  "This part of the view stopped working.": "ビューのこの部分が動作しなくなりました。",
  "Try again": "再試行",
  "Copy details": "詳細をコピー",
  "The rest of the chat keeps working. The error was written to the Pi Atelier log.":
    "チャットの他の部分は引き続き使えます。エラーは Pi Atelier のログに書き込まれました。",
  "Reconnecting…": "再接続中…",
  "Starting Pi…": "Pi を起動中…",
  "Switching session…": "セッションを切り替え中…",
  "What you see here may be out of date.": "表示内容が古い可能性があります。",
  "Connecting to Pi…": "Pi に接続中…",
  Conversation: "会話",
};

/** A bundle that answers every key with a marked, 30 % longer version of the key (comment suffixes removed). */
export function pseudoBundle(): Record<string, string> {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        const slash = key.indexOf("/");
        // Keys of the object form are `message/comment`; keep only the message when it has placeholders before it.
        const message = slash > 0 && key.slice(0, slash).includes("{") ? key.slice(0, slash) : key;
        return `⟦${message}${"·".repeat(Math.ceil(message.length * 0.3))}⟧`;
      },
    },
  ) as Record<string, string>;
}

export function bundleFor(locale: HarnessLocale): Record<string, string> | null {
  if (locale === "ja") return JA_BUNDLE;
  if (locale === "pseudo") return pseudoBundle();
  return null;
}

export function langFor(locale: HarnessLocale): string {
  return locale === "pseudo" ? "en" : locale;
}
