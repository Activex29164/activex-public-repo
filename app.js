import { checkCode, decryptStream, readableToIterable } from './acx.js';

const form = document.getElementById('unlock-form');
const input = document.getElementById('code');
const submit = form.querySelector('button');
const statusEl = document.getElementById('unlock-status');
const buttons = [...document.querySelectorAll('[data-slug]')];

let manifest = null;
let code = ''; // kept in memory only, never stored or sent anywhere

function setStatus(text, isError = false, ok = false) {
  statusEl.textContent = text;
  statusEl.className = isError ? 'status error' : ok ? 'status ok' : 'status';
}

function formatSize(bytes) {
  return bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '';
}

async function loadManifest() {
  try {
    const response = await fetch('manifest.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    manifest = await response.json();
    if (manifest.schema !== 1 || !Array.isArray(manifest.apps)) throw new Error('bad');
  } catch {
    input.disabled = true;
    submit.disabled = true;
    setStatus('No downloads are published yet.', true);
  }
}

async function unlock(event) {
  event.preventDefault();
  const attempt = input.value.trim();
  if (!attempt || !manifest) return;
  submit.disabled = true;
  setStatus('Checking…');
  try {
    if (!(await checkCode(attempt, manifest.kdf, manifest.verify))) {
      setStatus('Wrong access code.', true);
      return;
    }
    code = attempt;
    input.value = '';
    const byslug = new Map(manifest.apps.map((app) => [app.slug, app]));
    for (const button of buttons) {
      const app = byslug.get(button.dataset.slug);
      const meta = document.getElementById(`meta-${button.dataset.slug}`);
      if (app) {
        button.disabled = false;
        button.textContent = 'Download';
        meta.textContent = `v${app.version}${app.size ? ` · ${formatSize(app.size)}` : ''}`;
      } else {
        meta.textContent = 'No build published yet';
      }
    }
    setStatus('Unlocked. Files are decrypted on this device.', false, true);
  } catch {
    setStatus('Could not check the code in this browser.', true);
  } finally {
    submit.disabled = false;
  }
}

async function download(button) {
  const app = manifest.apps.find((item) => item.slug === button.dataset.slug);
  if (!app || !code) return;
  const label = button.textContent;
  button.disabled = true;
  try {
    button.textContent = 'Downloading…';
    const response = await fetch(app.file, { cache: 'no-store' });
    if (!response.ok || !response.body) throw new Error('Download failed.');
    const parts = await decryptStream(
      readableToIterable(response.body),
      code,
      (done) => {
        if (app.size) {
          button.textContent = `Decrypting ${Math.min(100, Math.round((done / app.size) * 100))}%`;
        }
      },
    );
    const blob = new Blob(parts, { type: 'application/vnd.android.package-archive' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${app.slug}-${app.version}.apk`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setStatus(`Saved ${app.slug}-${app.version}.apk`, false, true);
  } catch (error) {
    setStatus(error.message || 'Download failed.', true);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

form.addEventListener('submit', unlock);
for (const button of buttons) {
  button.addEventListener('click', () => download(button));
}
loadManifest();
