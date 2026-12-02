#!/usr/bin/env bash
# Runs the course's evaluation kit against the Ticket Rush, or against the kit's own reference server.
#
#   ./kit-avaliacao/run.sh leve                       all six scenarios, light profile
#   ./kit-avaliacao/run.sh padrao corrida idempotencia
#   ./kit-avaliacao/run.sh --referencia leve corrida  the kit's reference server, to check the environment
#
# Against the Ticket Rush it turns on the evaluation profile (EVALUATION_MODE, the evaluation service, a high per-account
# limit in the Guard, because every purchase uses the same service account) and turns it off again at the end.
# Results stay in kit-avaliacao/kit/resultados/. Details in kit-avaliacao/README.md.
set -euo pipefail

KIT_REPO=https://github.com/rkulesza/esd-carga-tickets.git
KIT_COMMIT=07ef200c101a72704803e37da8247a0d7e0d4152
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KIT="$HERE/kit"

reference=false
if [ "${1:-}" = "--referencia" ]; then reference=true; shift; fi
profile="${1:?usage: run.sh [--referencia] <leve|padrao|pesado> [scenarios...]}"
shift

if [ ! -d "$KIT/.git" ]; then
  git clone -q "$KIT_REPO" "$KIT"
fi
git -C "$KIT" fetch -q origin "$KIT_COMMIT" 2>/dev/null || git -C "$KIT" fetch -q origin
git -C "$KIT" -c advice.detachedHead=false checkout -q "$KIT_COMMIT"

export K6="$HERE/k6-docker.sh"

if $reference; then
  port="${REFERENCE_PORT:-18080}"
  python3 "$KIT/referencia/servidor.py" --porta "$port" >"$KIT/referencia.log" 2>&1 &
  server=$!
  trap 'kill $server 2>/dev/null || true' EXIT
  sleep 1
  python3 - "$KIT/adaptadores/referencia.json" "$KIT/adaptadores/referencia_local.json" "$port" <<'PY'
import json, sys
a = json.load(open(sys.argv[1]))
a["grupo"] = "referencia_local"
a["base_url"] = f"http://localhost:{sys.argv[3]}"
json.dump(a, open(sys.argv[2], "w"), indent=2)
PY
  (cd "$KIT" && ./executar.sh adaptadores/referencia_local.json "$profile" "$@")
  exit 0
fi

set -a; . "$ROOT/.env"; set +a
: "${EVALUATION_KEY:?set EVALUATION_KEY in .env}"

compose() { (cd "$ROOT" && docker compose "$@"); }
restore() {
  echo "== turning the evaluation profile off"
  compose --profile evaluation stop evaluation >/dev/null 2>&1 || true
  compose up -d >/dev/null
}
trap restore EXIT

echo "== turning the evaluation profile on"
EVALUATION_MODE=true GUARD_RATE_LIMIT_PER_SECOND=1000000 compose --profile evaluation up -d --build --wait --wait-timeout 180 >/dev/null

# Traefik only routes to a container once its healthcheck passes; until then /api/_teste answers 404.
# 403 (no key) means the route is there and the evaluation service is answering.
for _ in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:${TRAEFIK_HTTP_PORT:-8180}/api/_teste/vendas")" = "403" ] && break
  sleep 1
done

token="$("$HERE/token.sh")"
python3 - "$HERE/grupo_09.json" "$KIT/adaptadores/grupo_09.json" "$token" "$EVALUATION_KEY" <<'PY'
import sys
text = open(sys.argv[1]).read()
text = text.replace("{{TOKEN_DO_KIT}}", sys.argv[3]).replace("{{CHAVE_DE_TESTE}}", sys.argv[4])
open(sys.argv[2], "w").write(text)
PY

(cd "$KIT" && ./executar.sh adaptadores/grupo_09.json "$profile" "$@")
