#!/usr/bin/env bash
# Keeps the upstream alert current. While upstream has commits this fork has not merged, one issue for
# the latest upstream head is open and mentions the owner. An alert that already exists for that head,
# open or closed, is not raised again, so closing it acknowledges it. Alerts are recognised by a marker
# in their body; other open alerts are closed as superseded, and all of them once the fork caught up.
# Env: GH_TOKEN, REPO (owner/name), OWNER, UPSTREAM (owner/name), BRANCH (same name in both repos).
set -euo pipefail

head=$(gh api "repos/${UPSTREAM}/branches/${BRANCH}" --jq '.commit.sha')
short=${head:0:7}
marker="<!-- upstream-check:${head} -->"
compare=$(gh api "repos/${REPO}/compare/${BRANCH}...${head}")
behind=$(jq -r '.ahead_by' <<<"$compare")
alerts=$(gh issue list -R "$REPO" --state all --limit 100 --json number,body,state \
  | jq 'map(select(.body | contains("<!-- upstream-check:")))')

current=""
if [ "$behind" -gt 0 ]; then
  current=$(jq -r --arg marker "$marker" 'map(select(.body | contains($marker))) | .[0].number // empty' <<<"$alerts")
  if [ -z "$current" ]; then
    body=$(jq -r --arg owner "$OWNER" --arg upstream "$UPSTREAM" --arg branch "$BRANCH" --arg marker "$marker" '
      "@\($owner) 上游 \($upstream) 的 \($branch) 有 \(.ahead_by) 个提交还没合并进本仓库：\n\n"
      + ([.commits[] | "- \(.sha[:7]) \(.commit.message | split("\n")[0])"] | join("\n"))
      + "\n\n对比：\(.html_url)\n\n"
      + "合并：仓库首页 Sync fork → Update branch，或在本地 `git fetch upstream && git merge upstream/\($branch)`。合并后推送 v* tag 触发部署。\n\n"
      + $marker
    ' <<<"$compare")
    url=$(gh issue create -R "$REPO" --title "上游有 ${behind} 个提交未合并（最新 ${short}）" --body "$body")
    current=${url##*/}
  fi
  comment="已由 #${current} 取代。"
else
  comment="已合并上游 ${UPSTREAM}@${short}。"
fi

for number in $(jq -r --arg current "$current" \
  '.[] | select(.state == "OPEN" and (.number | tostring) != $current) | .number' <<<"$alerts"); do
  gh issue close "$number" -R "$REPO" --comment "$comment"
done
echo "Upstream ${UPSTREAM}@${short}: ${behind} commits not merged, alert ${current:-none}"
