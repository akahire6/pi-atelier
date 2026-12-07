# Security policy

[English](#security-policy) | [日本語](#セキュリティポリシー)

Pi Atelier decides when an AI agent may run commands and change files without asking you. A way past that decision
is a security bug, and reports are very welcome.

## Supported versions

Pi Atelier is a preview (0.x). Security fixes go into the `main` branch and the next release; older 0.x releases do
not get separate fixes.

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**
([direct link](https://github.com/akahire6/pi-atelier/security/advisories/new)). Please do not open a public issue,
pull request or discussion for a security problem.

A useful report says:

- the versions of Pi Atelier, Pi and VS Code, and the operating system;
- the approval mode and any settings or rules that differ from the defaults;
- what the model (or a file, web page or MCP server it read) has to do, and what then happens without your approval;
- if you can, a minimal repository, prompt or scripted tool call that shows it.

## What to expect

Pi Atelier is maintained by one person in their spare time, so please allow for that:

- an acknowledgement within 7 days;
- an assessment (whether it is a vulnerability, and how severe) within 30 days;
- a fix as soon as practical, released with a GitHub security advisory that credits you unless you ask not to be
  named.

There is no bug bounty.

## Scope

In scope: Pi Atelier's own code, for example

- a tool call that runs without an approval card in Ask, Auto-edit or Plan mode although the documentation says it
  asks (shell judgement, path and secret-file checks, rules, MCP and web tools);
- anything that lets a workspace you have not trusted, or content the model read, change Pi Atelier's settings,
  start programs or reach files outside the workspace;
- script injection in the webviews, Content Security Policy gaps, links that run commands;
- server-side request forgery in `web_fetch`; secrets that reach logs, files or the agent's environment against the
  documentation.

Out of scope:

- what Auto mode does: it runs every tool without asking, by design;
- actions you approved on a card that showed them truthfully;
- vulnerabilities in Pi itself (please report them to Pi), in VS Code, in model servers or in MCP servers;
- the known limits listed in [docs/security-audit.md](docs/security-audit.md#7-open-items-and-known-limits), unless
  you find a way past the protection described there.

## Security audit

Before the first release, Pi Atelier was audited by AI agents (not an independent third party). The findings, the
fixes and what remains open are in [docs/security-audit.md](docs/security-audit.md).

---

## セキュリティポリシー

Pi Atelier は、AI エージェントが確認なしでコマンドを実行したりファイルを変更したりしてよいかを決める道具です。
その判定をすり抜ける方法はセキュリティ上の不具合です。報告を歓迎します。

- **対象のバージョン**: プレビュー版(0.x)です。修正は `main` ブランチと次のリリースに入ります。古い 0.x
  リリースへの個別の修正はしません。
- **報告の方法**: GitHub で非公開で報告してください。リポジトリの **Security** タブで **Report a vulnerability**
  を選びます([直接のリンク](https://github.com/akahire6/pi-atelier/security/advisories/new))。公開の Issue、
  プルリクエスト、ディスカッションには書かないでください。日本語でも英語でもかまいません。
- **報告に含めてほしいこと**: Pi Atelier、Pi、VS Code のバージョンと OS。承認モードと、既定から変えた設定や
  ルール。モデル(またはモデルが読んだファイル、Web ページ、MCP サーバー)が何をすると、承認なしに何が起きるか。
  できれば、それを再現する最小のリポジトリやプロンプト。
- **対応の目安**: 個人が空き時間に保守しています。7 日以内に受け取りの返信、30 日以内に評価(脆弱性かどうか、
  深刻度)をお返しし、できるだけ早く修正して、GitHub のセキュリティアドバイザリで公開します。希望されない場合を
  除き、報告者のお名前を記載します。報奨金はありません。
- **対象外**: 全自動モードの動作(設計上、すべてのツールを確認なしで実行します)、承認カードに正しく表示された
  操作をあなたが許可した場合、Pi 本体・VS Code・モデルサーバー・MCP サーバーの脆弱性、
  [監査の要約](docs/security-audit.ja.md) の §7 に書いた既知の限界(そこに書いた対策をすり抜ける方法を除く)。
