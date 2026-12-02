#!/bin/sh
# Creates (or updates) the evaluation-kit client in Keycloak and prints an access token for it (ADR-011, section 1).
# Service account with the buyer role, ticket-rush-api audience and 1-hour tokens, so one token covers a whole run.
# Needs KEYCLOAK_ADMIN_USER, KEYCLOAK_ADMIN_PASSWORD and EVALUATION_KIT_CLIENT_SECRET (from .env).
set -eu
admin_url="${KEYCLOAK_ADMIN_URL:-http://127.0.0.1:8185/auth}"
public_url="${KEYCLOAK_URL:-http://localhost:8180/auth}"
realm=ticket-rush
: "${EVALUATION_KIT_CLIENT_SECRET:?set it in .env}"

json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }

admin_token=$(curl -sSf -d grant_type=password -d client_id=admin-cli \
  --data-urlencode "username=$KEYCLOAK_ADMIN_USER" --data-urlencode "password=$KEYCLOAK_ADMIN_PASSWORD" \
  "$admin_url/realms/master/protocol/openid-connect/token" | json "['access_token']")
api() { curl -sSf -H "Authorization: Bearer $admin_token" -H "Content-Type: application/json" "$@"; }

client=$(python3 - <<PY
import json, os
print(json.dumps({
  "clientId": "evaluation-kit",
  "name": "Kit de avaliação (ADR-011)",
  "enabled": True,
  "publicClient": False,
  "secret": os.environ["EVALUATION_KIT_CLIENT_SECRET"],
  "serviceAccountsEnabled": True,
  "standardFlowEnabled": False,
  "directAccessGrantsEnabled": False,
  "attributes": {"access.token.lifespan": "3600"},
  "protocolMappers": [{
    "name": "ticket-rush-api audience", "protocol": "openid-connect", "protocolMapper": "oidc-audience-mapper",
    "config": {"included.custom.audience": "ticket-rush-api", "access.token.claim": "true", "id.token.claim": "false"}
  }]
}))
PY
)

id=$(api "$admin_url/admin/realms/$realm/clients?clientId=evaluation-kit" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d[0]['id'] if d else '')")
if [ -z "$id" ]; then
  api -X POST -d "$client" "$admin_url/admin/realms/$realm/clients" >/dev/null
  id=$(api "$admin_url/admin/realms/$realm/clients?clientId=evaluation-kit" | json "[0]['id']")
  echo "client evaluation-kit created" >&2
else
  # The update replaces the mappers too, so the client always matches the definition above.
  api -X PUT -d "$(echo "$client" | python3 -c "import json,sys; c=json.load(sys.stdin); c.pop('protocolMappers'); print(json.dumps(c))")" \
    "$admin_url/admin/realms/$realm/clients/$id" >/dev/null
fi

account=$(api "$admin_url/admin/realms/$realm/clients/$id/service-account-user" | json "['id']")
buyer=$(api "$admin_url/admin/realms/$realm/roles/buyer")
api -X POST -d "[$buyer]" "$admin_url/admin/realms/$realm/users/$account/role-mappings/realm" >/dev/null

curl -sSf -d grant_type=client_credentials -d client_id=evaluation-kit \
  --data-urlencode "client_secret=$EVALUATION_KIT_CLIENT_SECRET" \
  "$public_url/realms/$realm/protocol/openid-connect/token" | json "['access_token']"
