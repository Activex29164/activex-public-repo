# activex-public-repo

Source for a password-gated download page, served with GitHub Pages.

The public page shows only a lock screen. Everything else (page text, app
details, icons, versions, file names) and the downloads themselves are
encrypted with AES-256-GCM and are unlocked in the browser with an access code.
This repository contains no app details, plain APKs, tokens or keys.

- `acx.js` - the encryption format, shared by the build tool and the browser
- `tools/` - bundle builder and tests (`npm test`)
- `Dockerfile` - run the builder locally
- The site is built and pushed to the `site` branch by a workflow in a private repo,
  which also supplies the catalog (page text and app details) and icons.
