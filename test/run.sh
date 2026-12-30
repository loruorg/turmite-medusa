#!/bin/sh
# Installs the packed plugin in a new Medusa app and runs the end-to-end test. Needs Docker on Linux, a
# build of the plugin, and the variables that test/e2e.mjs names.
# Usage: run.sh MEDUSA_VERSION PORT [keep]
set -eu
cd "$(dirname "$0")/.."
version=$1 port=$2 name=turmite-medusa-$2
folder=$(mktemp -d)
cp "$(npm pack --silent --ignore-scripts --pack-destination "$folder" | sed "s#^#$folder/#")" "$folder/plugin.tgz"
cp test/medusa-config.ts "$folder/"
stop() { docker rm -fv "$name" "$name-db" >/dev/null 2>&1 || true; }
stop
[ "${3:-}" = keep ] || trap 'stop; rm -rf "$folder"' EXIT
docker run -d --label fleet=1 --network host --name "$name-db" -e POSTGRES_USER=medusa -e POSTGRES_PASSWORD=medusa -e POSTGRES_DB=medusa \
  postgres:18 postgres -p "$((port + 1))" -c listen_addresses=127.0.0.1 >/dev/null
docker run -d --label fleet=1 --network host --name "$name" -u "$(id -u):$(id -g)" -v "$folder:/work" -w /work -e HOME=/work -e CI=1 \
  -v "$(npm config get cache):/npm" -e npm_config_cache=/npm \
  -e VERSION="$version" -e PORT="$port" -e DATABASE_URL="postgres://medusa:medusa@127.0.0.1:$((port + 1))/medusa?sslmode=disable" \
  -e TURMITE_URL -e TURMITE_API_KEY -e TURMITE_IPN_SECRET -e MEDUSA_DISABLE_TELEMETRY=1 -e npm_config_fetch_retries=5 -e NODE_OPTIONS=--dns-result-order=ipv4first \
  node:24-trixie sh -ec '
    npx --yes "create-medusa-app@$VERSION" shop --version "$VERSION" --with-nextjs-starter --skip-db --no-browser --use-npm --directory-path /work
    cd shop
    [ -d apps/backend ] && cd apps/backend
    cp /work/medusa-config.ts medusa-config.ts
    npm install --no-audit --no-fund /work/plugin.tgz
    printf "%s\n" "DATABASE_URL=$DATABASE_URL" "STORE_CORS=http://localhost:$((PORT + 2))" "ADMIN_CORS=http://localhost:$PORT" \
      "AUTH_CORS=http://localhost:$PORT" JWT_SECRET=test COOKIE_SECRET=test >.env
    npx medusa db:migrate
    [ -d src/migration-scripts ] || npm run seed
    npx medusa user -e admin@example.com -p Password1234
    exec npx medusa develop --port "$PORT"' >/dev/null
for _ in $(seq 900); do
  curl -fs -m 2 "http://127.0.0.1:$port/health" >/dev/null && break
  docker ps -q --no-trunc | grep -q "$(docker inspect -f '{{.Id}}' "$name")" || break
  sleep 1
done
DATABASE="docker exec $name-db psql -h 127.0.0.1 -p $((port + 1)) -U medusa -d medusa -Atc" \
  node test/e2e.mjs "http://127.0.0.1:$port" || { docker logs "$name" 2>&1 | tail -60; exit 1; }
