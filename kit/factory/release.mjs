// Prepares a release before anything is tagged. The tag is the last step, and only the pipeline creates it.
//   node factory/release.mjs plan                      what would be released, and why that version
//   node factory/release.mjs prepare                   writes the version and the changelog on a release branch
//   node factory/release.mjs verify --base <sha> --branch <name>   CI: the PR is a correct release, or does not touch the version
//   node factory/release.mjs status                    CI on main: is there a version without a tag?
//   node factory/release.mjs notes                     the changelog section of the current version
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentBranch, fail, filesBetween, git, loadConfig, main, repoRoot, tryGit } from './lib.mjs';

const GROUPS = [['feat', 'Added'], ['fix', 'Fixed'], ['security', 'Security'], ['perf', 'Faster'], ['refactor', 'Changed'], ['revert', 'Reverted']];
const parseVersion = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number) ?? fail(`"${v}" is not a version like 1.2.3.`);
export const newer = (a, b) => { const [x, y] = [parseVersion(a), parseVersion(b)]; for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

/** Read "feat(#12)!: outcome" style commits. Merges, tests and chores are not news for users. */
export function parseCommits(log) {
  return log.split('\x1e').map((entry) => entry.trim()).filter(Boolean).flatMap((entry) => {
    const [sha, subject, body = ''] = entry.split('\x1f');
    const m = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/.exec(subject);
    if (!m) return [];
    const breaking = Boolean(m[3]) || /^BREAKING[ -]CHANGE:/m.test(body);
    return [{ sha: sha.slice(0, 8), type: m[1].toLowerCase(), card: /#(\d+)/.exec(`${m[2] ?? ''} ${m[4]}`)?.[1] ?? null, text: m[4].replace(/\s*\(#\d+\)$/, ''), breaking }];
  });
}

/** Breaking → major, feature → minor, anything else users notice → patch. Before 1.0 a breaking change is a minor. */
export function nextVersion(current, commits) {
  const [major, minor, patch] = parseVersion(current);
  const news = commits.filter((c) => c.breaking || GROUPS.some(([t]) => t === c.type));
  if (!news.length) return null;
  if (news.some((c) => c.breaking)) return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
  if (news.some((c) => c.type === 'feat')) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function changelog(version, date, commits) {
  const line = (c) => `- ${c.text}${c.card ? ` (#${c.card})` : ` (${c.sha})`}`;
  const unique = commits.filter((c, i) => commits.findIndex((o) => line(o) === line(c)) === i);
  const breaking = unique.filter((c) => c.breaking);
  return [
    `## ${version} - ${date}`, '',
    ...(breaking.length ? ['### Upgrade', '', ...breaking.map((c) => `${line(c)} TODO: what must a user change?`), ''] : []),
    ...GROUPS.flatMap(([type, title]) => {
      const items = unique.filter((c) => c.type === type);
      return items.length ? [`### ${title}`, '', ...items.map(line), ''] : [];
    }),
  ].join('\n');
}

const readVersion = (root) => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
export function sectionOf(text, version) {
  const start = text.indexOf(`## ${version} `);
  if (start < 0) return null;
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end).trim();
}
export function lastTag(root, prefix, ref = 'HEAD') {
  return (tryGit(root, 'tag', '--list', `${prefix}*`, '--merged', ref, '--sort=-v:refname') ?? '').split('\n').find((t) => /\d+\.\d+\.\d+$/.test(t)) ?? null;
}

/** Everything about the next release, from git alone, so that a person, an agent and CI get the same answer. */
export function planRelease(root, config, ref = 'HEAD') {
  const { tagPrefix } = config.release;
  const tag = lastTag(root, tagPrefix, ref);
  const commits = parseCommits(git(root, 'log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', tag ? `${tag}..${ref}` : ref));
  const current = tag ? tag.slice(tagPrefix.length) : null;
  const version = current ? nextVersion(current, commits) : JSON.parse(git(root, 'show', `${ref}:package.json`)).version;
  return { tag, version, commits: commits.filter((c) => c.breaking || GROUPS.some(([t]) => t === c.type)) };
}

export function prepare(root, config, date = new Date().toISOString().slice(0, 10)) {
  const { version, commits } = planRelease(root, config);
  if (!version || !commits.length) fail('Nothing to release: no feature, fix or breaking change since the last tag.');
  const branch = `release/v${version}`;
  if (currentBranch(root) !== branch) fail(`Start the release branch first: git switch -c ${branch}`);
  for (const file of ['package.json', 'package-lock.json'].map((f) => path.join(root, f)).filter(existsSync)) {
    const json = JSON.parse(readFileSync(file, 'utf8'));
    json.version = version;
    if (json.packages?.['']) json.packages[''].version = version;
    writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  }
  const file = path.join(root, 'CHANGELOG.md');
  const old = existsSync(file) ? readFileSync(file, 'utf8') : '# Changelog\n';
  if (sectionOf(old, version)) fail(`CHANGELOG.md already has a section for ${version}.`);
  const at = old.search(/^## /m);
  const section = changelog(version, date, commits);
  writeFileSync(file, at < 0 ? `${old.trimEnd()}\n\n${section}` : `${old.slice(0, at)}${section}\n${old.slice(at)}`);
  return { version, branch, cards: [...new Set(commits.map((c) => c.card).filter(Boolean))] };
}

export function verify(root, config, base, branch) {
  const from = git(root, 'merge-base', base, 'HEAD');
  const show = (ref, file) => tryGit(root, 'show', `${ref}:${file}`);
  const before = JSON.parse(show(from, 'package.json') ?? '{}').version;
  const now = readVersion(root);
  const changed = filesBetween(root, from);
  if (!/^release\//.test(branch)) {
    if (before && before !== now) fail(`Only a release PR changes the version (${before} → ${now}). Use /factory-release.`);
    if (changed.includes('CHANGELOG.md') && show(from, 'CHANGELOG.md') !== null) fail('Only a release PR changes CHANGELOG.md. It is written from the commits.');
    return 'Not a release: the version is untouched.';
  }
  const extra = changed.filter((f) => !config.release.files.includes(f));
  if (extra.length) fail(`A release PR only prepares the release. Move these to a card: ${extra.join(', ')}.`);
  const { version, commits } = planRelease(root, config, from);
  if (now !== version) fail(`The commits since the last tag make this ${version}, not ${now}.`);
  if (branch !== `release/v${version}`) fail(`The branch must be release/v${version}.`);
  const section = sectionOf(readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version) ?? fail(`CHANGELOG.md has no section "## ${version} - <date>".`);
  // The card is a number.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const missing = [...new Set(commits.map((c) => c.card).filter(Boolean))].filter((c) => !new RegExp(`#${c}\\b`).test(section));
  if (missing.length) fail(`The changelog does not mention ${missing.map((c) => `#${c}`).join(', ')}.`);
  if (/TODO/.test(section)) fail('The changelog still has a TODO. Tell users what a breaking change means for them.');
  if (commits.some((c) => c.breaking) && !/^### Upgrade/m.test(section)) fail('A breaking change needs an "### Upgrade" section.');
  return `Release ${version}: version and changelog match the commits.`;
}

await main(import.meta.url, ([command, ...rest]) => {
  const arg = (name) => { const i = rest.indexOf(name); return i < 0 ? '' : rest[i + 1] ?? ''; };
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  if (command === 'plan') {
    const { tag, version, commits } = planRelease(root, config);
    if (!version || !commits.length) return console.log(`Nothing to release since ${tag ?? 'the start'}.`);
    return console.log(`${tag ?? 'first release'} → v${version}\n${commits.map((c) => `  ${c.breaking ? 'BREAKING ' : ''}${c.type}: ${c.text}${c.card ? ` (#${c.card})` : ''}`).join('\n')}\n\nNext: git switch -c release/v${version}`);
  }
  if (command === 'prepare') {
    const r = prepare(root, config);
    return console.log(`✔ Prepared ${r.version} with ${r.cards.length} card(s). Edit CHANGELOG.md for readers, then commit: chore(release): v${r.version}`);
  }
  if (command === 'verify') return console.log(`✔ ${verify(root, config, arg('--base') || fail('Give --base <sha>.'), arg('--branch'))}`);
  if (command === 'status') {
    const version = readVersion(root);
    const tag = `${config.release.tagPrefix}${version}`;
    const latest = lastTag(root, config.release.tagPrefix);
    const section = existsSync(path.join(root, 'CHANGELOG.md')) && sectionOf(readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);
    const release = Boolean(section) && tryGit(root, 'rev-parse', '--verify', `refs/tags/${tag}`) === null;
    if (release && latest && !newer(version, latest.slice(config.release.tagPrefix.length))) fail(`${tag} is not newer than ${latest}.`);
    return console.log(`version=${version}\ntag=${tag}\nrelease=${release}`);
  }
  if (command === 'notes') {
    const version = readVersion(root);
    const file = path.join(root, 'CHANGELOG.md');
    const text = existsSync(file) ? sectionOf(readFileSync(file, 'utf8'), version) : null;
    return console.log(text ? text.split('\n').slice(2).join('\n') : 'Rehearsal: this version has no changelog section yet.');
  }
  return fail(`Unknown command "${command}". Use plan, prepare, verify, status or notes.`);
});
