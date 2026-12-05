const form = document.querySelector('#convert');
const input = document.querySelector('#url');
const consent = document.querySelector('#authorized');
const button = document.querySelector('#submit');
const video = document.querySelector('#video');
const screen = document.querySelector('.screen');
const empty = document.querySelector('#empty');
const prompt = document.querySelector('#prompt');
const status = document.querySelector('#status');
const title = document.querySelector('#title');
const history = document.querySelector('#history');
const historyEmpty = document.querySelector('#history-empty');
const historyItems = new Map();

function playVideo(path, name) {
  video.poster = path + '/poster.jpg';
  video.src = path + '/video.mp4';
  video.hidden = false;
  empty.hidden = true;
  title.textContent = name;
  showMessage('');
  for (const [itemPath, item] of historyItems) {
    item.setAttribute('aria-current', String(itemPath === path));
  }
  video.play().catch(() => { /* Playback controls remain available. */ });
}

function addToHistory(path, name) {
  const item = document.createElement('button');
  item.className = 'history-item';
  item.type = 'button';
  const poster = document.createElement('img');
  poster.src = path + '/poster.jpg';
  poster.alt = '';
  const label = document.createElement('span');
  label.textContent = name;
  item.append(poster, label);
  item.addEventListener('click', async () => {
    if (button.disabled) return;
    try {
      await api(path);
      if (!button.disabled) playVideo(path, name);
    } catch (error) {
      row.remove();
      historyItems.delete(path);
      historyEmpty.hidden = historyItems.size > 0;
      showMessage(error.message, true);
    }
  });
  const row = document.createElement('li');
  row.append(item);
  history.prepend(row);
  historyItems.set(path, item);
  historyEmpty.hidden = true;
}

async function api(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('サーバーに接続できません。起動状態を確認してください。');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`変換サーバーの応答を読み取れませんでした（HTTP ${response.status}）。時間をおいて再試行してください。`);
  }
  if (!response.ok) {
    const message = typeof data?.message === 'string' && data.message;
    throw new Error(message || `処理に失敗しました（HTTP ${response.status}）。`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('変換サーバーから予期しない応答が返りました。');
  }
  return data;
}

function showMessage(message, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = '処理中…';
  screen.classList.add('busy');
  prompt.textContent = 'YouTubeから動画を取得中…';
  showMessage('');
  video.hidden = true;
  video.pause();
  title.textContent = '動画をMP4で再生';
  for (const item of historyItems.values()) item.removeAttribute('aria-current');
  video.removeAttribute('poster');
  video.removeAttribute('src');
  video.load();
  empty.hidden = false;

  try {
    const request = await api('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: input.value.trim(), authorized: consent.checked }),
    });
    if (typeof request.id !== 'string' || !/^[0-9a-f-]{36}$/.test(request.id)) {
      throw new Error('変換サーバーから動画の処理番号を受け取れませんでした。');
    }
    const path = '/api/jobs/' + request.id;
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 900));
      const job = await api(path);
      if (job.state === 'error') throw new Error(job.message);
      if (job.state === 'ready') {
        addToHistory(path, job.title);
        playVideo(path, job.title);
        break;
      }
      if (job.state === 'converting') {
        prompt.textContent = 'MP4に変換中…';
      } else if (job.state !== 'fetching') {
        throw new Error('動画の処理状況を確認できませんでした。');
      }
    }
  } catch (error) {
    prompt.textContent = '変換した動画がここに表示されます';
    showMessage(error.message, true);
  } finally {
    screen.classList.remove('busy');
    button.disabled = false;
    button.textContent = '変換して再生';
  }
});

video.addEventListener('error', () => {
  if (video.hasAttribute('src')) showMessage('MP4を読み込めませんでした。変換し直してください。', true);
});
