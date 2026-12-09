import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dir, "upstream-check.sh")
const HEAD = "5722ceb2fca1d4f7a957ba09e93492d1c7b5d02f"
const OLD_HEAD = "636ef1e93c4b0a5d2e7f8a1b6c9d0e3f4a5b6c7d"
const marker = (sha: string) => `<!-- upstream-check:${sha} -->`

// Stands in for the gh CLI: answers from a JSON state file the way gh does (including --jq and
// --state) and records every issue it is asked to create or close.
const FAKE_GH = String.raw`#!/usr/bin/env bash
set -euo pipefail
state=$(cat "$FAKE_GH_STATE")
flag() { local name=$1; shift; while [ $# -gt 0 ]; do if [ "$1" = "$name" ]; then printf '%s' "$2"; return; fi; shift; done; }
record() { printf '%s\n' "$1" >> "$FAKE_GH_LOG"; }
case "$1 $2" in
  "api repos/"*/branches/*) out=$(jq '.branch' <<<"$state") ;;
  "api repos/"*/compare/*) record "$(jq -cn --arg path "$2" '{op: "compare", path: $path}')"; out=$(jq '.compare' <<<"$state") ;;
  "issue list") out=$(jq --arg state "$(flag --state "$@")" '.issues | map(select($state == "all" or .state == ($state | ascii_upcase)))' <<<"$state") ;;
  "issue create")
    record "$(jq -cn --arg title "$(flag --title "$@")" --arg body "$(flag --body "$@")" '{op: "create", title: $title, body: $body}')"
    echo "https://github.com/fork/moemail/issues/99"; exit 0 ;;
  "issue close")
    record "$(jq -cn --arg number "$3" --arg comment "$(flag --comment "$@")" '{op: "close", number: ($number | tonumber), comment: $comment}')"
    exit 0 ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
filter=$(flag --jq "$@")
if [ -n "$filter" ]; then jq -r "$filter" <<<"$out"; else printf '%s\n' "$out"; fi
`

type Alert = { number: number; title: string; body: string; state: "OPEN" | "CLOSED" }
type Call = { op: "compare"; path: string } | { op: "create"; title: string; body: string } | { op: "close"; number: number; comment: string }

function runCheck({ behind, issues = [] }: { behind: number; issues?: Alert[] }) {
  const dir = mkdtempSync(join(tmpdir(), "upstream-check-"))
  writeFileSync(join(dir, "gh"), FAKE_GH)
  chmodSync(join(dir, "gh"), 0o755)
  const commits = Array.from({ length: behind }, (_, i) => ({
    sha: `${i}0000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    commit: { message: `upstream change ${i}\n\ndetails` },
  }))
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      branch: { commit: { sha: HEAD } },
      compare: { ahead_by: behind, commits, html_url: "https://github.com/fork/moemail/compare/diff" },
      issues,
    }),
  )
  const log = join(dir, "calls.log")
  const result = Bun.spawnSync(["bash", SCRIPT], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_GH_STATE: join(dir, "state.json"),
      FAKE_GH_LOG: log,
      REPO: "fork/moemail",
      OWNER: "fork-owner",
      UPSTREAM: "beilunyang/moemail",
      BRANCH: "master",
    },
  })
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
  const calls: Call[] = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : []
  return {
    compared: calls.flatMap((call) => (call.op === "compare" ? [call.path] : [])),
    created: calls.flatMap((call) => (call.op === "create" ? [call] : [])),
    closed: calls.flatMap((call) => (call.op === "close" ? [{ number: call.number, comment: call.comment }] : [])),
  }
}

const alert = (number: number, head: string, state: Alert["state"]): Alert => ({
  number,
  title: `上游有提交未合并（最新 ${head.slice(0, 7)}）`,
  body: `details\n\n${marker(head)}`,
  state,
})

describe("upstream check", () => {
  test("opens one alert that mentions the owner when upstream has unmerged commits", () => {
    const { created, closed } = runCheck({ behind: 2 })

    expect(created).toHaveLength(1)
    expect(created[0].title).toContain("2")
    expect(created[0].title).toContain(HEAD.slice(0, 7))
    expect(created[0].body).toContain("@fork-owner")
    expect(created[0].body).toContain("upstream change 0")
    expect(created[0].body).toContain("upstream change 1")
    expect(created[0].body).toContain(marker(HEAD))
    expect(closed).toEqual([])
  })

  test("compares the fork with the same upstream head it reports", () => {
    const { compared } = runCheck({ behind: 2 })

    expect(compared).toEqual([`repos/fork/moemail/compare/master...${HEAD}`])
  })

  test("does not raise an alert again for a head the owner already has, open or closed", () => {
    const { created, closed } = runCheck({ behind: 2, issues: [alert(5, HEAD, "CLOSED")] })

    expect(created).toEqual([])
    expect(closed).toEqual([])
  })

  test("replaces the alert for an older upstream head", () => {
    const { created, closed } = runCheck({ behind: 3, issues: [alert(7, OLD_HEAD, "OPEN")] })

    expect(created).toHaveLength(1)
    expect(closed).toEqual([{ number: 7, comment: expect.stringContaining("#99") }])
  })

  test("closes leftover alerts even when the current head already has one", () => {
    const { created, closed } = runCheck({
      behind: 3,
      issues: [alert(7, OLD_HEAD, "OPEN"), alert(8, HEAD, "OPEN")],
    })

    expect(created).toEqual([])
    expect(closed).toEqual([{ number: 7, comment: expect.stringContaining("#8") }])
  })

  test("closes every open alert once the fork has caught up", () => {
    const { created, closed } = runCheck({
      behind: 0,
      issues: [alert(8, HEAD, "OPEN"), alert(6, OLD_HEAD, "CLOSED")],
    })

    expect(created).toEqual([])
    expect(closed).toEqual([{ number: 8, comment: expect.stringContaining(HEAD.slice(0, 7)) }])
  })

  test("leaves issues it did not open alone", () => {
    const { closed } = runCheck({
      behind: 0,
      issues: [{ number: 3, title: "[upstream] Translation discussion", body: "notes", state: "OPEN" }],
    })

    expect(closed).toEqual([])
  })
})
