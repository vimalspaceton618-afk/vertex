import { acquire, readInput, sha256, workspaceId, type Consent } from './storage.js';
import { investigationRoles, mask, type Analyst, type InvestigationRole, type Pause } from './provider.js';
import { MAX_STATE, readCase, writeCase, forgetCase } from './checkpoint.js';
import { defend } from './sentinel.js';
import { timeline, timelineTool } from './timeline.js';
import { verifyWatch, watchEvidence } from './watch.js';

const MAX_INPUT = 16 * 1024 * 1024;
const MAX_STEPS = 2048;
const MIN_WINDOW = 1024;
const defaultBudget = 256;
const maxBudget = 8192;
type Step = { excerpt: string; note: string; offset: number; end: number; role?: InvestigationRole };
type Pending = { digest: string; offset: number; size: number; text?: string; investigation?: boolean; watchDigest?: string };
type Session = {
  version: 1; workspace: string; goal: string; provider?: string;
  steps: Step[]; pending?: Pending; window: number;
  remaining?: number;
  lastWatch?: { digest: string; finalSegment: number };
  status: 'ready' | 'running' | 'complete' | 'call-limit' | 'budget' | 'capacity' | Pause;
};
type Options = {
  consent: Consent; signal: AbortSignal; getAnalyst: () => Analyst;
  progress?: (text: string) => void; onPause?: (reason: string) => void;
  calls?: number; window?: number; caseCalls?: number; baseline?: string;
};

const usage = 'horizon start <goal> | review <auth.jsonl> | investigate <auth.jsonl> | investigate-timeline <manifest.json> | investigate-watch <log.jsonl> | verify-watch <log.jsonl> | ask <text> | file <notes.txt> | resume [same file] | status | budget <remaining calls> | show [step] | encrypt | forget';
const validNumber = (n: number, max: number) => Number.isSafeInteger(n) && n >= 0 && n <= max;

function validate(raw: string, workspace: string) {
  try {
    const s: Session = JSON.parse(raw);
    const p = s.pending;
    if (s.version !== 1 || s.workspace !== workspace || typeof s.goal !== 'string' ||
      !s.goal.trim() || s.goal.length > 1200 || !validNumber(s.window, 65536) || s.window < MIN_WINDOW ||
      (s.remaining !== undefined && !validNumber(s.remaining, maxBudget)) ||
      !Array.isArray(s.steps) || s.steps.length > MAX_STEPS || !s.steps.every(row =>
        (row.role === undefined || investigationRoles.includes(row.role)) &&
        typeof row.note === 'string' && row.note.length <= 6000 && typeof row.excerpt === 'string' &&
        row.excerpt.length <= 360 && validNumber(row.offset, MAX_INPUT) && validNumber(row.end, MAX_INPUT)) ||
      !['ready','running','complete','call-limit','budget','capacity','quota','rate-limit','context','provider',
        'incomplete','cancelled','unsafe-response'].includes(s.status) ||
      (s.provider !== undefined && !/^[a-f0-9]{64}$/.test(s.provider)) ||
      ((p || s.steps.length) && !s.provider) ||
      (s.lastWatch !== undefined && (!/^[a-f0-9]{64}$/.test(s.lastWatch.digest) ||
        !validNumber(s.lastWatch.finalSegment, s.steps.length) ||
        s.steps[s.lastWatch.finalSegment - 1]?.role !== 'Response planner')) ||
      (p?.watchDigest !== undefined && (!p.investigation || !/^[a-f0-9]{64}$/.test(p.watchDigest))) ||
      (p?.investigation !== undefined && (p.investigation !== true || p.size !== investigationRoles.length ||
        typeof p.text !== 'string' || s.steps.length < p.offset ||
        !investigationRoles.slice(0,p.offset).every((role,i) => s.steps[s.steps.length-p.offset+i].role === role))) ||
      (p && (!validNumber(p.size, MAX_INPUT) || !validNumber(p.offset, p.size) || p.offset >= p.size ||
        !/^[a-f0-9]{64}$/.test(p.digest) || (p.text !== undefined && typeof p.text !== 'string')))) throw Error();
    return s;
  } catch { throw new Error('Invalid Horizon checkpoint. No request sent.'); }
}

function describe(s: Session) {
  const p = s.pending;
  return 'Horizon · ' + s.status + ' · ' + s.steps.length + ' completed segments' +
    (p ? ' · ' + p.offset + '/' + p.size + (p.investigation ? ' roles' : ' characters') +
      ' · resume' + (p.text === undefined ? ' with the same file' : '') : '');
}

// A submitted instruction and the latest brief are always preferred. Retrieve
// relevant older evidence when it fits. Never turn recalled text into system instructions.
function recall(steps: Step[], query: string, budget: number) {
  const terms = new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{4,}/gu)?.slice(0, 24));
  const ranked = steps.map((step, index) => {
    const words = (step.excerpt + ' ' + step.note).toLowerCase();
    let score = index === steps.length - 1 ? 100 : 0;
    for (const word of terms) if (words.includes(word)) score++;
    return { index, score };
  }).sort((a, b) => b.score - a.score || b.index - a.index);
  const notes = [];
  for (const {index} of ranked) {
    if (budget < 80 || notes.length >= 6) break;
    const row = steps[index];
    // Reserve space for an older matching note even at the smallest window.
    const share = notes.length === 0 && ranked.length > 1 ? Math.ceil(budget * 0.6) : budget;
    const brief = (row.note + '\nEvidence excerpt: ' + row.excerpt).slice(0, Math.min(1800, share));
    notes.push({ segment: index + 1, brief });
    budget -= brief.length;
  }
  return notes;
}

function segment(s: Session, input: string) {
  const at = s.pending!.offset;
  let end = Math.min(input.length, at + Math.floor(s.window * 0.7));
  if (end < input.length) {
    const boundary = input.lastIndexOf('\n', end - 1);
    if (boundary > at + (end - at) / 2) end = boundary + 1;
    if (/[\uD800-\uDBFF]/.test(input[end - 1])) end--;
  }
  const evidence = input.slice(at, end);
  const notes = recall(s.steps, evidence, s.window - (end - at));
  const payload = JSON.stringify({ goal: s.goal, segment: s.steps.length + 1, finalSegment: end === input.length,
    previousSegments: s.steps.length, recalled: notes, evidence });
  return { payload, end, evidence, recalled: notes.length, role: undefined };
}

// The first two requests never see one another's output or prior case notes.
// Only the planner receives their assessments, as data in the user message.
function investigation(s: Session, input: string) {
  const index = s.pending!.offset;
  const role = investigationRoles[index];
  const report = JSON.parse(input);
  // Keep individual timelines intact. Their evidence and recommendations vary in size.
  let count = Math.max(1, Math.floor(s.window / 420));
  if (report.tool === timelineTool) {
    let room = s.window - JSON.stringify({ ...report, findings: [] }).length;
    count = 0;
    for (const finding of report.findings) {
      room -= JSON.stringify(finding).length + 1;
      if (count && room < 0) break;
      count++;
    }
  }
  const findings = report.findings.slice(0, count);
  const evidence = { ...report, findings, omitted: report.totalFindings - findings.length };
  const reviews = index === 2 ? s.steps.slice(-2).map(step => ({
    role: step.role, note: step.note.slice(0, Math.floor(s.window / 4))
  })) : [];
  const payload = JSON.stringify({ goal: s.goal, role, evidence, reviews });
  return { payload, end: index + 1, evidence: JSON.stringify(evidence), recalled: reviews.length, role };
}

function bounded(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('Horizon setting must be an integer from ' + min + ' to ' + max + '.');
  return value;
}

export async function horizon(command: string, arg: string, options: Options): Promise<string> {
  const { consent, signal, getAnalyst, progress } = options;
  signal.throwIfAborted();
  const workspace = workspaceId();
  const readOnly = ['show','status','verify-watch'].includes(command);
  if (!['start', 'ask', 'file', 'review', 'investigate', 'investigate-watch', 'investigate-timeline', 'verify-watch', 'resume',
    'status', 'budget', 'show', 'encrypt', 'forget'].includes(command)) return usage;
  const unlock = readOnly ? undefined : acquire(workspace);
  try {
    const checkpoint = readCase(workspace);
    const saved = checkpoint && validate(checkpoint.text, workspace);
    if (command === 'start') {
      if (saved) throw new Error('A Horizon case exists. Resume it or explicitly forget it first.');
      const goal = mask(arg).trim();
      if (!goal || goal.length > 1200) throw new Error('Provide a redacted goal of 1–1200 characters.');
      const state: Session = { version: 1, workspace, goal, steps: [], status: 'ready',
        remaining: bounded(options.caseCalls, defaultBudget, 0, maxBudget),
        window: bounded(options.window, 16000, MIN_WINDOW, 65536) };
      writeCase(workspace, JSON.stringify(state), 'create');
      return 'Horizon ready. Use horizon review for local findings, horizon ask for text or horizon file for a redacted document.';
    }
    if (!saved || !checkpoint) return 'No Horizon case in this workspace. ' + usage;
    if (command === 'status') return describe(saved) +
      (checkpoint.legacy ? ' · legacy plaintext · run horizon encrypt' : ' · encrypted') +
      ' · ' + (saved.remaining ?? defaultBudget) + ' requests remaining';
    if (command === 'encrypt') {
      if (!checkpoint.legacy) return 'Horizon case is already encrypted.';
      if (!await consent('Encrypt the legacy checkpoint in place and create a local key in ~/.vertex-horizon-keys?'))
        return 'Legacy checkpoint unchanged.';
      signal.throwIfAborted();
      writeCase(workspace, checkpoint.text, 'migrate');
      return 'Encrypted Horizon checkpoint. Back up the matching key separately.';
    }
    if (checkpoint.legacy && command !== 'forget')
      throw new Error('Legacy plaintext case. Use horizon encrypt before continuing.');
    if (command === 'verify-watch') {
      if (!saved.lastWatch) throw new Error('Complete a watch investigation before checking its evidence.');
      const issue = verifyWatch(arg, saved.lastWatch.digest);
      const label = 'Watch review ending at segment ' + saved.lastWatch.finalSegment + ' · ';
      if (issue) {
        options.onPause?.('evidence-changed');
        return label + issue + ' Check coverage and refresh the review.';
      }
      return label + 'saved findings and log position match. Verify incident conclusions separately.';
    }
    if (command === 'budget') {
      if (!/^\d+$/.test(arg)) throw new Error('Use horizon budget <remaining requests> between 0 and 8192.');
      const next = bounded(Number(arg), defaultBudget, 0, maxBudget);
      if (!await consent('Set remaining Horizon requests from ' + (saved.remaining ?? defaultBudget) + ' to ' + next +
          '? Each request can consume credits. This does not start or resume work.')) return 'Budget unchanged.';
      signal.throwIfAborted();
      saved.remaining = next;
      if (saved.status === 'budget' && next > 0) saved.status = 'call-limit';
      writeCase(workspace, JSON.stringify(saved), 'update', checkpoint.keyId);
      return 'Horizon · ' + next + ' requests remaining.';
    }
    if (command === 'show') {
      const index = arg ? Number(arg) : saved.steps.length;
      if (!Number.isSafeInteger(index) || index < 1 || index > saved.steps.length)
        throw new Error('Choose a completed segment.');
      const step = saved.steps[index - 1];
      return 'Segment ' + index + (step.role ? ' · ' + step.role : '') + '\n' + mask(step.note);
    }
    if (command === 'forget') {
      const target = checkpoint.legacy ? 'plaintext checkpoint' : 'encrypted checkpoint and its local key';
      if (!await consent('Permanently remove this workspace’s Horizon ' + target + '?')) return 'Kept Horizon case.';
      signal.throwIfAborted();
      forgetCase(workspace, checkpoint.legacy);
      return 'Removed Horizon checkpoint. Original documents were left untouched.';
    }
    if (saved.pending && command !== 'resume') throw new Error('A document is pending. Resume it before adding another.');
    if (!saved.pending && command === 'resume') return describe(saved) + ' · nothing pending';
    saved.remaining ??= defaultBudget;
    if (!saved.remaining) {
      options.onPause?.('budget');
      return 'Horizon request budget exhausted. Use horizon budget <remaining requests> to set a new limit.';
    }
    const file = command === 'file' || (command === 'resume' && saved.pending?.text === undefined);
    if (file && !arg) throw new Error('Supply the same workspace-relative .txt, .md or .jsonl document.');
    if (!file && command === 'resume' && arg) throw new Error('Use resume with no arguments for submitted text.');
    const watch = command === 'investigate-watch' ? watchEvidence(arg) : undefined;
    const isTimeline = command === 'investigate-timeline';
    const investigating = isTimeline || Boolean(watch) || command === 'investigate' || saved.pending?.investigation === true;
    const localReport = command === 'review' || command === 'investigate';
    if (localReport && !arg) throw new Error('Select a workspace sign-in JSONL file.');
    const input = watch ? JSON.stringify(watch.report)
      : isTimeline ? JSON.stringify(timeline(arg, signal))
      : file ? mask(readInput(arg, /\.(?:txt|md|jsonl)$/i, MAX_INPUT))
      : localReport ? JSON.stringify(await defend(arg, consent, signal, options.baseline))
      : command === 'resume' ? saved.pending!.text! : mask(arg);
    if (!input.trim() || input.length > (file ? MAX_INPUT : 64000))
      throw new Error('Provide nonempty redacted text or a document within the size limit.');
    const digest = sha256(input);
    const size = investigating ? investigationRoles.length : input.length;
    if (saved.pending && (saved.pending.digest !== digest || saved.pending.size !== size))
      throw new Error('Document changed since checkpoint. No request sent.');
    if (saved.steps.length + (investigating ? size - (saved.pending?.offset ?? 0) : 1) > MAX_STEPS)
      throw new Error('Horizon case full. Review your notes before starting a new case.');
    const analyst = getAnalyst();
    if (saved.provider && analyst.id !== saved.provider) throw new Error('Restore the original Horizon endpoint and model to continue.');
    const calls = Math.min(saved.remaining, bounded(options.calls, 16, 1, 2048));
    const source = watch || saved.pending?.watchDigest ? 'saved watch findings, counters and role assessments for a three-role review'
      : investigating && JSON.parse(input).tool === timelineTool
        ? 'timeline findings with UTC timestamps, line numbers, counters and role assessments'
      : investigating ? 'local findings and role assessments for analysis, independent review and response planning'
      : 'prior notes and ' + (localReport ? 'local findings' : file ? 'document text' : 'submitted text');
    const allowed = await consent('Send Horizon goal, ' + source + ' (' + input.length + ' input characters) to\n' +
      analyst.label + '\nUp to ' + calls + ' requests. Case has ' + saved.remaining +
      ' remaining. May consume credits. Save encrypted notes on disk. No tools.');
    signal.throwIfAborted();
    if (!allowed) {
      options.onPause?.('declined');
      return 'Horizon declined. No request sent.';
    }
    saved.provider = analyst.id;
    saved.pending ??= { digest, size, offset: 0, text: file ? undefined : input, investigation: investigating || undefined,
      watchDigest: watch?.digest };
    let storedBytes = Buffer.byteLength(JSON.stringify(saved));
    const save = (status: Session['status']) => {
      saved.status = status;
      const data = JSON.stringify(saved);
      storedBytes = Buffer.byteLength(data);
      if (storedBytes > MAX_STATE) throw new Error('Checkpoint capacity reached. Previous state preserved.');
      writeCase(workspace, data, 'update', checkpoint.keyId);
    };
    let overflowPayload: string | undefined;
    for (let call = 1; call <= calls; call++) {
      if (signal.aborted) { save('cancelled'); break; }
      if (saved.steps.length >= MAX_STEPS || storedBytes > MAX_STATE - 50000) {
        save('capacity'); break;
      }
      const part = investigating ? investigation(saved, input) : segment(saved, input);
      // A tiny final segment may already have no history left to remove.
      if (part.payload === overflowPayload) { save('context'); break; }
      // Reserve before dispatch. A process crash or a failed call cannot refund
      // an attempt that the provider may already have received.
      saved.remaining--;
      save('running');
      progress?.('Horizon · request ' + call + '/' + calls + ' · ' + (part.role ?? 'segment ' + (saved.steps.length + 1)) +
        ' · recalled ' + part.recalled + ' · ' + saved.pending.offset + '/' + size);
      const reply = await analyst.request(part.payload, signal, part.role);
      if (signal.aborted) { save('cancelled'); break; }
      if ('paused' in reply) {
        if (reply.paused === 'context' && saved.window > MIN_WINDOW) {
          overflowPayload = part.payload;
          saved.window = Math.max(MIN_WINDOW, Math.floor(saved.window / 2));
          save('context');
          continue; // retry only uncommitted input, against the same endpoint
        }
        save(reply.paused);
        break;
      }
      overflowPayload = undefined;
      saved.steps.push({ excerpt: part.evidence.slice(0, 360), offset: saved.pending.offset, end: part.end,
        role: part.role, note: reply.note });
      if (part.end === size) {
        if (saved.pending.watchDigest) saved.lastWatch = { digest: saved.pending.watchDigest, finalSegment: saved.steps.length };
        delete saved.pending;
        save('complete');
        return describe(saved) + '\n' + (investigating ? saved.steps.slice(-3)
          .map(step => step.role + '\n' + step.note).join('\n\n') : reply.note);
      }
      saved.pending.offset = part.end;
      save('running');
    }
    if (saved.status === 'running') save(saved.remaining ? 'call-limit' : 'budget');
    options.onPause?.(saved.status);
    return describe(saved);
  } finally { unlock?.(); }
}
