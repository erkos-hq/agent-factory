// Claude Code hook: keeps every agent inside its role.
// PreToolUse     blocks a write outside the role's paths, and the destructive actions listed in policy.mjs.
// SubagentStart  records where the agent started.
// SubagentStop   checks everything the agent changed, however it changed it, and records review verdicts.
// This is a guard rail, not a security boundary. The boundary is the GitHub ruleset plus the CI gates.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  currentCard, dirtyFiles, filesBetween, head, loadConfig, logEvidence, main, matches, realTarget, repoRoot, roleScope, scenarios, writeEvidence,
} from './lib.mjs';
import { validatePlan, validateRethink } from './plan.mjs';
import { judge, judgeTool } from './policy.mjs';

const EVIDENCE = /^\.factory\/(evidence|runs|audit)/;

const deny = (reason) => ({ decision: 'deny', reason });
const roleOf = (input) => (input.agent_type ? input.agent_type.split(':').pop() : null);

/** On the line an agent works alone, so a risky action is refused. In a session with you, you are asked. */
export function checkRisk(found, what, input, { root, config }) {
  if (!found) return null;
  const [category, reason] = found;
  // An exception from config.json covers one whole command, never a command that brings others along.
  // The patterns come from factory/config.json.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  if (!/[;&|`\n]|\$\(/.test(what) && config.guard.allow.some((p) => new RegExp(`^(?:${p})$`).test(what))) return null;
  const alone = Boolean(roleOf(input)) || currentCard(root) !== null || ['human', 'release', 'hidden'].includes(category);
  audit(root, input, { category, what, decision: alone ? 'deny' : 'ask' });
  return { decision: alone ? 'deny' : 'ask', reason: `[${category}] ${reason}` };
}

/** One line per refusal, so you can see what the agents tried. Known token shapes are masked. */
function audit(root, input, entry) {
  const what = entry.what.replace(/\b(gh[pousr]_|github_pat_|sk-|AKIA|xox[bap]-|eyJ)[\w.-]+/g, '$1***').slice(0, 300);
  mkdirSync(path.join(root, '.factory'), { recursive: true });
  appendFileSync(path.join(root, '.factory', 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), role: roleOf(input) ?? 'session', card: currentCard(root), ...entry, what })}\n`);
}

export function checkWrite(file, input) {
  const target = realTarget(path.resolve(input.cwd, file));
  const root = repoRoot(target);
  const config = root && loadConfig(root);
  if (!config) return null; // Not a factory repo: leave the normal permission flow alone.
  const rel = path.relative(root, target).split(path.sep).join('/');
  if (EVIDENCE.test(rel)) return deny('Evidence is written by the gates and hooks only.');
  if (rel.startsWith('.factory/')) return null; // Scratch space.

  const role = roleOf(input);
  const onCard = currentCard(root) !== null;
  if (onCard || (role && config.roles[role])) {
    // An agent type the factory does not know gets the conductor's scope, so it cannot be used as a way around.
    const name = role && config.roles[role] ? role : 'conductor';
    const scope = roleScope(config, name);
    if (matches(rel, scope)) return null;
    return deny(`${name} may not write ${rel}. Allowed: ${scope.join(', ') || 'nothing (read-only role)'}. ` +
      'If the change is needed, report it so the right role makes it.');
  }
  if (matches(rel, config.paths.protected)) {
    return { decision: 'ask', reason: `${rel} is part of the factory's own rules. Change it only if the user wants to.` };
  }
  return null;
}

function lastJson(message) {
  const blocks = [...(message ?? '').matchAll(/```json\s*\n([\s\S]*?)```/g)];
  if (!blocks.length) return { error: 'End your report with one ```json block, in the form your instructions give.' };
  try { return { json: JSON.parse(blocks.at(-1)[1]) }; } catch (e) { return { error: `The last json block is not valid JSON: ${e.message}` }; }
}

/** Read the last JSON block of a review and check that it is complete and coherent. */
export function parseVerdict(message, { criteria = false, scenarios: expected = 0 } = {}) {
  const { json: v, error } = lastJson(message);
  if (error) return { error };
  if (!['pass', 'fail'].includes(v.verdict)) return { error: '"verdict" must be "pass" or "fail".' };
  if (!Array.isArray(v.findings)) return { error: '"findings" must be an array (empty when there are none).' };
  const bad = v.findings.find((f) => !['blocker', 'major', 'minor'].includes(f.severity) || !f.title || !f.file);
  if (bad) return { error: 'Every finding needs "severity" (blocker, major or minor), "title" and "file".' };
  const serious = v.findings.filter((f) => f.severity !== 'minor').length;
  if (v.verdict === 'pass' && serious) return { error: `"pass" contradicts ${serious} blocker/major finding(s). Fix one or the other.` };
  if (v.verdict === 'fail' && !serious) return { error: '"fail" needs at least one blocker or major finding.' };
  if (criteria) {
    if (!Array.isArray(v.criteria) || v.criteria.length < expected) {
      return { error: `"criteria" must cover all ${expected} scenario(s) of the card, one entry each.` };
    }
    if (v.criteria.some((c) => !c.scenario || !c.evidence || !['pass', 'fail'].includes(c.result))) {
      return { error: 'Every criterion needs "scenario", "result" (pass or fail) and "evidence" (what you ran and saw).' };
    }
    if (v.verdict === 'pass' && v.criteria.some((c) => c.result === 'fail')) return { error: '"pass" contradicts a failed criterion.' };
  }
  return { verdict: v };
}

const runFile = (root, id) => path.join(root, '.factory', 'runs', `${id.replace(/[^\w-]/g, '_')}.json`);

function onSubagentStart(input) {
  const root = repoRoot(input.cwd);
  const config = root && loadConfig(root);
  if (!config?.roles[roleOf(input)]) return null;
  const file = runFile(root, input.agent_id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ role: roleOf(input), sha: head(root), dirty: dirtyFiles(root), blocks: 0 }));
  return null;
}

function onSubagentStop(input) {
  const root = repoRoot(input.cwd);
  const config = root && loadConfig(root);
  const role = roleOf(input);
  const file = root && runFile(root, input.agent_id);
  if (!config?.roles[role] || !existsSync(file)) return null;
  const started = JSON.parse(readFileSync(file, 'utf8'));
  const block = (reason) => {
    // Three tries, then let it stop. The gate still fails, because no evidence was written.
    if (started.blocks >= 3) return null;
    writeFileSync(file, JSON.stringify({ ...started, blocks: started.blocks + 1 }));
    return deny(reason);
  };

  const dirty = dirtyFiles(root).filter((f) => !started.dirty.includes(f));
  const scope = roleScope(config, role);
  const outside = [...new Set([...filesBetween(root, started.sha), ...dirty])].filter((f) => !matches(f, scope));
  if (outside.length) {
    return block(`${role} changed files outside its role: ${outside.join(', ')}. Undo those changes, then finish. ` +
      `Allowed: ${scope.join(', ') || 'nothing (read-only role)'}.`);
  }
  if (scope.length && dirty.length) return block(`Commit your work before you finish. Uncommitted: ${dirty.join(', ')}.`);

  const card = currentCard(root);
  if (config.roles[role].verdict && card) {
    const { verdict, error } = parseVerdict(input.last_assistant_message, {
      criteria: config.roles[role].criteria, scenarios: scenarios(root, card).length,
    });
    if (error) return block(error);
    writeEvidence(root, card, role, { sha: head(root), ...verdict });
  }
  if (config.roles[role].plan && card) {
    const { json, error } = lastJson(input.last_assistant_message);
    if (error) return block(error);
    const check = { plan: validatePlan, rethink: validateRethink }[json.kind];
    if (!check) return block('"kind" must be "plan" or "rethink".');
    const problems = check(json, { root, config, card });
    if (problems.length) return block(`Fix the ${json.kind}:\n- ${problems.join('\n- ')}`);
    writeEvidence(root, card, json.kind, { sha: head(root), ...json });
  }
  if (card) logEvidence(root, card, 'agent', { role, model: input.model ?? null, changed: started.sha !== head(root) });
  return null;
}

export function handle(input) {
  switch (input.hook_event_name) {
    case 'SubagentStart': return onSubagentStart(input);
    case 'SubagentStop': return onSubagentStop(input);
    case 'PreToolUse': {
      const args = input.tool_input ?? {};
      const root = repoRoot(input.cwd);
      const config = root && loadConfig(root);
      if (input.tool_name === 'Bash' || input.tool_name.startsWith('mcp__')) {
        if (!config) return null;
        const bash = input.tool_name === 'Bash';
        const what = bash ? args.command ?? '' : input.tool_name;
        return checkRisk(bash ? judge(what, { root, config, cwd: input.cwd }) : judgeTool(what), what, input, { root, config });
      }
      const file = args.file_path ?? args.notebook_path;
      return file ? checkWrite(file, input) : null;
    }
    default: return null;
  }
}

await main(import.meta.url, () => {
  if (process.env.FACTORY_GUARD === 'off') return;
  let result;
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
    result = handle(input);
  } catch (error) {
    result = deny(`The factory guard failed, so the action is blocked: ${error.message}`); // Fail closed.
  }
  if (!result) return;
  if (result.decision === 'ask') {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: result.reason },
    }));
    return;
  }
  console.error(result.reason);
  process.exitCode = 2; // Exit code 2 blocks the action and shows stderr to the agent.
});
