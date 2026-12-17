# Encrypts APKs into the download bundle on your own machine.
#
#   docker build -t activex-bundle .
#   docker run --rm -e ACCESS_CODE \
#     -v "$PWD/apks:/apks:ro" -v "$PWD/_site:/out" \
#     activex-bundle --out /out --from-dir /apks
#
# APK files must be named <slug>-<version>.apk, e.g. activex-notes-1.2.0.apk.
FROM node:22-alpine
WORKDIR /app
COPY package.json acx.js ./
COPY tools ./tools
USER node
ENTRYPOINT ["node", "tools/bundle.mjs"]
