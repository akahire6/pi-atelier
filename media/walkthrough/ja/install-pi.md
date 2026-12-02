# Pi をインストールする

Pi Atelier 自体はエージェントを内蔵していません。[Pi コーディングエージェント](https://pi.dev)を RPC モード
(`pi --mode rpc`)で起動し、Pi の動作をすべて画面に表示します。Pi **1.0.2 以降**を、作業対象のファイルがある
マシンにインストールしてください。Remote - SSH、WSL、Dev Container を使う場合はリモート側です。

macOS / Linux:

```sh
curl -fsSL https://pi.dev/install.sh | sh
```

Windows(PowerShell):

```powershell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

npm でも入れられます(Node.js 22.19 以降が必要):

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

`pi --version` で確認できます。

Pi Atelier は `PATH`、一般的なインストール先、ログインシェルの順に `pi` を探します。それでも見つからない場合は
**Pi Atelier › Pi: Path**(`piAtelier.pi.path`)を設定してください。Pi が見つかると、このステップは自動で
完了になります。

モデル・設定・セッション・MCP サーバーは Pi 自身のファイル(`~/.pi/agent`)をそのまま使うので、Pi CLI と
チャットで同じ設定を共有できます。Pi Atelier がこれらのファイルを変更するときは、必ず先に差分を表示します。
