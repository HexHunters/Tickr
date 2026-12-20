#!/usr/bin/env node
// PR review helper built on the gh CLI (works without the GitHub MCP server).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORK_DIR = join(tmpdir(), 'tickr-pr-review');
const MAX_BUFFER = 256 * 1024 * 1024;
const EVENTS = new Set(['COMMENT', 'REQUEST_CHANGES', 'APPROVE']);
const SIDES = new Set(['LEFT', 'RIGHT']);

const USAGE = `Usage: node pr-review.mjs <command> <pr-number> [args]

Commands:
  context  <pr>                           Metadata, checks, files; saves the diff
  diff     <pr>                           Save the full diff and print its path
  comments <pr>                           Existing reviews and comments
  worktree <pr>                           Check out the PR head in an isolated worktree
  init     <pr>                           Create a review draft bound to the head SHA
  validate <pr> <review.json>             Check a draft against the current diff
  post     <pr> <review.json> [--confirm] Dry run unless --confirm is given`;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function run(bin, args, input) {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    fail(`${bin} ${args.join(' ')}\n${err.stderr || err.message}`);
  }
}

const gh = (args, input) => run('gh', args, input);

function parsePr(arg) {
  if (!/^\d+$/.test(arg ?? '')) fail(`invalid PR number: ${arg ?? '(missing)'}\n\n${USAGE}`);
  return arg;
}

function prView(pr, fields) {
  return JSON.parse(gh(['pr', 'view', pr, '--json', fields]));
}

function saveDiff(pr) {
  const diff = gh(['pr', 'diff', pr]);
  mkdirSync(WORK_DIR, { recursive: true });
  const path = join(WORK_DIR, `pr-${pr}.diff`);
  writeFileSync(path, diff);
  return { diff, path };
}

// Keys "SIDE\tpath\tline" for every line GitHub accepts an inline comment on.
function commentableLines(diff) {
  const keys = new Set();
  let oldPath = null;
  let path = null;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      oldPath = null;
      path = null;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (raw.startsWith('--- ')) oldPath = raw === '--- /dev/null' ? null : raw.slice(6);
      if (raw.startsWith('+++ ')) path = raw === '+++ /dev/null' ? oldPath : raw.slice(6);
      continue;
    }
    if (!path) continue;
    const marker = raw[0];
    if (marker === '+') {
      keys.add(`RIGHT\t${path}\t${newLine++}`);
    } else if (marker === '-') {
      keys.add(`LEFT\t${path}\t${oldLine++}`);
    } else if (marker === ' ') {
      keys.add(`RIGHT\t${path}\t${newLine++}`);
      keys.add(`LEFT\t${path}\t${oldLine++}`);
    }
  }
  return keys;
}

function loadDraft(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`cannot read draft ${file}: ${err.message}`);
  }
}

function checkDraft(draft, diff) {
  const errors = [];
  const keys = commentableLines(diff);
  const event = draft.event ?? null;
  const body = draft.body ?? '';
  const comments = draft.comments ?? [];

  if (event !== null && !EVENTS.has(event)) {
    errors.push(`event must be null (pending), ${[...EVENTS].join(', ')}`);
  }
  if (typeof body !== 'string') errors.push('body must be a string');
  if ((event === 'REQUEST_CHANGES' || event === 'COMMENT') && !String(body).trim()) {
    errors.push(`event ${event} requires a non-empty body`);
  }
  if (!Array.isArray(comments)) {
    errors.push('comments must be an array');
    return errors;
  }
  if (!String(body).trim() && comments.length === 0) errors.push('review is empty');

  comments.forEach((c, i) => {
    const where = `comments[${i}]`;
    const side = c.side ?? 'RIGHT';
    if (typeof c.path !== 'string' || !c.path) errors.push(`${where}: path is required`);
    if (!Number.isInteger(c.line)) errors.push(`${where}: line must be an integer`);
    if (typeof c.body !== 'string' || !c.body.trim()) errors.push(`${where}: body is required`);
    if (!SIDES.has(side)) errors.push(`${where}: side must be LEFT or RIGHT`);
    if (Number.isInteger(c.line) && !keys.has(`${side}\t${c.path}\t${c.line}`)) {
      errors.push(`${where}: ${c.path}:${c.line} (${side}) is not part of the diff`);
    }
    if (c.start_line !== undefined) {
      const startSide = c.start_side ?? side;
      if (!Number.isInteger(c.start_line) || c.start_line >= c.line) {
        errors.push(`${where}: start_line must be an integer lower than line`);
      } else if (!keys.has(`${startSide}\t${c.path}\t${c.start_line}`)) {
        errors.push(`${where}: start ${c.path}:${c.start_line} (${startSide}) is not part of the diff`);
      }
    }
  });
  return errors;
}

function context(pr) {
  const fields = [
    'number', 'title', 'url', 'author', 'state', 'isDraft', 'baseRefName', 'headRefName',
    'headRefOid', 'body', 'additions', 'deletions', 'changedFiles', 'files', 'labels',
    'reviewDecision', 'mergeable', 'statusCheckRollup', 'commits',
  ].join(',');
  const info = prView(pr, fields);
  const { path } = saveDiff(pr);
  writeFileSync(join(WORK_DIR, `pr-${pr}.json`), JSON.stringify(info, null, 2));

  console.log(`#${info.number} ${info.title}`);
  console.log(`${info.url}`);
  console.log(`author: ${info.author?.login}  state: ${info.state}${info.isDraft ? ' (draft)' : ''}`);
  console.log(`branch: ${info.headRefName} -> ${info.baseRefName}  head: ${info.headRefOid}`);
  console.log(`size: +${info.additions} -${info.deletions} in ${info.changedFiles} files, ${info.commits.length} commits`);
  console.log(`review decision: ${info.reviewDecision || 'none'}  mergeable: ${info.mergeable}`);
  if (info.labels.length) console.log(`labels: ${info.labels.map((l) => l.name).join(', ')}`);

  console.log('\nChecks:');
  if (!info.statusCheckRollup.length) console.log('  (none)');
  for (const c of info.statusCheckRollup) {
    console.log(`  ${c.name ?? c.context}: ${c.conclusion || c.state || c.status}`);
  }

  console.log('\nFiles:');
  for (const f of info.files) console.log(`  +${f.additions} -${f.deletions}  ${f.path}`);

  console.log('\nCommits:');
  for (const c of info.commits) console.log(`  ${c.oid.slice(0, 8)} ${c.messageHeadline}`);

  console.log(`\nDescription:\n${info.body?.trim() || '(empty)'}`);
  console.log(`\nDiff saved to: ${path}`);
}

function comments(pr) {
  console.log('Reviews:');
  console.log(gh([
    'api', '--paginate', `repos/{owner}/{repo}/pulls/${pr}/reviews`,
    '--jq', '.[] | "- \\(.user.login) \\(.state) \\(.submitted_at // "pending")\\n  \\(.body // "" | gsub("\\n"; " ") | .[0:400])"',
  ]) || '  (none)\n');
  console.log('Inline comments:');
  console.log(gh([
    'api', '--paginate', `repos/{owner}/{repo}/pulls/${pr}/comments`,
    '--jq', '.[] | "- \\(.path):\\(.line // .original_line) [\\(.user.login)] \\(.body | gsub("\\n"; " ") | .[0:400])"',
  ]) || '  (none)\n');
  console.log('Conversation:');
  console.log(gh([
    'api', '--paginate', `repos/{owner}/{repo}/issues/${pr}/comments`,
    '--jq', '.[] | "- [\\(.user.login)] \\(.body | gsub("\\n"; " ") | .[0:400])"',
  ]) || '  (none)\n');
}

function worktree(pr) {
  const root = run('git', ['rev-parse', '--show-toplevel']).trim();
  const ref = `refs/pr-review/${pr}`;
  const dir = join(WORK_DIR, `worktree-pr-${pr}`);
  run('git', ['-C', root, 'fetch', 'origin', `+pull/${pr}/head:${ref}`]);
  if (existsSync(dir)) {
    run('git', ['-C', dir, 'checkout', '--detach', ref]);
  } else {
    mkdirSync(WORK_DIR, { recursive: true });
    run('git', ['-C', root, 'worktree', 'add', '--detach', dir, ref]);
  }
  console.log(`Worktree ready at: ${dir}`);
  console.log(`Head: ${run('git', ['-C', dir, 'rev-parse', 'HEAD']).trim()}`);
  console.log('Dependencies are not installed there; run npm ci in backend/ or frontend/ before checks.');
  console.log(`Cleanup: git worktree remove ${dir} && git update-ref -d ${ref}`);
}

function init(pr) {
  const { headRefOid } = prView(pr, 'headRefOid');
  mkdirSync(WORK_DIR, { recursive: true });
  const file = join(WORK_DIR, `pr-${pr}-review.json`);
  if (existsSync(file)) fail(`draft already exists: ${file}`);
  const draft = { pr: Number(pr), commit_id: headRefOid, event: null, body: '', comments: [] };
  writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`);
  console.log(`Draft created: ${file}`);
}

function validate(pr, file) {
  const draft = loadDraft(file);
  const { diff } = saveDiff(pr);
  const errors = checkDraft(draft, diff);
  if (errors.length) fail(`draft is invalid:\n  ${errors.join('\n  ')}`);
  console.log(`Draft is valid: ${draft.comments?.length ?? 0} inline comments, event ${draft.event ?? 'PENDING'}`);
}

function post(pr, file, confirm) {
  const draft = loadDraft(file);
  if (String(draft.pr) !== pr) fail(`draft targets PR ${draft.pr}, not ${pr}`);
  const { headRefOid, url } = prView(pr, 'headRefOid,url');
  if (draft.commit_id !== headRefOid) {
    fail(`PR head moved (${draft.commit_id} -> ${headRefOid}); re-check the new diff, then update commit_id`);
  }
  const { diff } = saveDiff(pr);
  const errors = checkDraft(draft, diff);
  if (errors.length) fail(`draft is invalid:\n  ${errors.join('\n  ')}`);

  const payload = {
    commit_id: draft.commit_id,
    comments: (draft.comments ?? []).map(({ path, line, side, start_line, start_side, body }) => ({
      path, line, side: side ?? 'RIGHT', start_line, start_side, body,
    })),
  };
  if (draft.body?.trim()) payload.body = draft.body;
  if (draft.event) payload.event = draft.event;

  console.log(`PR: ${url}`);
  console.log(`Event: ${draft.event ?? 'PENDING (draft visible only to you until submitted on GitHub)'}`);
  console.log(`Inline comments: ${payload.comments.length}`);
  for (const c of payload.comments) {
    const range = c.start_line ? `${c.start_line}-${c.line}` : `${c.line}`;
    console.log(`  ${c.path}:${range} ${c.body.split('\n')[0].slice(0, 120)}`);
  }
  if (!confirm) {
    console.log('\nDry run only. Re-run with --confirm to post this review.');
    return;
  }
  const result = JSON.parse(gh(
    ['api', '--method', 'POST', `repos/{owner}/{repo}/pulls/${pr}/reviews`, '--input', '-'],
    JSON.stringify(payload),
  ));
  console.log(`\nPosted review ${result.id} (${result.state}): ${result.html_url}`);
}

const [command, prArg, ...rest] = process.argv.slice(2);

switch (command) {
  case 'context': context(parsePr(prArg)); break;
  case 'diff': console.log(`Diff saved to: ${saveDiff(parsePr(prArg)).path}`); break;
  case 'comments': comments(parsePr(prArg)); break;
  case 'worktree': worktree(parsePr(prArg)); break;
  case 'init': init(parsePr(prArg)); break;
  case 'validate': validate(parsePr(prArg), rest[0] ?? fail('missing draft path')); break;
  case 'post': post(parsePr(prArg), rest[0] ?? fail('missing draft path'), rest.includes('--confirm')); break;
  default: console.log(USAGE); process.exit(command ? 1 : 0);
}
