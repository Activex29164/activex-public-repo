import { checkCode, decryptStream, decryptToBytes, readableToIterable } from './acx.js?v=1798249306';

const gate = document.getElementById('gate');
const appRoot = document.getElementById('app');
const form = document.getElementById('unlock-form');
const input = document.getElementById('code');
const submit = form.querySelector('button');
const gateStatus = document.getElementById('unlock-status');

let manifest = null;
let catalog = null;
let code = ''; // kept in memory only, never stored or sent anywhere
let pageStatus = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(node, text, kind = '') {
  node.textContent = text;
  node.className = kind ? `status ${kind}` : 'status';
}

function formatSize(bytes) {
  return bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '';
}

async function loadManifest() {
  try {
    const response = await fetch('manifest.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    manifest = await response.json();
    if (manifest.schema !== 1 || !manifest.kdf || !manifest.verify) throw new Error('bad');
  } catch {
    input.disabled = true;
    submit.disabled = true;
    setStatus(gateStatus, 'Nothing is published yet.', 'error');
  }
}

/** Builds the real page from the decrypted catalog. */
function renderPage() {
  const view = catalog.view ?? {};
  appRoot.replaceChildren();

  const hero = el('header', 'hero');
  const inner = el('div', 'hero-inner');
  inner.append(el('h1', '', view.title ?? 'Downloads'));
  if (view.tagline) inner.append(el('p', 'tagline', view.tagline));
  if (Array.isArray(view.badges) && view.badges.length) {
    const badges = el('ul', 'badges');
    for (const text of view.badges) badges.append(el('li', '', text));
    inner.append(badges);
  }
  hero.append(inner);

  const main = el('main');
  pageStatus = el('p', 'status');
  pageStatus.setAttribute('role', 'status');
  pageStatus.setAttribute('aria-live', 'polite');

  const panel = el('section', 'panel');
  panel.append(el('h2', '', view.unlockedTitle ?? 'Ready'));
  if (view.unlockedText) panel.append(el('p', 'lede', view.unlockedText));
  panel.append(pageStatus);
  if (Array.isArray(view.steps) && view.steps.length) {
    const steps = el('ol', 'steps');
    view.steps.forEach((text, index) => {
      const item = el('li');
      item.append(el('span', '', String(index + 1)), el('div', '', text));
      steps.append(item);
    });
    panel.append(steps);
  }
  main.append(panel);

  main.append(el('h2', 'section-title', view.appsHeading ?? 'Apps'));
  const grid = el('ul', 'grid');
  for (const app of catalog.apps) {
    const card = el('li', 'card');
    if (app.accent && /^#[0-9a-fA-F]{3,8}$/.test(app.accent)) {
      card.style.setProperty('--accent', app.accent);
    }
    if (app.icon?.base64) {
      const bytes = Uint8Array.from(atob(app.icon.base64), (c) => c.charCodeAt(0));
      const image = el('img');
      image.src = URL.createObjectURL(new Blob([bytes], { type: app.icon.mime || 'image/png' }));
      image.alt = '';
      image.width = 56;
      image.height = 56;
      card.append(image);
    }
    card.append(el('h3', '', app.name));
    if (app.description) card.append(el('p', '', app.description));
    const foot = el('div', 'card-foot');
    foot.append(
      el('p', 'meta', `v${app.version}${app.size ? ` Â· ${formatSize(app.size)}` : ''}`),
    );
    const button = el('button', 'button', 'Download');
    button.type = 'button';
    button.addEventListener('click', () => download(app, button));
    foot.append(button);
    card.append(foot);
    grid.append(card);
  }
  main.append(grid);

  if (Array.isArray(view.tiles) && view.tiles.length) {
    main.append(el('h2', 'section-title', view.tilesHeading ?? 'Security'));
    const tiles = el('ul', 'tiles');
    for (const tile of view.tiles) {
      const item = el('li');
      item.append(el('strong', '', tile.title), el('span', '', tile.text));
      tiles.append(item);
    }
    main.append(tiles);
  }
  if (view.note) main.append(el('p', 'note', view.note));

  const footer = el('footer');
  if (view.footer) footer.append(el('p', '', view.footer));

  appRoot.append(hero, main, footer);
  gate.hidden = true;
  appRoot.hidden = false;
  window.scrollTo(0, 0);
}

async function unlock(event) {
  event.preventDefault();
  const attempt = input.value.trim();
  if (!attempt || !manifest) return;
  submit.disabled = true;
  setStatus(gateStatus, 'Checkingâ€¦');
  try {
    if (!(await checkCode(attempt, manifest.kdf, manifest.verify))) {
      setStatus(gateStatus, 'Wrong access code.', 'error');
      return;
    }
    setStatus(gateStatus, 'Unlockingâ€¦');
    const response = await fetch(manifest.catalog, { cache: 'no-store' });
    if (!response.ok) throw new Error('catalog');
    const bytes = new Uint8Array(await response.arrayBuffer());
    catalog = JSON.parse(new TextDecoder().decode(await decryptToBytes(bytes, attempt)));
    code = attempt;
    input.value = '';
    renderPage();
  } catch {
    setStatus(gateStatus, 'Could not open it in this browser.', 'error');
  } finally {
    submit.disabled = false;
  }
}

async function download(app, button) {
  if (!code) return;
  const label = button.textContent;
  button.disabled = true;
  try {
    button.textContent = 'Downloadingâ€¦';
    const response = await fetch(app.file, { cache: 'no-store' });
    if (!response.ok || !response.body) throw new Error('Download failed.');
    const parts = await decryptStream(readableToIterable(response.body), code, (done) => {
      if (app.size) {
        button.textContent = `Decrypting ${Math.min(100, Math.round((done / app.size) * 100))}%`;
      }
    });
    const blob = new Blob(parts, { type: 'application/vnd.android.package-archive' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${app.slug}-${app.version.replace(/[^A-Za-z0-9.-]/g, '-')}.apk`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setStatus(pageStatus, `Saved ${link.download}`, 'ok');
  } catch (error) {
    setStatus(pageStatus, error.message || 'Download failed.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

form.addEventListener('submit', unlock);
loadManifest();
