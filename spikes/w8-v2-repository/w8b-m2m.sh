#!/usr/bin/env bash
# W8b: call the v2 repository routes with an M2M (client credentials) token. Read-only.
# Needs AMP_M2M_CLIENT_ID and AMP_M2M_CLIENT_SECRET from a workspace M2M application with
# amp.api:projects:read and amp.git:read. Prints status codes, token claims (not the token), and sizes.
set -u
AMP=https://ampcode.com
TOKEN_URL=https://auth.ampcode.com/oauth2/token
SCOPES="amp.api:projects:read amp.git:read"
: "${AMP_M2M_CLIENT_ID:?}" "${AMP_M2M_CLIENT_SECRET:?}"

token() { # $1: extra form field or empty
  curl -s -X POST "$TOKEN_URL" -u "$AMP_M2M_CLIENT_ID:$AMP_M2M_CLIENT_SECRET" \
    -d grant_type=client_credentials --data-urlencode "scope=$SCOPES" ${1:+--data-urlencode "$1"}
}
for extra in "resource=$AMP/api/v2" ""; do
  r=$(token "$extra")
  tok=$(jq -r '.access_token // empty' <<<"$r")
  echo "token request ${extra:-(no resource)}: $(jq -c 'del(.access_token)' <<<"$r")"
  [ -n "$tok" ] && break
done
[ -z "$tok" ] && exit 1
echo "claims: $(cut -d. -f2 <<<"$tok" | tr '_-' '/+' | base64 -d 2>/dev/null | jq -c '{iss, aud, scope, exp, sub, org_id, workspace_id: (.workspace_id // .["https://ampcode.com/workspace_id"] // null)}')"

H="Authorization: Bearer $tok"
get() { curl -s -o /tmp/w8b.json -w '%{http_code}' "$AMP$1" -H "$H"; }
echo "GET /api/v2/actor $(get /api/v2/actor) $(jq -c '{type, scopes}' /tmp/w8b.json 2>/dev/null)"
echo "GET /api/v2/workspace/projects $(get /api/v2/workspace/projects)"
echo "projects listed: $(jq '.projects | length' /tmp/w8b.json), repository fields: $(jq -c '[.projects[].repository | objects | keys] | add | unique' /tmp/w8b.json)"
# Pick an Amp-hosted project; the routes read Amp-hosted repositories.
PROJECT=${PROJECT:-$(jq -r '[.projects[] | select(.archived != true)][0].id // empty' /tmp/w8b.json)}
echo "probing project ${PROJECT:-none}: $(jq -c --arg p "$PROJECT" '.projects[] | select(.id == $p) | {name, namespace, repository}' /tmp/w8b.json)"
[ -z "$PROJECT" ] && exit 0
REF=${REF:-HEAD}
base="/api/v2/workspace/projects/$PROJECT/repository"
for p in "$base/contents?ref=$REF" "$base/contents/README.md?ref=$REF" "$base/paths/search?ref=$REF&q=README" "$base/content/search?ref=$REF&q=amp" "$base/commits/search?ref=$REF&q=a" "$base/diff?ref=$REF"; do
  code=$(get "$p")
  printf '%s %s bytes=%s keys=%s err=%s\n' "$code" "$p" "$(wc -c </tmp/w8b.json)" "$(jq -c 'if type=="object" then keys else type end' /tmp/w8b.json 2>/dev/null)" "$(jq -c '.error // empty' /tmp/w8b.json 2>/dev/null)"
done
rm -f /tmp/w8b.json
