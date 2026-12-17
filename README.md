# activex-public-repo

Static landing page for the Activex personal apps (served with GitHub Pages).

It contains no downloads, tokens or secrets. Release builds live in a private
repository and are only reachable by an authorised, signed-in GitHub account.

If the Worker is later served from a custom domain, update `connect-src` and
`form-action` in the page's Content-Security-Policy meta tag in `index.html`.
