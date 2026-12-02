#!/usr/bin/env bash
# Blue-Green and Canary deploy of a service behind Traefik (ADR-009, docs/infra/DEPLOY.md).
#
#   scripts/deploy.sh stats canary 10   build the current code as the green slot and send it 10% of the traffic
#   scripts/deploy.sh stats canary 50   change the share
#   scripts/deploy.sh stats switch      send 100% to green (Blue-Green switch)
#   scripts/deploy.sh stats finish      rebuild blue with the new version, move traffic back to it, stop green
#   scripts/deploy.sh stats rollback    100% back to blue (the old version) right away, stop green
#   scripts/deploy.sh stats status
#
# The service keeps its usual route in the Compose labels ("blue"). During a deploy, the file
# infra/traefik/deploy-<service>.yml (outside Git) adds a router with the same rule and a higher priority that splits
# the traffic between blue and green. Without that file everything goes to blue, so deleting it is always a rollback.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
service="${1:?usage: deploy.sh <service> canary <percent>|switch|finish|rollback|status}"
action="${2:?usage: deploy.sh <service> canary <percent>|switch|finish|rollback|status}"
green="$service-green"
file="$ROOT/infra/traefik/deploy-$service.yml"

compose() { (cd "$ROOT" && docker compose --progress quiet "$@"); }

# Builds green only when it is not running yet: later steps of the same deploy must not pick up newer code by surprise.
start_green() {
  if [ -n "$(compose --profile deploy ps -q --status running "$green")" ]; then
    compose --profile deploy up -d --no-build --wait --wait-timeout 120 "$green"
  else
    compose --profile deploy up -d --build --wait --wait-timeout 120 "$green"
  fi
}

# Rule and middlewares come from the blue service's own labels, so the deploy route matches the usual one.
read -r rule middlewares < <(compose config --format json | python3 -c "
import json, sys
labels = json.load(sys.stdin)['services']['$service'].get('labels', {})
if isinstance(labels, list):
    labels = dict(l.split('=', 1) for l in labels)
rule = labels['traefik.http.routers.$service.rule']
mw = labels.get('traefik.http.routers.$service.middlewares', '')
print(rule.replace(' ', ''), mw)
")

write_routes() {
  # $1: YAML of the router's target service; the file is replaced in one rename so Traefik never reads half of it.
  local mw_yaml=""
  [ -n "$middlewares" ] && mw_yaml="      middlewares: [${middlewares}]"
  cat >"$file.tmp" <<EOF
# Written by scripts/deploy.sh; delete it to send all traffic back to $service (blue).
http:
  routers:
    $service-deploy:
      rule: $rule
      entryPoints: [web]
      priority: 1000
$mw_yaml
      service: $1
$2
EOF
  mv "$file.tmp" "$file"
}

wait_route() {
  # Traefik picks the file up in a moment and only routes to healthy containers.
  sleep 3
}

case "$action" in
  canary)
    percent="${3:?usage: deploy.sh $service canary <percent>}"
    [ "$percent" -ge 1 ] && [ "$percent" -le 99 ] || { echo "percent must be between 1 and 99" >&2; exit 1; }
    start_green
    write_routes "$service-weighted" "  services:
    $service-weighted:
      weighted:
        services:
          - name: $service@docker
            weight: $((100 - percent))
          - name: $green@docker
            weight: $percent"
    wait_route
    echo "$service: $((100 - percent))% blue, $percent% green"
    ;;
  switch)
    start_green
    # Points straight at green, without naming blue, so blue can be rebuilt by "finish" without breaking the route.
    write_routes "$green@docker" ""
    wait_route
    echo "$service: 100% green"
    ;;
  finish)
    [ -f "$file" ] || { echo "no deploy in progress for $service" >&2; exit 1; }
    write_routes "$green@docker" ""
    wait_route
    image="$(compose config --format json | python3 -c "import json,sys; print(json.load(sys.stdin)['services']['$service']['image'])")"
    green_image="$(compose --profile deploy config --format json | python3 -c "import json,sys; print(json.load(sys.stdin)['services']['$green']['image'])")"
    docker tag "$green_image" "$image"
    compose up -d --no-build --wait --wait-timeout 120 "$service"
    wait_route
    rm -f "$file"
    wait_route
    compose --profile deploy stop "$green"
    echo "$service: 100% blue, now running the new version; $green stopped"
    ;;
  rollback)
    rm -f "$file"
    wait_route
    compose --profile deploy stop "$green" >/dev/null 2>&1 || true
    echo "$service: 100% blue; $green stopped"
    ;;
  status)
    if [ -f "$file" ]; then
      echo "deploy in progress ($file):"
      grep -E "name:|weight:|service:" "$file" | sed 's/^/  /'
    else
      echo "no deploy in progress: 100% $service (blue)"
    fi
    compose --profile deploy ps "$service" "$green" --format '  {{.Service}}: {{.Status}}'
    ;;
  *)
    echo "unknown action $action" >&2
    exit 1
    ;;
esac
