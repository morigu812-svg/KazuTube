# KazuTube

YouTubeの個別動画URLを受け取り、サーバーで取得した映像・音声をH.264/AACのMP4に変換します。ブラウザの動画プレーヤーから再生、シーク、全画面表示ができます。右側の再生履歴から、このページで変換した動画を開き直せます。

## 起動

Dockerを使う場合は、展開したフォルダーで次のコマンドを実行します。

```sh
docker build -t kazutube .
docker run --rm -p 127.0.0.1:8080:8080 kazutube
```

[http://localhost:8080](http://localhost:8080) を開きます。

Dockerを使わない場合は、Node.js 24以降、Python 3.11以降、FFmpegをインストールしてから実行します。

macOS / Linux

```sh
python3 -m venv .venv
.venv/bin/pip install 'yt-dlp[default]==2026.11.23'
YTDLP="$PWD/.venv/bin/yt-dlp" node server.mjs
```

Windows PowerShell

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install "yt-dlp[default]==2026.11.23"
$env:YTDLP = (Resolve-Path .\.venv\Scripts\yt-dlp.exe).Path
node server.mjs
```

## Renderで起動

Renderで **Web Service** を作成し、このリポジトリの `main` ブランチを接続します。Languageは **Docker** を選択し、Dockerfileに `./Dockerfile`、Health Check Pathに `/healthz` を指定します。公開先はダッシュボードに表示される `onrender.com` のURLです。

DockerfileがNode.js、yt-dlp、FFmpegを用意します。ポートと公開URLはRenderから受け取るため、手動の環境変数設定は不要です。動画の変換にはNode.jsサーバーが必要です。

## 対応範囲

- 通常のYouTube動画URL、共有短縮リンク、ShortsのURLに対応します。
- 動画は最大720p、20分までです。変換後のファイルは最大250 MiBです。1回の変換は8分で終了します。
- 完了した動画は30分を過ぎると期限切れになり、自動削除されます。再生のためにファイルが読まれると有効期限が延長されます。サーバーを通常停止すると一時ファイルが削除されます。
- 取得と利用が認められている動画に使ってください。YouTubeの利用規約は、サービスが明示的に認める場合などを除き、動画のダウンロードや自動アクセスを制限しています。取得できる動画は、YouTube側の公開設定や接続元によっても変わります。
