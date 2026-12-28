// What an agent may never do through a shell command or an MCP tool: delete in bulk, rewrite history,
// raise privileges, change live systems, touch secrets, or publish.
// It reads each command the way a shell would, so `cd x && sudo rm -rf /` and `bash -c "..."` are seen.
// It cannot see what a script does once it runs. The sandbox in .claude/settings.json limits that part.
import path from 'node:path';
import { currentBranch, matches, realTarget } from './lib.mjs';

// The start of a text block: <<EOF, <<-EOF or <<'EOF'. Only a plain end word, so that we read it exactly as the shell does.
const TEXT_BLOCK = /^<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|([\w.-]+))(?=[\s;&|<>()]|$)/;

/**
 * Split a command line into simple commands: [{ words, pipedFrom, redirects, body }]. Also returns nested $(...) and `...`.
 * "unclear" is true when we cannot tell where a text block ends. A command could hide behind it.
 */
export function parse(line) {
  const commands = [];
  const nested = [];
  const heredocs = [];
  let words = [];
  let redirects = [];
  let inputs = [];
  let word = null;
  let pipedFrom = null;
  let unclear = false;
  let depth = 0;
  let math = Infinity; // The depth of an open "((". Inside it, << is a shift and starts no text block.
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = (op) => {
    endWord();
    const command = { words, redirects, inputs, pipedFrom, body: '' };
    if (words.length || redirects.length) commands.push(command);
    pipedFrom = op === '|' && words.length ? command : null;
    words = [];
    redirects = [];
    inputs = [];
    return command;
  };
  const closing = (from, text = line) => { // Index of the ")" that closes "$(" or "<(".
    let open = 1;
    let i = from;
    for (; i < text.length && open; i += 1) open += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
    return i - 1;
  };
  const substitutions = (text) => { // Without quotes around the end word, the shell runs $(...) and `...` inside the text.
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\') i += 1;
      else if (text.startsWith('$(', i)) { const end = closing(i + 2, text); nested.push(text.slice(i + 2, end)); i = end; }
      else if (text[i] === '`') { const end = text.indexOf('`', i + 1); nested.push(text.slice(i + 1, end < 0 ? undefined : end)); i = end < 0 ? text.length : end; }
    }
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const two = line.slice(i, i + 2);
    if (c === '(') { depth += 1; if (line[i - 1] === '(') math = Math.min(math, depth - 1); }
    if (c === ')') { depth -= 1; if (depth < math) math = Infinity; }
    if (c === '\\') { word = (word ?? '') + (line[i + 1] === '\n' ? '' : line[i + 1] ?? ''); i += 1; }
    else if (c === "'") { const end = line.indexOf("'", i + 1); word = (word ?? '') + line.slice(i + 1, end < 0 ? undefined : end); i = end < 0 ? line.length : end; }
    else if (c === '"') {
      word ??= '';
      for (i += 1; i < line.length && line[i] !== '"'; i += 1) {
        if (line[i] === '\\') { i += 1; word += line[i] ?? ''; }
        else if (line.slice(i, i + 2) === '$(') { const end = closing(i + 2); nested.push(line.slice(i + 2, end)); word += '$(…)'; i = end; }
        else if (line[i] === '`') { const end = line.indexOf('`', i + 1); nested.push(line.slice(i + 1, end)); word += '$(…)'; i = end < 0 ? line.length : end; }
        else word += line[i];
      }
    }
    else if (two === '$(' || two === '<(' || two === '>(') { const end = closing(i + 2); nested.push(line.slice(i + 2, end)); word = `${word ?? ''}${two === '$(' ? '$(…)' : '<(…)'}`; i = end; }
    else if (c === '`') { const end = line.indexOf('`', i + 1); nested.push(line.slice(i + 1, end)); word = `${word ?? ''}$(…)`; i = end < 0 ? line.length : end; }
    else if (two === '<<' && line[i + 2] !== '<') {
      endWord();
      const m = math === Infinity && TEXT_BLOCK.exec(line.slice(i));
      if (m) { heredocs.push({ tag: m[3] ?? m[4], tabs: m[1] === '-', quoted: Boolean(m[2]) }); i += m[0].length - 1; }
      else { unclear = true; i += 1; }
    }
    else if (c === '>' || c === '<') {
      if (/^\d+$/.test(word ?? '')) word = null;
      endWord();
      const m = /^[<>]+(&\S+|\|?\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+))?/.exec(line.slice(i));
      if (m[2]) (c === '>' ? redirects : inputs).push(m[2].replace(/^["']|["']$/g, ''));
      i += m[0].length - 1;
    }
    else if (c === '#' && word === null) { const end = line.indexOf('\n', i); i = end < 0 ? line.length : end - 1; }
    else if (c === '\n') {
      const command = endCommand('\n');
      let at = i + 1; // The start of the next line.
      while (heredocs.length) {
        const { tag, tabs, quoted } = heredocs.shift();
        const from = at;
        let to = line.length;
        while (at < line.length) {
          const start = at;
          const end = line.indexOf('\n', at);
          const row = line.slice(start, end < 0 ? undefined : end);
          at = end < 0 ? line.length : end + 1;
          if ((tabs ? row.replace(/^\t+/, '') : row) === tag) { to = start; break; }
        }
        const body = line.slice(from, to);
        command.body += body;
        if (!quoted) substitutions(body);
      }
      i = at - 1;
    }
    else if (two === '&&' || two === '||') { endCommand(two); i += 1; }
    else if (two === '|&') { endCommand('|'); i += 1; }
    else if (';&|(){}'.includes(c) && !(c === '{' && /\S/.test(line[i + 1] ?? ' ')) && !(c === '}' && word !== null)) endCommand(c);
    else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endCommand('');
  return { commands, nested, unclear };
}

const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'timeout', 'stdbuf', 'xargs', 'then', 'do', 'else', 'if', 'while', 'until', '!']);
/** Drop `env A=b`, `timeout 5`, `xargs -0` and so on, to reach the program that really runs. */
function unwrap(words) {
  let w = [...words];
  let viaXargs = false;
  for (;;) {
    while (/^\w+=/.test(w[0] ?? '')) w = w.slice(1);
    if (!WRAPPERS.has(w[0])) break;
    if (w[0] === 'env' && w.length === 1) break;
    if (w[0] === 'command' && /^-[vV]/.test(w[1] ?? '')) return { head: 'which', args: [], viaXargs };
    viaXargs ||= w[0] === 'xargs';
    const numeric = w[0] === 'timeout';
    w = w.slice(1);
    while (/^-/.test(w[0] ?? '')) w = /^-[nPIdLEsuC]$/.test(w[0]) ? w.slice(2) : w.slice(1);
    if (numeric) w = w.slice(1);
  }
  return { head: path.basename(w[0] ?? ''), args: w.slice(1), viaXargs };
}

// The letters are written in this file.
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
const flag = (args, short, long) => args.some((a) => (long && (a === long || a.startsWith(`${long}=`))) || (short && new RegExp(`^-[a-zA-Z]*[${short}]`).test(a)));
const plain = (args) => args.filter((a) => !a.startsWith('-'));
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'perl', 'ruby', 'php', 'deno', 'bun', 'osascript']);
const SECRET_PATH = /(^|[/=@:])(\.env(\.(?!example|sample|template|dist)[\w.-]+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|ed25519|ecdsa)|credentials(\.json|\.tfrc\.json)?|[\w.-]+\.(pem|p12|pfx|tfstate|tfvars))$|(^|[/~=@])\.(ssh|aws|azure|gnupg|kube|docker|vault-token)(\/|$)|\.config\/(gcloud|gh)(\/|$)/;
const CODE_DELETES = /\brm(dir)?Sync\b|\bfs(\/promises)?["']?\)?\.(rm|rmdir|unlink)\b|\bunlink(Sync)?\b|rmtree|os\.(remove|unlink|rmdir|system|popen)|rimraf|child_process|execSync|spawnSync|subprocess|shell=True|Deno\.(remove|run|Command)|FileUtils\.rm|`[^`]*\brm\b/;
const TEMP = /^(\/private)?(\/tmp|\/var\/folders)\/./;
const LOCAL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/;

function judgeDelete(args, { root, config, cwd }, recursive) {
  const targets = plain(args);
  if (targets.length > config.guard.maxDeletes) return ['delete', `More than ${config.guard.maxDeletes} files at once. Delete them in small, reviewed steps.`];
  for (const t of targets) {
    if (/[$~]|\(…\)/.test(t)) return ['delete', `"${t}" depends on a variable or your home folder, so nobody can check it first. Name the file.`];
    const fixed = t.replace(/[^/]*[*?[{].*$/, '');
    const target = realTarget(path.resolve(cwd, fixed || '.'));
    if (TEMP.test(target) && !TEMP.test(root ?? '')) continue; // Scratch space, unless the repo itself lives there.
    if (!root || (target !== root && !target.startsWith(root + path.sep))) return ['delete', `${t} is outside this worktree.`];
    const rel = path.relative(root, target).split(path.sep).join('/');
    if (rel === '' || rel === '.git' || rel.startsWith('.git/')) return ['delete', 'That would delete the repository itself.'];
    if (/^\.factory(\/(evidence|runs|audit)|$)/.test(rel)) return ['delete', 'Evidence and the audit log are kept.'];
    if ((recursive || fixed !== t) && !matches(rel, config.guard.disposable) && !matches(`${rel}/x`, config.guard.disposable)) {
      return ['delete', `Only build output may be deleted by folder or pattern (${config.guard.disposable.join(', ')}). For anything else, name each file.`];
    }
  }
  return null;
}

function judgeGit(args, context) {
  const rest = [...args];
  while (rest[0]?.startsWith('-')) {
    const option = rest.shift();
    if (option === '-c' || option.startsWith('--config-env')) {
      if (/^(core\.(hookspath|fsmonitor|sshcommand|pager|editor)|alias\.|credential\.|url\.|include)/i.test(rest[0] ?? option.split('=')[1])) return ['privilege', 'Git configuration that runs programs or changes credentials is set by the human.'];
      if (option === '-c') rest.shift();
    } else if (option === '-C' || option === '--git-dir' || option === '--work-tree') rest.shift();
  }
  const [sub, ...a] = rest;
  const p = plain(a);
  if (a.includes('--no-verify') || (sub === 'commit' && flag(a.filter((x) => !x.startsWith('--')), 'n'))) return ['human', 'Do not bypass git hooks.'];
  switch (sub) {
    case 'push': {
      if (flag(a, 'fd') || a.some((x) => /^(--force|--mirror|--delete|--prune|--tags|--follow-tags|--all)/.test(x) || /^\+|^:/.test(x))) return ['history', 'No force pushes, remote deletes, or pushed tags.'];
      const base = context.config.baseBranch;
      const target = p.slice(1).map((x) => x.split(':').pop().replace(/^refs\/heads\//, ''));
      if (target.includes(base) || (!target.length && context.root && currentBranch(context.root) === base) || (target.includes('HEAD') && currentBranch(context.root) === base)) return ['human', `Nothing is pushed to ${base} directly. Push the card branch and open a PR.`];
      if (p.some((x) => /^refs\/tags\/|^v\d/.test(x))) return ['release', 'Tags are created by the release pipeline.'];
      return null;
    }
    case 'reset': return a.includes('--hard') || a.includes('--merge') ? ['delete', 'This throws work away. Use `git restore <file>` for named files, or `git revert`.'] : null;
    case 'clean': return flag(a, 'n', '--dry-run') ? null : ['delete', '`git clean` deletes files that git cannot bring back. Name each file.'];
    case 'checkout': case 'restore': return a.includes('-f') || a.includes('--force') || p.some((x) => ['.', ':/', '*', './'].includes(x)) ? ['delete', 'This throws away every change. Restore named files only.'] : null;
    case 'switch': return flag(a, 'fC') || a.includes('--discard-changes') || a.includes('--force') ? ['delete', 'This throws away every change or moves an existing branch.'] : null;
    case 'stash': return ['drop', 'clear'].includes(p[0]) ? ['delete', 'Stashes may hold someone else\'s work.'] : null;
    case 'branch': return flag(a, 'dDM', '--delete') || a.includes('--force') ? ['delete', 'Branches are removed when their PR is merged.'] : null;
    case 'tag': return p.length && !flag(a, 'l', '--list') ? ['release', 'Tags are created by the release pipeline.'] : null;
    case 'worktree': return ['remove', 'prune', 'move'].includes(p[0]) ? ['delete', 'A worktree may hold unmerged work. The human removes it.'] : null;
    case 'remote': return p.length && !['show', 'get-url'].includes(p[0]) ? ['privilege', 'Remotes decide where code goes. The human changes them.'] : null;
    case 'config': return p.length > 1 || flag(a, 'e', '--unset') || a.includes('--global') || a.includes('--system') ? ['privilege', 'Git configuration is set by the human.'] : null;
    case 'reflog': return ['expire', 'delete'].includes(p[0]) ? ['history', 'The reflog is how lost work is recovered.'] : null;
    case 'gc': case 'prune': case 'filter-branch': case 'filter-repo': case 'update-ref': case 'replace': case 'submodule': case 'credential': case 'daemon':
      return ['history', `\`git ${sub}\` can lose history or change where code comes from.`];
    default: return null;
  }
}

function judgeGh(args, raw) {
  const [area, verb] = plain(args);
  if (area === 'pr' && verb === 'merge') return ['human', 'Merging is a human gate. Open the PR and stop.'];
  if (area === 'pr' && verb === 'review' && (args.includes('--approve') || flag(args, 'a'))) return ['human', 'Agents do not approve pull requests.'];
  if ((area === 'pr' || area === 'issue') && (/(--(add-|remove-)?label|\s-l)[\s=]+\S*(factory-change|refactor|risk-accepted|round-|auto-approved|would-approve)/.test(raw) || /--remove-label[\s=]+\S*human-review/.test(raw))) return ['human', 'Labels that relax a gate or count rounds are not set by hand.'];
  if (area === 'project') return ['list', 'view', 'field-list', 'item-list'].includes(verb) ? null : ['human', 'Move cards with `node factory/board.mjs move`, which checks the evidence.'];
  if (area === 'release') return ['list', 'view', 'download'].includes(verb) ? null : ['release', 'Releases are published by the release pipeline.'];
  if (area === 'auth') return verb === 'status' ? null : ['secrets', 'Credentials belong to the human.'];
  if (['secret', 'variable', 'ruleset', 'ssh-key', 'gpg-key', 'extension', 'alias', 'config', 'codespace', 'attestation'].includes(area) && !['list', 'view', 'check', 'verify'].includes(verb)) return ['privilege', 'Repository rules, secrets and access belong to the human.'];
  if (area === 'repo' && !['view', 'list', 'clone'].includes(verb)) return ['privilege', 'Only the human changes repositories.'];
  if (['workflow', 'run', 'cache', 'label'].includes(area) && ['disable', 'enable', 'delete', 'cancel', 'edit', 'create', 'clone'].includes(verb)) return ['privilege', 'Only the human changes the pipeline.'];
  if (area === 'issue' && ['delete', 'transfer', 'lock'].includes(verb)) return ['delete', 'Issues are the record of the work.'];
  if (area === 'api') {
    const method = /(?:-X|--method)[\s=]*(\w+)/.exec(raw)?.[1]?.toUpperCase();
    const query = /graphql/.test(raw);
    if (/\bmutation\b/.test(raw) || (method && method !== 'GET') || (!method && !query && /\s(-f|-F|--field|--raw-field|--input)\b/.test(raw)) || (query && /--input\b/.test(raw))) return ['human', 'Raw API writes skip every check. Use the factory scripts, or ask the human.'];
  }
  return null;
}

const READ_VERBS = {
  terraform: /^(fmt|validate|init|plan|show|output|providers|version|graph|get|console)$/,
  kubectl: /^(get|describe|logs|explain|diff|version|api-resources|api-versions|top|cluster-info|kustomize)$/,
  helm: /^(template|lint|list|ls|status|get|show|search|history|version|dependency|dep|package|create|env|verify)$/,
};
READ_VERBS.tofu = READ_VERBS.terraform;
READ_VERBS.terragrunt = READ_VERBS.terraform;
function judgeCloud(head, args, raw) {
  const words = plain(args);
  const live = ['live', `\`${head}\` may only read or validate from here. A human, or a deployment pipeline with its own identity, changes live systems.`];
  if (READ_VERBS[head]) return !words.length || READ_VERBS[head].test(words[0]) ? null : live;
  if (['pulumi', 'cdk', 'sam', 'serverless', 'sls', 'eksctl', 'flyctl', 'vercel', 'netlify', 'wrangler', 'azd', 'ansible-playbook', 'argocd', 'flux'].includes(head)) return /^(preview|synth|diff|ls|list|validate|version|--version|--help|get|build|lint)$/.test(words[0] ?? '--help') ? null : live;
  if (/get-secret-value|get-session-token|get-login-password|get-authorization-token|get-parameter|assume-role|get-access-token|secret\s+(show|download)|print-(access|identity)-token|keys\s+list|list-keys|credentials/.test(raw)) return ['secrets', 'That command returns credentials.'];
  if (head === 'aws' && words[0] === 'configure' && words[1] !== 'list') return ['privilege', 'Cloud credentials are set by the human.'];
  if (head === 'aws') return !words.length || /^(describe|list|get|head|batch-get|filter|lookup|search|validate|simulate)-|^(ls|list|help|wait)$/.test(words[1] ?? 'help') || words[0] === 'help' ? null : live;
  return !words.length || words.some((w) => /^(list|show|describe|version|help|info)$/.test(w)) ? null : live; // az, gcloud
}

const PUBLISH = /^(publish|unpublish|deprecate|owner|access|token|login|logout|adduser|dist-tag|profile|hook|org|team|star|stage)$/;
function judgePackages(head, args) {
  const words = plain(args);
  if (PUBLISH.test(words[0] ?? '')) return ['release', 'Publishing and registry access belong to the release pipeline.'];
  if (flag(args, 'g', '--global') || args.includes('--location=global')) return ['privilege', 'No global installs. Add it to the project.'];
  if (/^(config|set)$/.test(words[0] ?? '') && words.length > 1 && words[1] !== 'get' && words[1] !== 'list') return ['privilege', 'Registry configuration is set by the human.'];
  if (args.some((a) => /^--(registry|script-shell)\b/.test(a))) return ['supply-chain', 'Packages come from the configured registry only.'];
  if (head === 'npx' || (head === 'npm' && /^(exec|x)$/.test(words[0] ?? '')) || (/^(pnpm|yarn|bun)x?$/.test(head) && /^(dlx|x)$/.test(words[0] ?? ''))) {
    if (!args.includes('--no') && !args.includes('--no-install')) return ['supply-chain', 'This can download and run a package nobody reviewed. Use `npx --no -- <tool>` for installed tools.'];
  }
  return null;
}

/** Judge one simple command. Returns [category, reason] or null. */
function judgeSimple(command, context, depth) {
  const { head, args, viaXargs } = unwrap(command.words);
  const raw = command.words.join(' ');
  if (!head) return null;
  if (/^\$|^<?\(…\)/.test(head)) return ['hidden', 'The program is hidden in a variable. Write the command out.'];
  if (SHELLS.has(head) || head === 'eval' || head === 'source' || head === '.') {
    if (command.pipedFrom) return ['supply-chain', 'Text piped into a shell runs unseen. Save it to a file and read it first.'];
    if (args.some((a) => a.includes('(…)'))) return ['supply-chain', 'Downloaded or generated text would run unseen.'];
    const i = args.findIndex((a) => /^-[a-z]*c$/.test(a));
    const inner = head === 'eval' ? args.join(' ') : i >= 0 ? args[i + 1] ?? '' : command.body;
    return inner ? judge(inner, context, depth + 1) : null;
  }
  if (/^(sudo|su|doas|pkexec|runas|gsudo)$/.test(head)) return ['privilege', 'Agents work with your normal rights, never more.'];
  if (/^(chown|chgrp|setfacl|chflags|xattr|visudo|passwd|useradd|usermod|dscl|csrutil|spctl|tccutil|security|launchctl|systemctl|service|crontab|at|defaults|mount|umount|kextload|sysctl|iptables|pfctl|ufw|killall|shutdown|reboot|halt)$/.test(head)) return ['privilege', `\`${head}\` changes the machine or its permissions.`];
  if (head === 'chmod' && (flag(args, 'R') || args.some((a) => /^([0-7]?[0-7]?[0-7][2367]|[0-7]*7{3}|[2467][0-7]{3}|[augo]*\+[rwx]*s|[ao]*\+[rx]*w)/.test(a)))) return ['privilege', 'No world-writable, setuid or recursive permission changes.'];
  if (/^(dd|mkfs(\..*)?|fdisk|parted|diskutil|hdiutil|shred|srm|truncate|wipefs|wipe)$/.test(head)) return ['delete', `\`${head}\` destroys data directly.`];
  if (/^(rm|unlink|rmdir|trash|rimraf|del-cli|del)$/.test(head)) {
    if (viaXargs) return ['delete', 'The list of files is not visible here. Name each file.'];
    return judgeDelete(args, context, flag(args, 'rR', '--recursive') || /^(rimraf|del)/.test(head));
  }
  if (head === 'mv') {
    const outside = plain(args).find((a) => /[$~]|\(…\)/.test(a) || path.relative(context.root ?? '/', realTarget(path.resolve(context.cwd, a.replace(/[*?[{].*$/, '')))).startsWith('..'));
    return outside ? ['delete', `Moving files out of the worktree (${outside}) removes them from the project.`] : null;
  }
  if (head === 'find' || head === 'fd') {
    if (args.includes('-delete')) return ['delete', 'The list of files is not visible here. Name each file.'];
    const i = args.findIndex((a) => /^-(exec|execdir|ok|okdir|x|X|-exec|-exec-batch)$/.test(a));
    if (i < 0) return null;
    const inner = judgeSimple({ words: args.slice(i + 1), redirects: [], pipedFrom: null, body: '' }, context, depth + 1);
    return ['rm', 'unlink', 'rmdir', 'mv'].includes(path.basename(args[i + 1] ?? '')) ? ['delete', 'The list of files is not visible here. Name each file.'] : inner;
  }
  if (head === 'rsync' && args.some((a) => a.startsWith('--delete'))) return ['delete', '`rsync --delete` removes files at the target.'];
  if (/^(ssh|scp|sftp|ftp|rsync|nc|ncat|netcat|socat|telnet)$/.test(head) && !(head === 'rsync' && !args.some((a) => /^[^/.][^/]*:/.test(a)))) return ['exfiltration', 'Agents do not open connections to other machines.'];
  if (head === 'git') {
    if (/^(-\S+\s+)*rm\b/.test(args.join(' '))) return judgeDelete(args.slice(args.indexOf('rm') + 1), context, flag(args, 'r'));
    return judgeGit(args, context);
  }
  if (head === 'gh') return judgeGh(args, raw);
  if (head === 'curl' || head === 'wget' || head === 'http' || head === 'https') {
    const urls = plain(args).filter((a) => /[.:/]/.test(a));
    const sends = flag(args, 'dFT') || args.some((a) => /^--(data|form|upload-file|post|json|body)/.test(a)) || /(-X|--request|--method)[\s=]*(POST|PUT|PATCH|DELETE)/i.test(raw);
    return sends && !urls.some((u) => LOCAL.test(u)) ? ['exfiltration', 'Agents do not send data to outside services.'] : null;
  }
  if (/^(terraform|tofu|terragrunt|kubectl|helm|pulumi|cdk|sam|serverless|sls|eksctl|flyctl|vercel|netlify|wrangler|azd|ansible-playbook|argocd|flux|aws|az|gcloud)$/.test(head)) return judgeCloud(head, args, raw);
  if (head === 'docker' || head === 'podman') {
    if (/--privileged|--pid[= ]host|--net(work)?[= ]host|docker\.sock|(-v|--volume)[= ]?\/:|--cap-add/.test(raw)) return ['privilege', 'No containers with control over the host.'];
    return /\b(prune|push|login|volume rm|rm -\w*v|rmi -\w*f)\b/.test(raw) ? ['delete', 'Volumes, images and registries are managed by the human.'] : null;
  }
  if (/^(npm|npx|pnpm|pnpx|yarn|bun|bunx)$/.test(head)) {
    const verdict = judgePackages(head, args);
    if (verdict || head !== 'npx') return verdict;
    const tool = args.slice(args.findIndex((a) => !a.startsWith('-')));
    return judgeSimple({ words: tool, redirects: [], pipedFrom: command.pipedFrom, body: command.body }, context, depth + 1);
  }
  if (/^(cargo|twine|gem|poetry|uv|hatch|dotnet|mvn|gradle)$/.test(head) && /\b(publish|push|yank|deploy|upload)\b/.test(raw)) return ['release', 'Publishing belongs to the release pipeline.'];
  if (/^(dropdb|dropuser|createuser)$/.test(head)) return ['database', 'Databases are changed through reviewed migrations.'];
  if (INTERPRETERS.has(head)) {
    if (command.pipedFrom && !plain(args).length) return ['supply-chain', `Text piped into ${head} runs unseen.`];
    const i = args.findIndex((a) => /^(-e|-c|-p|-pe|-r|--eval|--print|-E)$/.test(a));
    const code = `${i >= 0 ? args[i + 1] ?? '' : ''}${command.body}`;
    if (CODE_DELETES.test(code)) return ['delete', `Deleting files or starting programs from inline ${head} hides what happens. Use a plain command.`];
  }
  if (head === 'env' || head === 'printenv' || head === 'export' || head === 'set') return args.length ? null : ['secrets', 'This prints every secret in the environment.'];
  if (/^node$/.test(head) && /factory\/board\.mjs$/.test(plain(args)[0] ?? '') && plain(args)[1] === 'approve') return ['human', 'Approving a card is a human gate. Ask the user to do it.'];
  if (/^node$/.test(head) && /factory\/setup\.mjs$/.test(plain(args)[0] ?? '') && args.includes('--apply')) return ['human', 'Repository setup is run by the human.'];
  return null;
}

const DATABASE = /\b(DROP\s+(TABLE|DATABASE|SCHEMA|ROLE|USER|INDEX|VIEW)|TRUNCATE\s+(TABLE\s+)?\w|GRANT\s+[\w, ]+\s+(ON|TO)\b|REVOKE\s+[\w, ]+\s+(ON|FROM)\b|ALTER\s+(ROLE|USER)\b|DELETE\s+FROM\s+\S+\s*(;|"|'|$)|FLUSH(ALL|DB)\b|dropDatabase|deleteMany\(\s*\{\s*\}|migrate\s+reset|db\s+push\s+.*--force-reset|db:(drop|reset|purge)|schema:drop)/i;
const DB_CLIENT = /\b(psql|mysql|mariadb|sqlite3|sqlcmd|mongo(sh)?|redis-cli|cqlsh|clickhouse(-client)?|duckdb|bq|snowsql|prisma|knex|sequelize|typeorm|rails|rake|artisan|q)\b/;

/** Judge a whole command line. Returns [category, reason] or null. */
export function judge(line, context, depth = 0) {
  if (depth > 5) return ['hidden', 'Too many commands inside commands. Write it plainly.'];
  if (/FACTORY_GUARD/.test(line)) return ['human', 'The guard is switched off only by the human, before Claude Code starts.'];
  const { commands, nested, unclear } = parse(line);
  if (unclear) return ['hidden', 'The guard cannot see where a text block (<<) ends. Use one plain end word, such as EOF.'];
  for (const command of commands) {
    const verdict = judgeSimple(command, context, depth);
    if (verdict) return verdict;
    const { head, args } = unwrap(command.words);
    const text = `${command.words.join(' ')} ${command.redirects.join(' ')} ${command.body}`;
    if (DB_CLIENT.test([head, ...args.slice(0, 4)].join(' ')) && DATABASE.test(text)) return ['database', 'Destructive database changes go through a reviewed migration.'];
    if (command.pipedFrom && DB_CLIENT.test(head) && DATABASE.test(command.pipedFrom.words.join(' '))) return ['database', 'Destructive database changes go through a reviewed migration.'];
    const secret = head === 'git' || head === 'echo' || head === 'gh' ? null : [...args, ...(command.inputs ?? [])].find((a) => SECRET_PATH.test(a));
    if (secret) return ['secrets', `${secret} holds credentials.`];
    if (/\.factory\/(evidence|runs|audit)/.test(text) && (command.redirects.some((r) => /\.factory\/(evidence|runs|audit)/.test(r)) || !/^(cat|ls|jq|head|tail|wc|grep|rg)$/.test(head))) return ['human', 'Evidence is written by the gates and hooks only. You can read it with cat.'];
    const out = command.redirects.find((r) => /\.factory\/(evidence|runs|audit)|^\/(dev\/(?!null|stdout|stderr|tty)|etc|usr|bin|sbin|System|Library)|^~|^\$HOME/.test(r));
    if (out) return ['privilege', `Agents do not write to ${out}.`];
  }
  for (const inner of nested) {
    const verdict = judge(inner, context, depth + 1);
    if (verdict) return verdict;
  }
  return null;
}

const MCP_RISK = /(^|_)(delete|remove|destroy|drop|purge|revoke|grant|merge|terminate|truncate|transfer|archive|approve|publish|deploy|apply|force|rotate|disable)(_|$)|create_or_update_file|push_files/;
export function judgeTool(name) {
  const action = name.split('__').slice(2).join('__').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
  return MCP_RISK.test(action) ? ['live', `${name} can delete, publish or change access.`] : null;
}
