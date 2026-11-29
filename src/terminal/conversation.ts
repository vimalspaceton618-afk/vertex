import { stripVTControlCharacters } from 'node:util';
import wrapAnsi from 'wrap-ansi';

const browserLabels: Record<string, string> = {
  browser_search: 'Searching the web',
  browser_get_content: 'Reading source',
  browser_navigate: 'Opening source',
};

export type ConversationLine = { kind: 'text' | 'code' | 'activity' | 'error'; text: string };

export function safeTerminalText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

// The runtime stream also carries textual diagnostics. Keep this mapping local to
// the TUI so headless and daemon output retain their existing wire formats.
export function projectConversation(source: string, streaming = false) {
  const lines: ConversationLine[] = [];
  const diagnostics: string[] = [];
  let lastActivity: ConversationLine | undefined;
  let repetitions = 0;
  let fence: { marker: string; size: number } | undefined;
  const input = safeTerminalText(source).split('\n');
  for (let index = 0; index < input.length; index++) {
    const text = input[index];
    const complete = index < input.length - 1 || !streaming;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.marker && delimiter[1].length >= fence.size && !delimiter[2].trim()) {
        fence = undefined;
      } else {
        lines.push({ kind: 'code', text });
      }
      continue;
    }
    if (delimiter) {
      lastActivity = undefined;
      fence = { marker: delimiter[1][0], size: delimiter[1].length };
      const language = delimiter[2].trim();
      if (language) lines.push({ kind: 'activity', text: language });
      continue;
    }

    if (text.startsWith('[')) {
      if (!complete && /^\[[^\]]*$|^\[[^\]]+\]:/.test(text)) continue; // Wait for a complete runtime record.
      if (/^\[\w+ (?:BRAIN (?:ROUTE|FALLBACK)|TOOL RESULT(?: \([^)]*\))?)\]:/.test(text)) {
        diagnostics.push(text);
        continue;
      }
      const tool = /^\[\w+ TOOL\]: Executing ([\w.-]+)\.\.\.$/.exec(text);
      const parallel = /^\[\w+ PARALLEL TOOLS\]: Executing (\d+) tools concurrently\.\.\.$/.exec(text);
      const handoff = /^\[ROUTING\]: (?:Handing off task to|Auto-running verification via) (\w+)\.\.\.$/.exec(text);
      const retry = /^\[RATE LIMIT HIT\]: Retrying in (\d+s)/.exec(text);
      if (tool || parallel || handoff || retry) {
        diagnostics.push(text);
        if (tool?.[1] === 'delegate_task') continue;
        const label = tool ? (browserLabels[tool[1]] ?? tool[1].replace(/_/g, ' '))
          : parallel ? `${parallel[1]} tools running`
          : handoff ? `Using ${handoff[1].replace(/([a-z])([A-Z])/g, '$1 $2')}`
          : `Provider rate limit · retry in ${retry![1]}`;
        if (lastActivity && lastActivity.text.replace(/ · ×\d+$/, '') === label) {
          lastActivity.text = `${label} · ×${++repetitions}`;
        } else {
          lastActivity = { kind: 'activity', text: label };
          repetitions = 1;
          lines.push(lastActivity);
        }
        continue;
      }
      if (/^\[(?:\w+ SYSTEM ERROR|VERTEX ERROR|\w+ LOOP STOP)\]:/.test(text)) {
        lastActivity = undefined;
        lines.push({ kind: 'error', text: text.replace(/^\[[^\]]+\]:\s*/, '') });
        continue;
      }
    }
    if (text.trim()) lastActivity = undefined;
    if (!text.trim() && (!lines.length || lines[lines.length - 1].text === '')) continue;
    lines.push({ kind: 'text', text });
  }
  while (lines.at(-1)?.kind === 'text' && !lines.at(-1)?.text.trim()) lines.pop();
  return { lines, diagnostics };
}

export function conversationTail(lines: ConversationLine[], columns: number, rows: number) {
  const result: ConversationLine[] = [];
  let remaining = rows;
  for (let index = lines.length - 1; index >= 0 && remaining > 0; index--) {
    const line = lines[index];
    const wrapped = wrapAnsi(line.text, Math.max(1, columns - 2), { hard: true, trim: false }).split('\n');
    result.unshift(...wrapped.slice(-remaining).map(text => ({ kind: line.kind, text })));
    remaining -= wrapped.length;
  }
  return result;
}
