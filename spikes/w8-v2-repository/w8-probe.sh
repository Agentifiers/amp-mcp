#!/usr/bin/env bash
# W8: which credentials reach project repository contents? Read-only. Needs AMP_PAT.
# Prints only HTTP status and error codes, never response bodies with data or the token.
set -u
AMP=https://ampcode.com
PROJECT=${PROJECT:-20ae9ffa-ff27-4d0a-af14-7d8c08ad3a1f}   # amp-mcp
THREAD=${THREAD:?set THREAD to a thread you own}
H="Authorization: Bearer $AMP_PAT"
echo "token shape: $(python3 -c 'import os,re;t=os.environ["AMP_PAT"];print("CLI access token (user key)" if re.fullmatch(r"sgamp_user_[A-Z0-9]{26}_[a-f0-9]{64}",t) else "v2 personal access token" if t.startswith("amp_pat_") else "other")')"
for p in /api/v2/actor "/api/v2/user/threads?limit=1" /api/v2/workspace/projects \
  "/api/v2/workspace/projects/$PROJECT/repository/contents" \
  "/api/v2/workspace/projects/$PROJECT/repository/paths/search?query=README"; do
  printf 'v2 GET %-75s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' "$AMP$p" -H "$H")"
done
internal() { curl -s -X POST "$AMP/api/internal?$1" -H "$H" -H 'content-type: application/json' -d "{\"method\":\"$1\",\"params\":$2}" | jq -c '{ok, code:.error.code, message:.error.message}'; }
echo "internal readRepository resolve: $(internal readRepository "{\"thread\":\"$THREAD\",\"project\":\"$PROJECT\",\"operation\":\"resolve\"}")"
echo "internal listRepositoryProjects: $(internal listRepositoryProjects "{\"thread\":\"$THREAD\",\"limit\":5,\"offset\":0}")"
echo "internal getProject:             $(internal getProject "{\"projectID\":\"$PROJECT\"}")"
echo "internal listAccessibleProjects: $(internal listAccessibleProjects '{}')"
