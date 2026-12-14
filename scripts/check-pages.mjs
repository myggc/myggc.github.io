#!/usr/bin/env node
/* Checks that the live site serves every file of the commit GitHub Pages last
   deployed, byte for byte, and runs the deploy again when it does not.

   Why: on 2026-12-13 a Pages deploy reported success while 33 of the site's 94
   files (the home page, data/games.json and assets/js/support.js among them)
   answered "200 OK" with nothing in them. The build GitHub made was complete;
   the copy it published was not, and nothing in the deploy run showed it.
   Running the same deploy again brought the site back. So this looks at what
   the site actually serves and re-runs the deploy when that is wrong.

   Runs from .github/workflows/check-pages.yml, after every deploy and every
   two hours. No dependencies: Node 20+ (built-in fetch).

   Usage:  node scripts/check-pages.mjs [--check]
             --check   report only, never redeploy
   Env:    GITHUB_TOKEN       needed to redeploy (actions: write, pages: write)
           GITHUB_REPOSITORY  owner/name, default myggc/myggc.github.io
           GITHUB_API_URL     default https://api.github.com
           SITE_URL           default https:// + the CNAME file
   Exit:   0  the site is whole, was repaired, or there was nothing to check
           1  the site is broken and was not repaired
*/

import { readFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const CHECK_ONLY = process.argv.includes("--check");
const REPO = process.env.GITHUB_REPOSITORY || "myggc/myggc.github.io";
const API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const SITE = (process.env.SITE_URL
  || "https://" + readFileSync(new URL("../CNAME", import.meta.url), "utf8").trim()).replace(/\/$/, "");
const UA = "GGCPagesCheck/1.0 (+https://github.com/" + REPO + ")";

const PAGES_WORKFLOW = "dynamic/pages/pages-build-deployment";
/* A commit is published at most this many times (the first deploy plus three
   repairs), across every run of this check. If GitHub keeps breaking the same
   deploy, retrying forever would not help; the run fails and shows red. */
const MAX_DEPLOYS_PER_COMMIT = 4;
const REPAIRS_PER_RUN = 3;
const SETTLE_MS = 30_000;          // after a redeploy, before looking at the site
const RECHECK_MS = 60_000;         // an address that looked wrong is looked at again after this
const POLL_MS = 15_000;            // how often a running deploy is asked whether it is done
const DEPLOY_TIMEOUT_MS = 20 * 60_000;
const PARALLEL = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (sha) => String(sha).slice(0, 7);

/* ---------- GitHub API ---------- */

async function api(path, method = "GET") {
  const res = await fetch(API + path, {
    method,
    headers: {
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {})
    }
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

let pagesWorkflowId = null;
async function latestPagesRun() {
  if (!pagesWorkflowId) {
    const { workflows } = await api(`/repos/${REPO}/actions/workflows?per_page=100`);
    const wf = workflows.find((w) => w.path === PAGES_WORKFLOW);
    if (!wf) return null;
    pagesWorkflowId = wf.id;
  }
  const { workflow_runs: runs } = await api(`/repos/${REPO}/actions/workflows/${pagesWorkflowId}/runs?per_page=1`);
  return runs[0] || null;
}

const timesPublished = async (sha) =>
  (await api(`/repos/${REPO}/deployments?environment=github-pages&sha=${sha}&per_page=100`)).length;

/* ---------- what the site should serve ---------- */

/* Every file of the commit, as GitHub Pages publishes it. With .nojekyll the
   files go out exactly as they are in the repository, except .github/ and
   other dot-paths, which are skipped here. Without .nojekyll Jekyll would
   rewrite them and nothing could be compared, so the check stands down. */
async function expectedFiles(sha) {
  const tree = await api(`/repos/${REPO}/git/trees/${sha}?recursive=1`);
  if (tree.truncated) throw new Error(`the file list of ${short(sha)} is too long for one request`);
  const blobs = tree.tree.filter((e) => e.type === "blob" && e.mode !== "120000");
  if (!blobs.some((e) => e.path === ".nojekyll")) return null;
  return blobs.filter((e) => !e.path.split("/").some((part) => part.startsWith(".")));
}

/* One address per file, plus the ones people actually type: / for the home
   page and each top-level page without .html (myggc.ge/games). On 2026-12-13
   "/" was blank while "/index.html" was fine, so both are looked at. */
function addresses(files) {
  const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
  const list = files.map((f) => ({ url: "/" + enc(f.path), path: f.path, sha: f.sha, size: f.size }));
  for (const f of files) {
    const m = /^([^/]+)\.html$/.exec(f.path);
    if (!m || m[1] === "404") continue;
    list.push({ url: m[1] === "index" ? "/" : "/" + encodeURIComponent(m[1]), path: f.path, sha: f.sha, size: f.size });
  }
  return list;
}

/* ---------- what the site does serve ---------- */

// The same id git gives a file, so a page is compared with the commit exactly.
const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

async function look(a) {
  const url = `${SITE}${a.url}?pages-check=${Date.now().toString(36)}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, "Cache-Control": "no-cache" },
        redirect: "follow",
        signal: AbortSignal.timeout(30_000)
      });
      const body = Buffer.from(await res.arrayBuffer());
      if (res.status >= 500 && attempt < 3) { await sleep(5_000 * attempt); continue; }
      if (res.status === 200 && blobSha(body) === a.sha) return null;
      return { ...a, status: res.status, got: body.length };
    } catch (err) {
      if (attempt < 3) { await sleep(5_000 * attempt); continue; }
      return { ...a, status: "no answer", got: 0, error: err.message };
    }
  }
}

async function inParallel(items, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function verify(sha) {
  const files = await expectedFiles(sha);
  if (!files) return { skipped: `${short(sha)} has no .nojekyll, so Pages runs Jekyll over it and the files cannot be compared one to one` };
  const all = addresses(files);
  let bad = (await inParallel(all, look)).filter(Boolean);
  if (bad.length) {
    // A deploy can take a moment to reach every server: look once more before calling it broken.
    console.log(`${bad.length} of ${all.length} addresses looked wrong; looking again in ${RECHECK_MS / 1000}s`);
    await sleep(RECHECK_MS);
    bad = (await inParallel(bad, look)).filter(Boolean);
  }
  return { total: all.length, bad };
}

/* ---------- repair ---------- */

async function waitFor(find, what) {
  const until = Date.now() + DEPLOY_TIMEOUT_MS;
  while (Date.now() < until) {
    await sleep(POLL_MS);
    const run = await find();
    if (run && run.status === "completed") return run;
  }
  throw new Error(`${what} did not finish within ${DEPLOY_TIMEOUT_MS / 60_000} minutes`);
}

/* Re-runs the deploy, which publishes the same commit again. A run older than
   30 days can no longer be re-run; then Pages is asked for a fresh build of the
   branch instead, which publishes its latest commit. */
async function redeploy(run) {
  const asked = Date.now() - 60_000;  // leeway for the runner's clock
  let rerun = true;
  try {
    await api(`/repos/${REPO}/actions/runs/${run.id}/rerun`, "POST");
    console.log(`re-running the deploy of ${short(run.head_sha)} (attempt ${run.run_attempt + 1})`);
  } catch (err) {
    console.log(`could not re-run the deploy (${err.message}); asking Pages for a new build instead`);
    await api(`/repos/${REPO}/pages/builds`, "POST");
    rerun = false;
  }
  return rerun
    ? waitFor(async () => {
        const r = await api(`/repos/${REPO}/actions/runs/${run.id}`);
        return r.run_attempt > run.run_attempt ? r : null;
      }, "the re-run")
    : waitFor(async () => {
        const r = await latestPagesRun();
        return r && r.id !== run.id && Date.parse(r.created_at) >= asked ? r : null;
      }, "the new build");
}

/* ---------- report ---------- */

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n\n");
}
function done(text) {
  console.log(text);
  summary([`✅ ${text}`]);
  process.exit(0);
}
function fail(text, bad = []) {
  console.error(`::error::${text}`);
  summary([`❌ ${text}`, ...(bad.length ? ["", "| answer | bytes | should be | address |", "|---|---|---|---|",
    ...bad.slice(0, 60).map((b) => `| ${b.status} | ${b.got} | ${b.size} | \`${decodeURIComponent(b.url)}\` |`)] : [])]);
  process.exit(1);
}

/* ---------- main ---------- */

async function main() {
  let run = await latestPagesRun();
  if (!run) done("no Pages deploy found; nothing to check");
  if (run.status !== "completed") done(`the deploy of ${short(run.head_sha)} is still running; it is checked once it finishes`);

  for (let repairs = 0; ; repairs++) {
    const sha = short(run.head_sha);
    let problem, bad = [];
    if (run.conclusion !== "success") {
      problem = `the deploy of ${sha} ended "${run.conclusion}"`;
    } else {
      const r = await verify(run.head_sha);
      if (r.skipped) done(r.skipped);
      if (!r.bad.length) {
        done(repairs
          ? `repaired: after ${repairs} redeploy(s) all ${r.total} addresses on ${SITE} serve ${sha} intact`
          : `all ${r.total} addresses on ${SITE} serve ${sha} intact`);
      }
      bad = r.bad;
      for (const b of bad) console.log(`  ${String(b.status).padEnd(9)} ${String(b.got).padStart(7)} bytes (should be ${b.size})  ${decodeURIComponent(b.url)}`);
      // A site that answers nothing at all is down or unreachable, not badly published: a redeploy does not fix that.
      if (bad.length === r.total && bad.every((b) => b.status === "no answer")) {
        fail(`${SITE} did not answer at all; that is not something a redeploy fixes`, bad);
      }
      problem = `${bad.length} of ${r.total} addresses on ${SITE} do not match ${sha}`;
    }
    console.log(problem);

    if (CHECK_ONLY) fail(`${problem} (--check: not redeploying)`, bad);
    if (repairs >= REPAIRS_PER_RUN) fail(`${problem}, still, after ${repairs} redeploys`, bad);
    const latest = await latestPagesRun();
    if (latest && latest.id !== run.id) {
      // Re-running this deploy now would put an older commit over a newer one.
      done(`${problem}, but a newer deploy (${short(latest.head_sha)}) has started since; that one is checked on its own`);
    }
    const n = await timesPublished(run.head_sha);
    if (n >= MAX_DEPLOYS_PER_COMMIT) fail(`${problem}, and ${sha} has already been published ${n} times; not trying again`, bad);

    run = await redeploy(run);
    await sleep(SETTLE_MS);
  }
}

main().catch((err) => fail(err.stack || String(err)));
