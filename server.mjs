import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const port = Number(process.env.PORT || 8080);
const publicUrl = process.env.RENDER_EXTERNAL_URL ? new URL(process.env.RENDER_EXTERNAL_URL) : null;
const localHostPattern = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;
const workRoot = await mkdtemp(join(tmpdir(), 'kazutube-'));
const lifetime = 30 * 60_000;
const jobTimeout = 8 * 60_000;
const maxDiskBytes = 750 * 1024 * 1024;
const jobs = new Map();
let activeJob;
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
].map(async ([route, name, type]) => [
  route, { type, bytes: await readFile(new URL('./public/' + name, import.meta.url)) },
])));

function getVideoId(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;

  let id;
  if (url.hostname === 'youtu.be') {
    id = /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    id = url.pathname === '/watch'
      ? url.searchParams.get('v')
      : /^\/(?:shorts|live)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  }
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJobRequest(req) {
  const chunks = [];
  let bytes = 0;
  // Keep the connection readable long enough to return an error for oversized input.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 4096) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function run(job, command, args) {
  return new Promise((resolve, reject) => {
    if (job.stopReason) return reject(new Error(job.stopReason));
    const options = { cwd: job.dir, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' };
    const child = spawn(command, args, options);
    job.child = child;
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-8192); });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8192); });
    child.once('error', reject);
    child.once('close', code => {
      job.child = undefined;
      if (job.stopReason || code !== 0) {
        const error = new Error(job.stopReason || '処理に失敗しました。');
        error.details = errors;
        reject(error);
      } else {
        resolve(output);
      }
    });
  });
}

function stop(job, reason) {
  job.stopReason = reason;
  if (!job.child?.pid) return;
  try {
    if (process.platform === 'win32') job.child.kill('SIGKILL');
    else process.kill(-job.child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') console.error(error.code);
  }
}

async function directorySize(dir) {
  const files = await readdir(dir);
  const sizes = await Promise.all(files.map(async name => {
    try {
      return (await stat(join(dir, name))).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return 0;
    }
  }));
  return sizes.reduce((sum, size) => sum + size, 0);
}

async function convert(job) {
  let timer;
  let monitor;
  try {
    job.dir = await mkdtemp(join(workRoot, 'job-'));
    timer = setTimeout(() => stop(job, '処理が8分を超えました。'), jobTimeout);
    monitor = setInterval(async () => {
      try {
        if (await directorySize(job.dir) > maxDiskBytes) stop(job, '動画のサイズが上限を超えました。');
      } catch (error) {
        if (error.code !== 'ENOENT') stop(job, '一時ファイルを確認できませんでした。');
      }
    }, 500);

    const source = 'https://www.youtube.com/watch?v=' + job.videoId;
    const output = await run(job, process.env.YTDLP || 'yt-dlp', [
      '--ignore-config', '--no-playlist', '--no-simulate', '--no-progress',
      '--js-runtimes', 'node', '--socket-timeout', '20', '--retries', '1', '--fragment-retries', '1',
      '--max-filesize', '250M', '--match-filters', '!is_live & duration > 0 & duration <= 1200',
      '-f', 'bv[height<=720]+ba/b[height<=720]', '--merge-output-format', 'mkv',
      '--print', 'after_move:%(title)j', '-o', 'source.%(ext)s', '--', source,
    ]);
    const input = (await readdir(job.dir)).find(name => /^source\.(?:mp4|webm|mkv|3gp|mov|flv)$/.test(name));
    if (!input) {
      job.stopReason = '取得できませんでした。配信中の動画、20分を超える動画、大きなファイルは対象外です。';
      throw new Error(job.stopReason);
    }
    try {
      const title = JSON.parse(output.trim().split('\n').at(-1));
      if (typeof title === 'string' && title.trim()) job.title = title.trim().slice(0, 300);
    } catch {
      // The file can still be played when the source omits its title.
    }

    job.state = 'converting';
    await run(job, 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input,
      '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'video.mp4',
    ]);
    const size = (await stat(join(job.dir, 'video.mp4'))).size;
    if (!size || size > 250 * 1024 * 1024) {
      job.stopReason = '変換後のMP4がファイルサイズの上限を超えました。';
      throw new Error(job.stopReason);
    }
    await run(job, 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'video.mp4',
      '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=320:-2', '-update', '1', 'poster.jpg',
    ]);
    await rm(join(job.dir, input));
    if (job.stopReason) throw new Error(job.stopReason);
    job.state = 'ready';
  } catch (error) {
    const upstream = error.details || '';
    if (error.code === 'ENOENT' && error.path) console.error('Missing dependency:', error.path);
    else if (upstream) console.error(upstream.trim());
    job.state = 'error';
    job.message = job.stopReason || (
      error.code === 'ENOENT' && error.path
        ? '変換に必要なソフトウェアが見つかりません。起動手順を確認してください。'
        : /sign in|bot|captcha|HTTP Error 403/i.test(upstream)
          ? 'YouTubeがこのサーバーからの動画取得を拒否しました。'
          : '動画を取得または変換できませんでした。URLと動画の公開状態を確認してください。'
    );
    if (job.dir) await rm(job.dir, { recursive: true, force: true }).catch(console.error);
  } finally {
    clearTimeout(timer);
    clearInterval(monitor);
    job.expires = Date.now() + lifetime;
    activeJob = undefined;
  }
}

async function media(req, res, job) {
  const path = join(job.dir, 'video.mp4');
  const { size } = await stat(path);
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size };
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (req.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range?.[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else if (range?.[2]) {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = size;
    }
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = end - start + 1;
  }
  job.expires = Date.now() + lifetime;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(path, { start, end }), res);
}

const server = createServer(async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const route = (req.url || '').split('?')[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && route === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(req.method === 'GET' ? 'ok' : undefined);
    }

    const host = (req.headers.host || '').toLowerCase();
    const origin = publicUrl?.host === host
      ? publicUrl.origin
      : localHostPattern.test(host) ? 'http://' + host : null;
    if (!origin) return json(res, 403, { message: 'KazuTubeの公開URLから開いてください。' });

    if ((req.method === 'GET' || req.method === 'HEAD') && assets.has(route)) {
      const asset = assets.get(route);
      res.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.bytes.length });
      return res.end(req.method === 'GET' ? asset.bytes : undefined);
    }
    if (req.method === 'POST' && route === '/api/jobs') {
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (req.headers.origin && req.headers.origin !== origin)) return json(res, 403, {});
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, {});
      const data = await readJobRequest(req);
      const videoId = getVideoId(data?.url);
      if (!videoId) return json(res, 400, { message: '有効なYouTube動画のURLを入力してください。' });
      if (data?.authorized !== true) return json(res, 400, { message: '動画を取得・利用できることを確認してください。' });
      if (activeJob || jobs.size >= 12) {
        return json(res, 429, { message: '処理中か一時保存の上限に達しました。少し待ってから再試行してください。' });
      }
      const job = { id: randomUUID(), videoId, state: 'fetching', title: 'YouTube動画' };
      activeJob = job;
      jobs.set(job.id, job);
      void convert(job);
      return json(res, 202, { id: job.id, state: job.state });
    }
    const match = /^\/api\/jobs\/([0-9a-f-]{36})(\/video\.mp4|\/poster\.jpg)?$/.exec(route);
    const job = match && jobs.get(match[1]);
    if (job && (!job.expires || job.expires > Date.now())) {
      if (req.method === 'GET' && !match[2]) {
        return json(res, 200, { state: job.state, title: job.title, message: job.message });
      }
      if (match[2] === '/poster.jpg' && req.method === 'GET' && job.state === 'ready') {
        const poster = await readFile(join(job.dir, 'poster.jpg'));
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end(poster);
      }
      if (match[2] === '/video.mp4' && ['GET', 'HEAD'].includes(req.method) && job.state === 'ready') {
        return await media(req, res, job);
      }
    }
    return json(res, 404, { message: '動画が見つかりません。変換し直してください。' });
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(error);
    if (res.headersSent || res.destroyed) return res.destroy();
    return json(res, 500, { message: 'サーバーでエラーが発生しました。' });
  }
});

const janitor = setInterval(() => {
  for (const [key, job] of jobs) {
    if (job.expires && job.expires <= Date.now()) {
      jobs.delete(key);
      if (job.dir) void rm(job.dir, { recursive: true, force: true }).catch(console.error);
    }
  }
}, 60_000);
janitor.unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.closeAllConnections();
    server.close();
    if (activeJob) stop(activeJob, 'サーバーを停止しました。');
    await rm(workRoot, { recursive: true, force: true }).catch(console.error);
    process.exit(0);
  });
}

const bindHost = process.env.HOST || (publicUrl ? '0.0.0.0' : '127.0.0.1');
server.listen(port, bindHost, () => {
  console.log(`KazuTube listening on ${bindHost}:${port}`);
});
