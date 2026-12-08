# Web 検索と MCP サーバー

## Web 検索

Pi には Web 用のツールがありません。Pi Atelier はモデルのコンテキスト長に合わせて出力量を調整する小さな
ツール `web_search` と `web_fetch` を追加します。

1. `piAtelier.web.provider` で検索プロバイダーを選びます。**Brave**(既定)、**Tavily**、**Exa**、
   またはセルフホストの **SearXNG**(キー不要。`piAtelier.web.searxngUrl` を設定)。
2. **Pi Atelier: Web 検索の API キーを設定…** を実行します。キーは VS Code のシークレットストレージに保存され、
   エージェントが実行するシェルコマンドからは見えません。
3. **Pi Atelier: Web 検索をテスト** で動作を確認します。

取得したページは信頼できないコンテンツとして明示されます。`web_fetch` は、許可しない限り
(`piAtelier.web.allowLocalFetch`)ローカルやプライベートネットワークのアドレスにはアクセスしません。
また「確認あり」「編集のみ自動」「プラン」では、あなたのメッセージや検索結果に出てきた URL ではなく、モデルが
自分で組み立てた URL を開く前に確認を求めます。

## MCP サーバー

Pi は MCP に標準で対応しており、Pi Atelier はその設定を管理します。設定画面の **MCP** タブには、サーバーごとの
状態とツール、直接宣言されたツールがリクエストごとに消費するトークン数が表示されます。ここからサーバーの
有効化・無効化・削除、OAuth を使うサーバーへのサインイン、ツールをモデルにどう見せるか(公開方法)の
変更ができます。小さなローカルモデルでは、直接宣言するツールを少数に絞るのが効果的です。
**Brave Search を追加** を押せば Brave Search の MCP サーバーをすぐに追加できます。

**他のアプリから MCP サーバーをインポート…** は、Claude Code、Claude Desktop、Cursor、VS Code、
GitHub Copilot CLI、Cline の設定を読み取って Pi 用に変換し、`~/.pi/agent/mcp.json` の差分として表示します。
保存するまで何も書き込まれません。
