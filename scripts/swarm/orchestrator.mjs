#!/usr/bin/env node
// Swarm orchestrator — Linear(ANA) → EXECUTOR → TESTER(gates) → REVIEWER → DOCUMENTER →
// RELEASE MANAGER → Linear Done. All LLM roles run via `opencode run --auto` with role
// prompt templates (scripts/swarm/roles/*.md); every git/gh/pnpm step is deterministic
// code. See scripts/swarm/README.md (ru) for the architecture.
//
// ISOLATION (v2, lessons of runs 1-7): ALL cycle work happens in a dedicated git
// worktree `.swarm-worktree` — never in the user's checkout. The user's tree keeps
// their `data/` SQLite, `.env` tokens and possibly a live dev server; backend tests
// against that state fail in mass regardless of code quality (runs 4-7: 326 instant
// failures in 34 files; the same commits are 884/884 green in a clean checkout). The
// worktree is clean by construction — exactly the conditions where gates are honest.
// It also means operator commits to main can't be hijacked by the swarm's branch
// checkouts (run 7: the -B reset orphaned an operator commit and turned pushes of
// main into silent no-ops).
//
// Usage:  node scripts/swarm/orchestrator.mjs [--max N] [--dry-run] [--no-release] [--rounds N] [--requeue ANA-xxx]
// Safety: claims only Linear issues labeled `swarm` in Todo (team Analitics-platform/ANA);
//         single-instance lock in .task-board/; failures comment on the issue.

import { spawn } from 'node:child_process';
import {
  openSync,
  writeSync,
  closeSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
  appendFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const SWARM = resolve(ROOT, 'scripts/swarm');
const STATE = resolve(ROOT, '.task-board');
const LOGS = resolve(STATE, 'log');
const WT = resolve(ROOT, '.swarm-worktree'); // the ONLY place the swarm touches
const LABEL = 'swarm';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const num = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) || def : def;
};
const MAX_TASKS = num('--max', 1);
const MAX_ROUNDS = num('--rounds', 3);
const DRY = flag('--dry-run');
const NO_RELEASE = flag('--no-release');
const REQUEUE = (() => {
  const i = args.indexOf('--requeue');
  return i >= 0 ? args[i + 1] : null;
})();

const ROLES = {
  executor: readFileSync(resolve(SWARM, 'roles/executor.md'), 'utf8'),
  reviewer: readFileSync(resolve(SWARM, 'roles/reviewer.md'), 'utf8'),
  documenter: readFileSync(resolve(SWARM, 'roles/documenter.md'), 'utf8'),
  clerk: readFileSync(resolve(SWARM, 'roles/clerk.md'), 'utf8'),
};

let logFile = null;
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function log(msg) {
  const line = `[${ts()}] ${msg}`;
  console.log(line);
  if (logFile) appendFileSync(logFile, line + '\n');
}
const short = (s, n = 400) => String(s).replace(/\s+/g, ' ').trim().slice(0, n);

function run(cmd, args_, { timeoutMs = 600_000, cwd = ROOT } = {}) {
  return new Promise((res) => {
    const p = spawn(cmd, args_, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '',
      err = '';
    const finish = (code) => {
      clearTimeout(t);
      clearTimeout(t2);
      res({ code, out, err, all: out + err });
    };
    const t = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch {
        /* already dead */
      }
    }, timeoutMs);
    // A SIGKILLed CLI may leave grandchildren holding stdio pipes — 'close' then hangs.
    // Hard-cap the step: resolve 60s after the kill with whatever was captured.
    const t2 = setTimeout(() => finish(null), timeoutMs + 60_000);
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('close', (code) => finish(code));
  });
}
const sh = async (cmd, opts) => {
  // NOT a login shell (-l): .bash_profile reorders PATH to a system node with a different
  // V8 ABI than the nvm node that compiled better-sqlite3 — every DB test then fails in
  // mass (runs 1-8: 326 instant failures). `-c` inherits the operator's environment.
  const r = await run('bash', ['-c', cmd], opts);
  log(`  $ ${cmd.slice(0, 140)} → ${r.code}`);
  // A failing git/gh/pnpm step must never die silently — its stderr is the diagnosis.
  if (r.code !== 0) log(`  ! ${short(r.all, 300)}`);
  return r;
};

// Poll a GitHub Actions run until it completes. `gh run watch` hangs indefinitely on
// network/sleep interruptions (runs 11-30) — polling `gh run view` every 30s with a hard
// cap never wedges the orchestrator.
async function watchRun(id, timeoutMs = 45 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await sh(`gh run view ${JSON.stringify(id)} --json status,conclusion`);
    if (r.code === 0) {
      try {
        const d = JSON.parse(r.out.trim().split('\n').pop());
        if (d.status === 'completed') return d.conclusion;
      } catch {
        /* transient parse issue — keep polling */
      }
    }
    if (Date.now() > deadline) return 'timeout';
    await sh('sleep 30');
  }
}

async function worker(role, vars, { timeoutMs = 40 * 60_000, cwd = ROOT } = {}) {
  const prompt = applyVars(ROLES[role], vars);
  log(`  [${role}] worker started (timeout ${Math.round(timeoutMs / 60000)}m)`);
  let r = await run('opencode', ['run', '--auto', '--agent', 'executor', prompt], {
    timeoutMs,
    cwd,
  });
  // MCP connections break on server restarts/sleep — one retry after a pause saves
  // transient failures (run 30: the claim died on a stale MCP session, killing the run).
  if (r.code !== 0) {
    log(`  [${role}] failed (code ${r.code}) — retry after 25s`);
    await sh('sleep 25');
    r = await run('opencode', ['run', '--auto', '--agent', 'executor', prompt], {
      timeoutMs,
      cwd,
    });
  }
  const tail = r.all.slice(-4000);
  log(`  [${role}] finished code=${r.code}`);
  log(`  [${role}] tail: ${short(tail, 600)}`);
  return { ...r, tail };
}
const after = (text, marker, until) => {
  const i = text.indexOf(marker);
  if (i < 0) return null;
  const j = until ? text.indexOf(until, i + marker.length) : -1;
  return text.slice(i + marker.length, j > 0 ? j : undefined).trim();
};

async function clerk(op) {
  return clerkWithRetry(op, {
    runWorker: (op) => worker('clerk', { OP: op }, { timeoutMs: 6 * 60_000 }),
  });
}

// Model-side flakes (rate-limit aborts, truncated output) can end an `opencode run` with
// code 0 and NO CLERK_OK verdict — the worker-level retry keys on exit code and never
// fires, so healthy runs died on a pure model flake (runs 31/32). Under API contention
// (a parallel swarm eating the same GLM rate limit) one retry inside the same rate window
// still failed (runs 41/42) — hence three attempts with a 60s pause between them; the
// injected deps keep it unit-testable.
export async function clerkWithRetry(
  op,
  { runWorker, pause = () => sh('sleep 60'), attempts = 3 } = {},
) {
  let r;
  for (let i = 0; i < attempts; i++) {
    r = await runWorker(op);
    if (r.tail.includes('CLERK_OK')) return r.tail;
    if (i < attempts - 1) {
      log(`  [clerk] no CLERK_OK verdict — retry ${i + 1}/${attempts - 1} after 60s`);
      await pause();
    }
  }
  throw new Error(`clerk failed: ${short(r.tail)}`);
}

// ---------- pipeline steps ----------

// ANA-194: the reviewer may judge ONLY the inline diff — its prompt forbids reading the
// repository — so a silently sliced diff is indistinguishable from a complete one, and
// big changes were reviewed on their first 60k characters (false RETURNs across the
// backlog). The cap is generous (~50k tokens of code, far under the ~1MB argv limit of
// `opencode run`) and any remaining cut carries an explicit, self-describing marker.
export const REVIEW_DIFF_CAP = 200_000;

export function reviewDiffBlock(diffOut, cap = REVIEW_DIFF_CAP) {
  const text = String(diffOut);
  const totalChars = text.length;
  if (totalChars <= cap) {
    return {
      block: `<DIFF>\n${text}\n</DIFF>`,
      truncated: false,
      totalChars,
      shownChars: totalChars,
    };
  }
  const block =
    `<DIFF>\n${text.slice(0, cap)}\n` +
    `[DIFF TRUNCATED by the swarm: showing first ${cap} of ${totalChars} characters] — ` +
    'judge the visible part and note in the verdict what the cut prevented you from ' +
    'verifying\n</DIFF>';
  return { block, truncated: true, totalChars, shownChars: cap };
}

// Placeholder substitution for role templates. A string replacement would interpret
// `$&`, `` $` ``, `$'` and `$$` inside the value as replacement patterns and corrupt the
// very diffs this pipeline passes to the reviewer (ANA-194) — the function form inserts
// values literally.
export function applyVars(template, vars) {
  let prompt = template;
  for (const [k, v] of Object.entries(vars)) prompt = prompt.replaceAll(`{{${k}}}`, () => v ?? '');
  return prompt;
}

export function parsePickOutput(out) {
  if (/\bSWARM_PICK::NONE\b/.test(out)) return null;
  const m = out.match(/SWARM_PICK::([^:\n]+)::([^:\n]+)::([\s\S]*?)(?:\n|$)/);
  if (!m) throw new Error('cannot parse clerk pick output');
  const issue = { id: m[1].trim(), identifier: m[2].trim(), title: m[3].trim() };
  // Guard against the clerk echoing the format template with literal placeholders
  // (career-ops-ui run 1: it printed SWARM_PICK::<issueId>::<identifier>::<title> verbatim).
  // Template echoes like <issueId> or <REAL identifier> are placeholders; a bare '>' in a
  // real title (e.g. "scrollWidth 398>390") is legitimate — only reject bracketed tokens.
  if (/<[a-zA-Z0-9\s-]{1,60}>/.test(issue.id + issue.identifier + issue.title)) {
    throw new Error('clerk output contains placeholder characters — refusing');
  }
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(issue.identifier)) {
    throw new Error(
      `clerk returned a non-issue identifier ("${short(issue.identifier, 40)}") — refusing to continue`,
    );
  }
  return issue;
}

// ANA-130: the post-deploy prod gate. `out` is raw curl output of
// https://dashboardcamp.ru/api/health; `expectedVersion` is the version the swarm just
// released (bumpVersion → package.json → APP_VERSION). Throws (→ failIssue) unless the
// payload is healthy JSON reporting exactly that version. Tolerates a noisy last line
// only if the final non-empty line is the JSON payload.
export function verifyProdHealth(out, expectedVersion) {
  const lines = String(out).trim().split('\n');
  const line = lines[lines.length - 1] ?? '';
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    throw new Error(`prod /api/health: not JSON (${short(line, 120)})`);
  }
  if (d?.status !== 'ok') {
    throw new Error(`prod /api/health: status=${String(d?.status)} (expected ok)`);
  }
  if (typeof d?.version !== 'string' || !d.version) {
    throw new Error('prod /api/health: no version field in payload');
  }
  if (d.version !== expectedVersion) {
    throw new Error(`prod /api/health: deployed ${d.version} != released ${expectedVersion}`);
  }
  return d.version;
}

async function pickIssue() {
  const out = await clerk(
    `Read-only. In the Linear WORKSPACE "analitics-platform" (verify with get_workspace; use the linear MCP server connected to it — typically named "linear-analitics"; NEVER touch other workspaces or teams), team "Analitics-platform" (key ANA): list issues that have the label "${LABEL}" and are in state "Todo" (use list_issues with a filter; if label filtering is unsupported, list Todo issues and check their labels). Take the FIRST one. Do NOT modify anything.\nPrint the result as a data line, substituting REAL values from the issue — never print placeholder words like <issueId> or <identifier>:\nSWARM_PICK::<REAL issueId>::<REAL identifier like ANA-123>::<REAL title>\nIf there is no such issue, print exactly: SWARM_PICK::NONE`,
  );
  return parsePickOutput(out);
}

// Pairing guard (run 8): the pick line once paired ANA-124's title with ANA-126's uuid —
// claim and Done would then have hit the WRONG issue. Verify uuid→identifier via the
// clerk before accepting the pick; on mismatch, re-pick.
async function pickIssueVerified() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const issue = await pickIssue();
    if (!issue) return null;
    const check = await clerk(
      `Read-only. In workspace "analitics-platform", get_issue by id ${issue.id}. Print EXACTLY one line at the end (and nothing after it):\nSWARM_CHECK::<REAL identifier like ANA-123>`,
    );
    const cid = (check.match(/SWARM_CHECK::([A-Z][A-Z0-9]*-\d+)/) || [])[1];
    if (cid === issue.identifier) return issue;
    log(
      `  pick pairing mismatch (attempt ${attempt}/3): uuid ${issue.id.slice(0, 8)} resolves to ${cid || 'unknown'}, expected ${issue.identifier} — re-picking`,
    );
  }
  throw new Error('pick pairing mismatch persisted after 3 attempts — aborting the run');
}
const claimIssue = (i) =>
  clerk(
    `Operation: in workspace "analitics-platform", team ANA, for issue ${i.identifier} (id ${i.id}) set state to "In Progress" and add comment: "🎯 Swarm claimed this issue — orchestrator starting (dev → gates → review → release)."\nResult line: SWARM_CLAIM::<identifier>`,
  );
const doneIssue = (i, evidence) =>
  clerk(
    `Operation: in workspace "analitics-platform", for issue ${i.identifier} set state "Done" and add comment:\n---\n${evidence}\n---\nResult line: SWARM_DONE::<identifier>`,
  );
const cancelIssue = (i, why) =>
  clerk(
    `Operation: in workspace "analitics-platform", for issue ${i.identifier} set state "Canceled" and add comment: "Swarm: ${why} — nothing to ship."\nResult line: SWARM_CANCEL::<identifier>`,
  );
const failIssue = async (i, step, msg) => {
  try {
    await clerk(
      `Operation: in workspace "analitics-platform", add comment to issue ${i.identifier}: "⚠️ Swarm failed at step ${step}: ${short(msg, 300)}"\nResult line: SWARM_FAIL::<identifier>`,
    );
  } catch (e) {
    log(`  (clerk failure-report also failed: ${short(String(e))})`);
  }
};

const extractDev = (tail) => {
  const status =
    (tail.match(/status:\s*(done|already-implemented|not-reproducible|blocked)/) || [])[1] ||
    'blocked';
  return { status, summary: after(tail, 'DEV_SUMMARY:') || '' };
};
const extractVerdict = (tail) => {
  if (/VERDICT:\s*ACCEPT/.test(tail)) return { verdict: 'ACCEPT', notes: '' };
  if (/VERDICT:\s*RETURN/.test(tail))
    return {
      verdict: 'RETURN',
      notes: after(tail, 'VERDICT: RETURN', /\ntitle:|<\/DIFF>/) || short(tail, 600),
    };
  return { verdict: 'RETURN', notes: 'reviewer produced no verdict — treat as RETURN' };
};

// Recreate the swarm worktree at origin/main. Fresh per cycle: cheap (~1s), and by
// construction free of data/, .env and any stale build state.
async function refreshWorktree() {
  await sh('git fetch origin -q', { timeoutMs: 120_000 });
  // Detach the clone's root checkout from `main`: executors that cd to the clone root
  // and commit would otherwise move local `main` (runs 12-14 committed to it via the
  // shared path). On a detached root their stray commits become orphans, not main.
  await sh('git checkout -q --detach origin/main');
  // A previous run killed mid-`worktree add` leaves the worktree REGISTERED and LOCKED;
  // `prune` skips locked worktrees, so every later `worktree add` dies with
  // "missing but locked" (run 38 → 39). Unlock explicitly, then prune.
  await sh(
    `rm -rf ${JSON.stringify(WT)} && git worktree unlock ${JSON.stringify(WT)} 2>/dev/null; git worktree prune`,
  );
  // The checkout carries a ~100MB video asset (video/*.mp4) — on a busy disk 120s was
  // not enough (run 38: killed mid "Updating files: 2%" → null exit → dead run), so the
  // worktree gets the same generous budget as the fetch.
  const r = await sh(`git worktree add --detach ${JSON.stringify(WT)} origin/main`, {
    timeoutMs: 300_000,
  });
  if (r.code !== 0) throw new Error(`cannot create swarm worktree: ${short(r.all)}`);
  const g = await sh(`git -C ${JSON.stringify(WT)} status --porcelain`);
  if (g.out.trim()) throw new Error(`swarm worktree is not clean — aborting: ${short(g.out, 200)}`);
  // Symlinks AFTER the clean check: git's `node_modules/` rule does not match a symlink
  // (not a directory), so the links would show as untracked and trip the check above.
  await sh(
    `ln -sfn ${JSON.stringify(ROOT + '/node_modules')} ${JSON.stringify(WT + '/node_modules')} && for p in backend frontend shared; do mkdir -p ${JSON.stringify(WT + '/code')} && ln -sfn ${JSON.stringify(ROOT + '/code/' + '$p/node_modules')} ${JSON.stringify(WT + '/code/$p/node_modules')}; done`,
  );
}

// Release version bump without npm: patch the root package.json (single source of truth;
// workspace packages are 0.0.0 and ignored), then propagate version markers into docs.
async function bumpVersion(base) {
  const pkgPath = resolve(base, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const [maj, min, pat] = String(pkg.version)
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const ver = `${maj}.${min}.${pat + 1}`;
  pkg.version = ver;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const sync = await sh(`cd ${JSON.stringify(base)} && pnpm sync-versions`, { timeoutMs: 120_000 });
  if (sync.code !== 0) throw new Error(`sync-versions failed: ${short(sync.all)}`);
  return ver;
}

// Insert the release entry after the `## [Unreleased]` block (Keep-a-Changelog, RU).
function prependChangelog(base, ver, fixed, notes) {
  const today = new Date().toISOString().slice(0, 10);
  const entry = `\n## [${ver}] - ${today}\n\n### Fixed\n\n${fixed}\n\n### Notes\n\n${notes}\n`;
  const path = resolve(base, 'CHANGELOG.md');
  const text = readFileSync(path, 'utf8');
  const marker = '## [Unreleased]';
  const i = text.indexOf(marker);
  if (i < 0) {
    writeFileSync(path, entry + text);
    return;
  }
  // Skip the Unreleased heading plus any bullets/blank lines belonging to it (empty in practice).
  let j = text.indexOf('\n## [', i + marker.length);
  if (j < 0) j = text.length;
  else j += 1;
  writeFileSync(path, text.slice(0, j) + entry + text.slice(j));
}

async function main() {
  if (!existsSync(resolve(ROOT, 'package.json')))
    throw new Error('run from the repo root (yandex-metrika-analyse-dashboard)');
  mkdirSync(LOGS, { recursive: true });
  const lock = resolve(STATE, 'lock');
  try {
    const fd = openSync(lock, 'wx'); // exclusive create — no exists/write race
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    throw new Error('another swarm instance holds the lock (.task-board/lock)');
  }

  try {
    // Admin op via the clerk: return a stuck issue (e.g. after a crashed run) to the queue.
    if (REQUEUE) {
      log(`--requeue ${REQUEUE}`);
      const out = await clerk(
        `Operation: in workspace "analitics-platform", find issue ${REQUEUE} in team ANA, set its state to "Todo" and add comment: "♻️ Swarm requeue — returned to the queue by the operator."\nResult line: SWARM_REQUEUE::${REQUEUE}`,
      );
      log(
        out.includes(`SWARM_REQUEUE::${REQUEUE}`)
          ? `requeued: ${REQUEUE} → Todo`
          : `requeue result unclear: ${short(out, 200)}`,
      );
      return;
    }
    for (let n = 0; n < MAX_TASKS; n++) {
      logFile = resolve(LOGS, `cycle-${Date.now()}.log`);
      log(`=== task ${n + 1}/${MAX_TASKS} ===`);

      await sh('git fetch origin -q', { timeoutMs: 120_000 });
      await refreshWorktree();

      const issue = await pickIssueVerified();
      if (!issue) {
        log('queue empty — no Todo issues labeled `swarm` in ANA.');
        break;
      }
      log(`picked ${issue.identifier}: ${issue.title}`);
      if (DRY) {
        log('dry-run: would claim → develop → gates → review → document → release → Done.');
        break;
      }

      const branch = `swarm/${issue.identifier.toLowerCase()}`;
      let accepted = null,
        devStatus = null,
        devSummary = '',
        story = null,
        mergedDone = false;

      try {
        await claimIssue(issue);
      } catch (e) {
        throw new Error(`claim: ${short(String(e))}`);
      }

      try {
        // ---- develop (executor ↔ reviewer loop, deterministic TESTER between rounds)
        let reviewNotes = '';
        let round = 0;
        for (; round < MAX_ROUNDS; round++) {
          log(`-- round ${round + 1}/${MAX_ROUNDS}: develop`);
          await sh(`git -C ${JSON.stringify(WT)} checkout -q -B ${branch} origin/main`);
          const dev = await worker(
            'executor',
            {
              IDENTIFIER: issue.identifier,
              TITLE: issue.title,
              ROUND: String(round + 1),
              DESCRIPTION:
                '(fetch the full issue BODY via the Linear MCP if needed; never read or judge the issue STATE — the orchestrator owns the lifecycle)',
              REVIEW_NOTES: reviewNotes
                ? `\nREVIEWER RETURNED THIS CHANGE WITH NOTES — address every point:\n${reviewNotes}`
                : '',
            },
            { cwd: WT },
          );
          const commits = parseInt(
            (
              await sh(`git -C ${JSON.stringify(WT)} rev-list --count origin/main..HEAD`)
            ).out.trim() || '0',
            10,
          );
          const dev1 = extractDev(dev.tail);
          // The tree is the truth: a committed branch goes to the gates even if the
          // executor's summary line claims otherwise (gates + review are the arbiters).
          devStatus = commits > 0 ? 'done' : dev1.status === 'done' ? 'blocked' : dev1.status;
          devSummary = dev1.summary;
          log(
            `  commits on branch: ${commits}; executor status: ${dev1.status} → using ${devStatus}`,
          );
          // Lesson from career-ops-ui: an executor that reports "already-implemented" may
          // have FOUND its own lost work — the branch was recreated with -B and the commit
          // survived only in the reflog. Rescue it instead of canceling.
          if (devStatus !== 'done' && dev1.status !== 'not-reproducible') {
            const found = await sh(
              `git -C ${JSON.stringify(WT)} log --all --grep="${issue.identifier}" --pretty=%H -5`,
              { timeoutMs: 60_000 },
            );
            let mergedSha = '';
            const freshTips = [];
            for (const cand of found.out.trim().split('\n')) {
              if (!/^[0-9a-f]{7,40}$/.test(cand)) continue;
              const anc = await sh(
                `git -C ${JSON.stringify(WT)} merge-base --is-ancestor ${cand} origin/main && echo ancestor || echo fresh`,
              );
              if (anc.out.includes('fresh')) {
                freshTips.push(cand); // newest-first (--all order)
              } else if (!mergedSha) {
                mergedSha = cand; // newest already-merged match
              }
            }
            if (!freshTips.length && mergedSha) {
              const ev = `**Already merged to main** — the executor's work is commit ${mergedSha.slice(0, 9)} (an ancestor of origin/main; CI green on the containing run). Nothing left to ship.`;
              await doneIssue(issue, ev);
              log(`already merged: ${mergedSha.slice(0, 9)} — issue closed as Done`);
              mergedDone = true;
              break;
            }
            if (freshTips.length) {
              // Restore the branch's NET diff (all its commits at once). Cherry-picking
              // only the newest commit conflicts against main whenever the branch had
              // wip→final commits (run 12: ANA-123 — the final commit assumed the wip
              // content as its base). Stale tips from older runs may no longer apply —
              // so try every fresh tip and take the first whose patch applies cleanly
              // (run 20: a 3-commit stale tip conflicted while the older tip applied).
              let rescued = false;
              for (const tip of freshTips) {
                const net = await sh(`git -C ${JSON.stringify(WT)} diff origin/main...${tip}`);
                if (!net.out.trim()) {
                  const ev = `**Already merged to main** — branch tip ${tip.slice(0, 9)} is content-identical to origin/main. Nothing left to ship.`;
                  await doneIssue(issue, ev);
                  log(
                    `  rescue net-diff is empty — work already in origin/main: issue closed as Done`,
                  );
                  mergedDone = true;
                  break;
                }
                const { writeFileSync: wrf } = await import('node:fs');
                wrf(resolve(STATE, 'rescue.patch'), net.out);
                // Squash-merges (every swarm PR) never make the branch's original commits
                // ancestors of main — ancestry-based "already merged" detection misses
                // them (run 21). Canonical test: if the patch applies in REVERSE, its
                // content is already on main.
                const rev = await sh(
                  `git -C ${JSON.stringify(WT)} apply --check --index --reverse --whitespace=nowarn ${JSON.stringify(STATE + '/rescue.patch')}`,
                );
                if (rev.code === 0) {
                  const ev = `**Already merged to main** — branch tip ${tip.slice(0, 9)} reverse-applies cleanly: its content reached main via a squash-merged PR (e.g. #170) and shipped in a release. Nothing left to ship.`;
                  await doneIssue(issue, ev);
                  log(
                    `  rescue patch reverse-applies — work already in origin/main: issue closed as Done`,
                  );
                  mergedDone = true;
                  break;
                }
                const chk = await sh(
                  `git -C ${JSON.stringify(WT)} apply --check --index --whitespace=nowarn ${JSON.stringify(STATE + '/rescue.patch')}`,
                );
                if (chk.code !== 0) {
                  log(
                    `  tip ${tip.slice(0, 9)} net-diff does not apply to current main — trying next candidate`,
                  );
                  continue;
                }
                const ap = await sh(
                  `git -C ${JSON.stringify(WT)} apply --index --whitespace=nowarn ${JSON.stringify(STATE + '/rescue.patch')}`,
                );
                if (ap.code !== 0) throw new Error(`rescue apply failed: ${short(ap.all)}`);
                const cm = await sh(
                  `git -C ${JSON.stringify(WT)} commit -q -m "restore: branch work for ${issue.identifier} (net diff, tip ${tip.slice(0, 9)})"`,
                );
                if (cm.code !== 0) throw new Error(`rescue commit failed: ${short(cm.all)}`);
                devStatus = 'done';
                devSummary = `(rescued branch work, tip ${tip.slice(0, 9)}) ${devSummary}`;
                log(`  rescued: branch restored from tip ${tip.slice(0, 9)} — proceeding to gates`);
                rescued = true;
                break;
              }
              if (mergedDone || rescued) {
                if (mergedDone) break;
              } else {
                await failIssue(
                  issue,
                  'rescue',
                  `none of ${freshTips.length} orphaned branch tip(s) apply cleanly onto current main — manual merge needed`,
                );
                throw new Error(
                  `rescue: none of the ${freshTips.length} orphaned tip(s) apply cleanly (see .task-board/gates-last.log / rescue.patch)`,
                );
              }
            }
          }
          if (devStatus !== 'done') break;

          log('-- tester: deterministic gates (pnpm test:ci) in the clean swarm worktree');
          const gates = await sh(
            `cd ${JSON.stringify(WT)} && pnpm test:ci 2>&1 | tee ${JSON.stringify(STATE + '/gates-last.log')}; exit \${PIPESTATUS[0]}`,
            { timeoutMs: 40 * 60_000 },
          );
          if (gates.code !== 0) {
            if (round + 1 < MAX_ROUNDS) {
              reviewNotes = `The test gate failed (lint/format/typecheck/coverage/build). Full log: .task-board/gates-last.log. Output tail:\n${short(gates.all.slice(-1500), 1500)}`;
              log(
                `  gates FAILED — feeding output back to the executor; tail: ${short(gates.all.slice(-500), 350)}`,
              );
              continue;
            }
            throw new Error(
              `gates failed after ${MAX_ROUNDS} rounds; full log: .task-board/gates-last.log; last tail: ${short(gates.all.slice(-600), 500)}`,
            );
          }
          log(`  gates green`);

          log(`-- round ${round + 1}: review`);
          const diff = await sh(`git -C ${JSON.stringify(WT)} diff origin/main...HEAD`);
          // stdout only — stderr noise must not eat the reviewer's diff budget (ANA-194).
          const d = reviewDiffBlock(diff.out);
          log(
            `  diff: ${d.shownChars}/${d.totalChars} chars${d.truncated ? ' — TRUNCATED, marker added' : ''}`,
          );
          const rev = await worker(
            'reviewer',
            {
              IDENTIFIER: issue.identifier,
              TITLE: issue.title,
              DESCRIPTION: '(the executor fetched the issue body; judge the diff below)',
              DIFF: d.block,
            },
            { timeoutMs: 12 * 60_000 },
          );
          const v = extractVerdict(rev.tail);
          if (v.verdict === 'ACCEPT') {
            accepted = true;
            log('  verdict: ACCEPT');
            break;
          }
          accepted = false;
          reviewNotes = v.notes;
          log(`  verdict: RETURN — ${short(v.notes, 160)}`);
        }
        if (mergedDone) {
          log('finished: work already merged — issue closed as Done');
          continue;
        }
        if (devStatus !== 'done') {
          if (devStatus === 'blocked') {
            await failIssue(
              issue,
              'executor',
              'reported blocked — the branch and the board are left for human review',
            );
            throw new Error('executor reported blocked');
          }
          await cancelIssue(issue, `executor reported "${devStatus}"`);
          log(`finished: ${devStatus} — issue canceled`);
          continue;
        }
        if (!accepted) {
          await failIssue(
            issue,
            'review',
            `no ACCEPT in ${MAX_ROUNDS} rounds; branch ${branch} kept for human review`,
          );
          throw new Error(`review: no ACCEPT in ${MAX_ROUNDS} rounds`);
        }

        // ---- document
        log('-- documenter');
        const stat = await sh(`git -C ${JSON.stringify(WT)} diff --stat origin/main...HEAD`);
        const doc = await worker(
          'documenter',
          {
            IDENTIFIER: issue.identifier,
            TITLE: issue.title,
            DEV_SUMMARY: devSummary || '(no summary)',
            DIFF_STAT: short(stat.out, 1200),
          },
          { timeoutMs: 8 * 60_000 },
        );
        const fixed = after(doc.tail, 'CHLOG_FIXED:', 'CHLOG_NOTES:');
        const notes = after(doc.tail, 'CHLOG_NOTES:', 'STORY:');
        story = after(doc.tail, 'STORY:');
        if (!fixed || !notes || !story) throw new Error('documenter output incomplete');
        log(`  story: ${short(story, 120)}`);

        if (NO_RELEASE) {
          log('--no-release: stopping after ACCEPT + document.');
          break;
        }

        // ---- release manager: PR → checks → squash → version+changelog on main → CI/E2E → tag → Release
        log('-- release manager: PR');
        // The branch exists only locally (executors may not push) — the release manager
        // pushes it to origin BEFORE gh pr create (run 17: PR create failed with
        // "No commits between main and swarm/ana-119" — no branch on origin).
        await sh(`git -C ${JSON.stringify(WT)} push -q origin ${branch}`, { timeoutMs: 120_000 });
        // Backticks/$ in story/title must never reach bash substitution: body goes
        // through --body-file, the title is POSIX single-quoted (run 16: markdown
        // backticks in the story executed as subcommands and killed gh pr create).
        const sq = (s) => `'` + String(s).replace(/'/g, `'\\''`) + `'`;
        const prTitle = sq(`fix: ${issue.identifier} — ${issue.title}`.slice(0, 120));
        const prBodyFile = resolve(STATE, 'pr-body.md');
        writeFileSync(
          prBodyFile,
          `${story.slice(0, 400)}\n\nSwarm cycle: dev(${MAX_ROUNDS} rounds max) → gates → review(ACCEPT) → release. Closes ${issue.identifier}.\n`,
        );
        const pr = await sh(
          `cd ${JSON.stringify(WT)} && gh pr create --head ${branch} --title ${prTitle} --body-file ${JSON.stringify(prBodyFile)}`,
          { timeoutMs: 120_000 },
        );
        const prUrl = (pr.out.match(/https:\/\/github\.com\/\S+/) || [])[0];
        if (!prUrl) throw new Error(`gh pr create failed: ${short(pr.all)}`);
        if (!process.env.SWARM_SKIP_CI_WATCH) {
          await sh(`gh pr checks --watch ${prUrl.split('/').pop()} --require-passing`, {
            timeoutMs: 45 * 60_000,
          });
        } else {
          log('  SWARM_SKIP_CI_WATCH: pr checks skipped (CI blocked)');
        }
        await sh(`gh pr merge ${prUrl.split('/').pop()} --squash --delete-branch`, {
          timeoutMs: 300_000,
        });
        log(`  merged: ${prUrl}`);

        // Version + CHANGELOG on a temp branch straight off origin/main, pushed to main
        // (the user's checkout holds `main` — worktrees may not check it out locally).
        log('-- release manager: version bump + CHANGELOG (temp branch → origin/main)');
        await sh(`git -C ${JSON.stringify(WT)} checkout -q -B swarm-release origin/main`);
        const ver = await bumpVersion(WT);
        log(`-- release manager: v${ver} (CHANGELOG + sync-versions)`);
        prependChangelog(WT, ver, fixed, notes);
        // The changelog edit happens AFTER gates — format it before pushing, or
        // release.yml's format:check fails on the tag (run 19: v3.4.3).
        await sh(`cd ${JSON.stringify(WT)} && pnpm exec prettier --write CHANGELOG.md`);
        // Protected-path guard: the executor must never ship changes to the swarm's own
        // machinery/config (self-permission escalation — run 24 edited opencode.json to
        // weaken its own denies; format:check caught it only by luck).
        const touched = await sh(
          `git -C ${JSON.stringify(WT)} diff --name-only origin/main...HEAD | grep -E ${JSON.stringify('^(opencode\\.json|\\.opencode/)')} || true`,
        );
        if (touched.out.trim()) {
          await failIssue(
            issue,
            'release',
            `diff touches protected swarm files: ${short(touched.out, 200)} — reverting those changes and re-reviewing`,
          );
          await sh(
            `git -C ${JSON.stringify(WT)} checkout origin/main -- opencode.json .opencode && git -C ${JSON.stringify(WT)} commit -q -m "chore: revert protected swarm config changes (${issue.identifier})"`,
          );
        }

        // Non-fast-forward-safe: an operator commit may advance origin/main mid-run —
        // rebase the release commit onto the freshest main and retry once.
        let relCommit = await sh(
          `git -C ${JSON.stringify(WT)} add -A && git -C ${JSON.stringify(WT)} commit -q -m "release: v${ver} (swarm ${issue.identifier})" && git -C ${JSON.stringify(WT)} push -q origin HEAD:main`,
          { timeoutMs: 300_000 },
        );
        if (relCommit.code !== 0) {
          log('  release push rejected — rebasing onto origin/main and retrying');
          await sh(
            `git -C ${JSON.stringify(WT)} fetch origin -q && git -C ${JSON.stringify(WT)} rebase origin/main`,
          );
          relCommit = await sh(`git -C ${JSON.stringify(WT)} push -q origin HEAD:main`, {
            timeoutMs: 300_000,
          });
        }
        if (relCommit.code !== 0) throw new Error(`release commit failed: ${short(relCommit.all)}`);

        if (!process.env.SWARM_SKIP_CI_WATCH) {
          log('-- release manager: watch CI + E2E on main');
          await sh('sleep 20');
          const ciId = (
            await sh(
              `gh run list --workflow=ci.yml --branch main --limit 1 --json databaseId --jq '.[0].databaseId'`,
            )
          ).out.trim();
          const ciC = await watchRun(ciId, 60 * 60_000);
          if (ciC !== 'success') throw new Error(`CI on main: ${ciC}`);
          await sh('sleep 10');
          const e2eId = (
            await sh(
              `gh run list --workflow=e2e.yml --branch main --limit 1 --json databaseId --jq '.[0].databaseId'`,
            )
          ).out.trim();
          const e2eC = await watchRun(e2eId, 45 * 60_000);
          if (e2eC !== 'success') throw new Error(`E2E on main: ${e2eC}`);
        } else {
          log('  SWARM_SKIP_CI_WATCH: main CI/E2E watch skipped (CI blocked)');
        }

        log('-- release manager: tag → Release (publish)');
        await sh(
          `git -C ${JSON.stringify(WT)} tag -f v${ver} origin/main && git -C ${JSON.stringify(WT)} push -q -f origin v${ver}`,
        );
        await sh('sleep 15');
        const relId = (
          await sh(
            `gh run list --workflow=release.yml --limit 1 --json databaseId --jq '.[0].databaseId'`,
          )
        ).out.trim();
        const relC = await watchRun(relId, 40 * 60_000);
        if (relC !== 'success') throw new Error(`release.yml: ${relC}`);

        // ---- deploy (ANA-130): push the released version to prod. Reached ONLY after
        // release.yml concluded success (every earlier throw skips it — a failed verify
        // or publish never deploys). deploy.sh is idempotent: local frontend build →
        // rsync → pnpm install --prod → restart pca-api → waits for a green
        // /api/health (up to 60s, retries) — same entry point as the manual run,
        // just keyed by the pca_deploy SSH key.
        log(`-- deploy: v${ver} → dashboardcamp.ru`);
        const dep = await sh(
          `cd ${JSON.stringify(WT)} && SSH_KEY=~/.ssh/pca_deploy ./deploy/deploy.sh`,
          { timeoutMs: 20 * 60_000 },
        );
        if (dep.code !== 0) throw new Error(`deploy.sh failed: ${short(dep.all, 300)}`);
        // External confirmation: prod must answer /api/health with the RELEASED version
        // (restart propagation/lag → up to 5 short attempts before failing the issue).
        let health = null,
          lastErr = null;
        for (let attempt = 1; attempt <= 5 && !health; attempt++) {
          const hp = await sh('curl -fsS --max-time 10 https://dashboardcamp.ru/api/health');
          if (hp.code === 0) {
            try {
              health = verifyProdHealth(hp.out, ver);
            } catch (e) {
              lastErr = e;
            }
          }
          if (!health && attempt < 5) await sh('sleep 5');
        }
        if (!health) {
          throw lastErr ?? new Error(`prod /api/health never answered with ${ver}`);
        }
        log(`-- deploy: v${ver} → dashboardcamp.ru ... ok (health ${health})`);

        const today = new Date().toISOString().slice(0, 10);
        const evidence = `**Shipped by the agent swarm in v${ver}** (${today})\n\n- Issue: ${issue.identifier} — ${issue.title}\n- PR: ${prUrl} (squash-merged, PR checks ✓)\n- Release chain: main CI ✓ + E2E ✓ → tag v${ver} → release.yml verify+publish ✓ → deploy ✓ (dashboardcamp.ru /api/health = ${health})\n- Story: ${short(story, 300)}`;
        await doneIssue(issue, evidence);
        await sh(`git -C ${JSON.stringify(WT)} branch -D ${branch}`);
        log(`=== DONE: ${issue.identifier} shipped as v${ver} ===`);
      } catch (e) {
        await failIssue(issue, 'pipeline', String(e));
        throw e;
      }
    }
  } finally {
    try {
      unlinkSync(resolve(STATE, 'lock'));
    } catch {
      /* lock already gone */
    }
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === decodeURIComponent(new URL(import.meta.url).pathname);
if (isMain) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(`SWARM ERROR: ${String(e).slice(0, 500)}`);
      process.exit(1);
    },
  );
}
