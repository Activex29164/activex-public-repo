# activex-public-repo

Static landing page for the Activex personal apps, served with GitHub Pages.

Downloads are published **encrypted** (AES-256-GCM) and are opened in the
browser with an access code. This repository contains no plain APKs, tokens or
keys.

- `acx.js` – the encryption format, shared by the build tool and the browser
- `tools/` – bundle builder and tests (`npm test`)
- `Dockerfile` – run the builder locally
- `.github/workflows/publish.yml` – builds and deploys the site
