import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, usePaste, useWindowSize, Static, type Key } from 'ink';
import { ConversationMessage } from './terminal/ConversationMessage.js';
import { conversationTail, hasPublicText, projectConversation } from './terminal/conversation.js';
import { createStreamPreview } from './terminal/stream-preview.js';
import { nextGrapheme, normalizePaste, previousGrapheme, promptBoundary } from './terminal/prompt-text.js';
import { icons, resolveTheme } from './terminal/theme.js';
import { ThemePicker } from './terminal/ThemePicker.js';
import { TerminalThemeProvider, useTerminalColors } from './terminal/ThemeContext.js';
import { parseTheme, readThemePreference, saveThemePreference, themeOptions, type ThemeName } from './terminal/theme-preference.js';
import { addAttachments, promptWithAttachments, type Attachment } from './terminal/attachments.js';
import { VertexPet } from './terminal/VertexPet.js';
import path from 'path';
import os from 'os';
import { preparePromptRuntime } from './core/agent/prompt-runtime.js';
import { offlineMode } from './core/provider-policy.js';
import { TurnTimer, timingLines } from './core/turn-timing.js';
import type { ProposalSession } from './engineering/session.js';
import type { AgentManager } from './core/agent/AgentManager.js';
import { isEvidenceOnlyTriage } from './core/agent/evidence-only-triage.js';
import { daemonAvailable, serializeDaemonPrompt } from './core/daemon-payload.js';
import { NcbiFetchTool, UniProtFetchTool, PubChemSearchTool, PubMedSearchTool, ArxivSearchTool } from './tools/ScienceSkills.js';
import { collectHealthStatus, formatHealthReport } from './core/health.js';
import { collectDiagnostics, formatDiagnosticReport } from './core/diagnostics.js';
import { initializeWorkspaceConfig } from './core/setup.js';
import { describeScope } from './core/policy/PolicyEngine.js';
import { BrowserAgent } from './agents/BrowserAgent.js';
import { VertexHeader, AgentStatusMonitor, PermissionPrompt, formatApprovalAction, TerminalStatus, getTerminalLayoutWidth, type TaskLifecycleStatus } from './components.js';
import { listWorkspaceSkills, readWorkspaceSkill } from './core/skills/SkillLoader.js';
import { forceSafeMode, getAutonomyMode } from './core/policy/ModeControl.js';

type TurnTiming = { id: string; timer: TurnTimer };
type HistoryMessage = { id: string; role: 'user' | 'assistant'; content: string; streamed?: boolean };
const welcomeBlock = { id: 'welcome', role: 'welcome' } as const;

type ImmediateResult = string | {text: string; failed: boolean};

type ConfirmPrompt = { id: number; message: string; resolve: (value: boolean) => void };

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function TrustGate({ trustCursor, width, short }: { trustCursor: number; width: number; short: boolean }) {
  const colors = useTerminalColors();
  if (short || width < 40) {
    return (
      <Box flexDirection="column" width={width}>
        <Text color={colors.accent} bold>Workspace trust</Text>
        <Text>Allow Vertex to read and write this folder and its subdirectories?</Text>
        <Text color={trustCursor === 1 ? colors.accent : colors.muted}>
          {trustCursor === 1 ? '> ' : '  '}1. Trust this workspace
        </Text>
        <Text color={trustCursor === 2 ? colors.accent : colors.muted}>
          {trustCursor === 2 ? '> ' : '  '}2. Exit
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} padding={1} borderStyle="round" borderColor={colors.border}>
      <Text color={colors.accent} bold>VERTEX ISOLATION WARNING</Text>
      <Box marginY={1}>
        <Text color={colors.muted}>
          Vertex requires explicit trust to operate in this directory.
          If granted, Vertex will have read/write access to this folder and subdirectories.
        </Text>
      </Box>
      <Box flexDirection="column">
        <Text color={trustCursor === 1 ? colors.accent : colors.muted}>
          {trustCursor === 1 ? '> ' : '  '}1. Trust this workspace (Enable full access)
        </Text>
        <Text color={trustCursor === 2 ? colors.accent : colors.muted}>
          {trustCursor === 2 ? '> ' : '  '}2. Exit
        </Text>
      </Box>
    </Box>
  );
}

const COMMANDS = [
  { name: '/attach', desc: 'Add workspace files or images to your next prompt' },
  { name: '/detach', desc: 'Remove all pending attachments' },
  { name: '/theme', desc: 'Preview and change the terminal theme' },
  { name: '/help', desc: 'Show available commands and shortcuts' },
  { name: '/clear', desc: 'Clear history' },
  { name: '/health', desc: 'System status report' },
  { name: '/doctor', desc: 'Check environment and local configuration safely' },
  { name: '/init', desc: 'Create a private .env template without overwriting files' },
  { name: '/scope', desc: 'View current policy boundaries' },
  { name: '/exit', desc: 'Quit session' },
  { name: '/sandbox', desc: 'Run command in isolated Docker' },
  { name: '/safe-sandbox', desc: 'Run safety research command in Docker' },
  { name: '/audit', desc: 'Run security audit on path' },
  { name: '/triage', desc: 'Analyze pasted incident evidence without tools' },
  { name: '/defend', desc: 'Local sign-ins, --timeline, --watch, --background, --alerts, --verify or --plan' },
  { name: '/horizon', desc: 'Case review, investigate-timeline, investigate-watch, verify-watch, budget and resume' },
  { name: '/nyx', desc: 'Run NyxAgent security operations' },
  { name: '/phantom', desc: 'Run PhantomAgent red-team workflow' },
  { name: '/sentinel', desc: 'Run SentinelAgent defense workflow' },
  { name: '/recon', desc: 'Run ReconAgent reconnaissance workflow' },
  { name: '/loot', desc: 'Query the encrypted LootStore' },
  { name: '/attack-graph', desc: 'View ATT&CK graph and pivots' },
  { name: '/search', desc: 'Search the web: /search <query>' },
  { name: '/open', desc: 'Open a URL: /open <url>' },
  { name: '/summarize-url', desc: 'Summarize a URL: /summarize-url <url>' },
  { name: '/screenshot-url', desc: 'Save a URL screenshot' },
  { name: '/code', desc: 'Edit, test and repair. Add --full for npm typecheck, lint and build' },
  { name: '/propose', desc: 'Preview changes to attached files or use --from edits.json' },
  { name: '/verify', desc: 'Run checks, preview with --plan, or compare a proposal by ID' },
  { name: '/apply', desc: 'Apply a checked proposal by ID after approval' },
  { name: '/goal', desc: 'Run a bounded autonomous goal: /goal <task>' },
  { name: '/schedule', desc: 'Schedule a command: /schedule <...>' },
  { name: '/grill-me', desc: 'Interview to clarify task requirements' },
  { name: '/learn', desc: 'Extract and save learned rules' },
  { name: '/skill', desc: 'Query science databases: /skill <...>' },
  { name: '/skills', desc: 'List or inspect local Markdown skills safely' },
  { name: '/mode', desc: 'Show autonomy mode or downgrade to /mode safe' },
  { name: '/gpu', desc: 'Manage GPU jobs: /gpu <action>' }
];

function commandSuggestions(draft: string) {
  return /^\/[a-z0-9_-]*$/i.test(draft)
    ? COMMANDS.filter(command => command.name.startsWith(draft.toLowerCase()))
    : [];
}

function PromptBar({ attaching, input, cursor, isStreaming, selectedSuggestionIndex, width, height }: { attaching: boolean, input: string, cursor: number, isStreaming: boolean, selectedSuggestionIndex: number, width: number, height: number }) {
  const colors = useTerminalColors();
  const editorLines = height < 19 ? 1 : height < 24 ? 2 : 3;
  const previewBudget = Math.max(12, width - 4) * editorLines;
  const start = promptBoundary(input, Math.max(0, cursor - previewBudget));
  const beforeLines = input.slice(start, cursor).split('\n');
  const beforeCursor = (start > 0 || beforeLines.length > editorLines ? '…' : '') + beforeLines.slice(-editorLines).join('\n');
  const cursorEnd = nextGrapheme(input, cursor);
  const cursorText = input.slice(cursor, cursorEnd);
  const cursorChar = cursorText && cursorText !== '\n' ? cursorText : ' ';
  const end = promptBoundary(input, Math.min(input.length, cursorEnd + previewBudget));
  const afterLines = input.slice(cursorText === '\n' ? cursor : cursorEnd, end).split('\n');
  const afterCursor = afterLines.slice(0, editorLines).join('\n') + (end < input.length || afterLines.length > editorLines ? '…' : '');

  const showSuggestions = !attaching && /^\/[^\s]*$/.test(input);
  const filteredCommands = commandSuggestions(input);
  const menuRows = Math.max(1, Math.min(width < 50 ? 3 : 6, height - 8));
  const firstVisible = Math.max(0, selectedSuggestionIndex + 1 - menuRows);

  return (
    <Box flexDirection="column" width={width}>
      <Text color={colors.border}>{icons.separator.repeat(Math.max(1, width - 1))}</Text>
      <Box>
        <Text bold color={isStreaming ? colors.warning : colors.text}>{attaching ? 'Files' : icons.prompt + ' '} </Text>
        {input.length > 0 ? (
          <Box flexShrink={1}>
            <Text>
              <Text>{beforeCursor}</Text>
              <Text inverse>{cursorChar}</Text>
              <Text>{afterCursor}</Text>
            </Text>
          </Box>
        ) : (
          <Box>
            <Text inverse> </Text>
          </Box>
        )}
      </Box>

      {/* Bottom Divider */}
      <Box marginTop={0}>
        <Text color={colors.border}>{icons.separator.repeat(Math.max(1, width - 1))}</Text>
      </Box>

      {/* Dynamic Suggestions or Help */}
      <Box marginTop={0} flexDirection="column">
        {attaching ? (
          <Text color={colors.muted}>Drop or paste workspace paths · Quote spaces · Enter attach · Esc back</Text>
        ) : showSuggestions ? (
          <Box flexDirection="column">
            <Text color={colors.muted} wrap="truncate-end">COMMAND PALETTE · ↑/↓ select · Tab complete</Text>
            {filteredCommands.length > 0 ? (
              filteredCommands.slice(firstVisible, firstVisible + menuRows).map((cmd, index) => {
                const idx = index + firstVisible;
                return (
                  <Box key={cmd.name} flexDirection="row">
                    <Box width={20}>
                      <Text color={idx === selectedSuggestionIndex ? colors.success : colors.accent} bold={idx === selectedSuggestionIndex}>
                        {idx === selectedSuggestionIndex ? '› ' : '  '}{cmd.name}
                      </Text>
                    </Box>
                    {width >= 50 && <Box flexGrow={1}>
                      <Text color={idx === selectedSuggestionIndex ? colors.text : colors.muted} wrap="truncate-end">{cmd.desc}</Text>
                    </Box>}
                  </Box>
                );
              })
            ) : (
              <Text color={colors.warning}>No command matches “{input}”. Try /help to see available commands.</Text>
            )}
          </Box>
        ) : input.startsWith('?') ? (
          <Text color={colors.accent}>Tab attach · Ctrl+O activity · ↑/↓ history · Ctrl+C exit · Type /help to discover commands.</Text>
        ) : null}
      </Box>
    </Box>
  );
}

type SessionReset = {
  theme: ThemeName;
  trustedDirectory: string;
  agent: AgentManager | null;
  queuedQueries: string[];
  promptHistory: string[];
};

function App({ reset, onClear }: { reset?: SessionReset; onClear: (session: SessionReset) => void }) {
  const [startup] = useState(() => {
    const preferred = reset?.theme ?? parseTheme(process.env.VERTEX_UI_THEME) ?? readThemePreference();
    return {
      theme: preferred ?? 'warm-dark' as ThemeName,
      firstRun: !preferred && Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.TERM !== 'dumb',
    };
  });
  useEffect(preparePromptRuntime, []);
  const [theme, setTheme] = useState(startup.theme);
  const palette = resolveTheme({ ...process.env, VERTEX_UI_THEME: theme }).colors;
  return (
    <TerminalThemeProvider value={palette}>
      <VertexSession theme={theme} setTheme={setTheme} firstRun={startup.firstRun} reset={reset} onClear={onClear} />
    </TerminalThemeProvider>
  );
}

function VertexSession({ theme, setTheme, firstRun, reset, onClear }: {
  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;
  firstRun: boolean;
  reset?: SessionReset;
  onClear: (session: SessionReset) => void;
}) {
  const colors = useTerminalColors();
  const [themePicker, setThemePicker] = useState<'startup' | 'command' | null>(firstRun ? 'startup' : null);
  const [themeIndex, setThemeIndex] = useState(() => themeOptions.findIndex(option => option.name === theme));
  const [themeError, setThemeError] = useState<string>();
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const layoutWidth = getTerminalLayoutWidth(columns);
  const short = rows < 12;
  const showPet = columns >= 50 && rows >= 18 && process.env.VERTEX_UI_PET !== '0'
    && process.env.VERTEX_UI_ASCII !== '1' && process.env.INK_SCREEN_READER !== 'true'
    && process.env.TERM !== 'dumb';
  const [petInteraction, setPetInteraction] = useState(0);
  const [isTrusted, setIsTrusted] = useState(reset?.trustedDirectory === process.cwd());
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachmentDraft, setAttachmentDraft] = useState<{ text: string; cursor: number } | null>(null);
  const [attachmentNotice, setAttachmentNotice] = useState('');
  const [trustCursor, setTrustCursor] = useState(firstRun ? 2 : 1);
  const [input, setInput] = useState('');
  const [inputCursor, setInputCursor] = useState(0);
  const [promptHistory, setPromptHistory] = useState<string[]>(reset?.promptHistory ?? []);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const savedDraft = useRef({ text: '', cursor: 0 });
  const [history, setHistory] = useState<HistoryMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [taskStage, setTaskStage] = useState<TaskLifecycleStatus | 'idle'>('idle');
  const [showDetails, setShowDetails] = useState(false);
  const [queuedQueries, setQueuedQueries] = useState<string[]>(reset?.queuedQueries ?? []);
  const [confirmations, setConfirmations] = useState<ConfirmPrompt[]>([]);
  const confirmPrompt = confirmations[0];
  const [approvalChoice, setApprovalChoice] = useState<{ id: number; approved: boolean }>();
  const approvalSelection = approvalChoice?.id === confirmPrompt?.id ? approvalChoice?.approved ?? null : null;
  const settledApproval = useRef<number | undefined>(undefined);
  const nextApprovalId = useRef(0);

  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);

  const orchestratorRef = useRef<AgentManager | null>(reset?.agent ?? null);
  const getOrchestrator = async (): Promise<AgentManager> => {
    if (orchestratorRef.current) return orchestratorRef.current;
    const { AgentManager } = await import('./core/agent/AgentManager.js');
    const instance = new AgentManager();
    orchestratorRef.current = instance;
    return instance;
  };
  const proposalSession = useRef<ProposalSession | undefined>(undefined);
  const currentAbortController = useRef<AbortController | null>(null);
  const activeAssistantId = useRef<string | undefined>(undefined);
  const lastTiming = useRef<TurnTiming | undefined>(undefined);
  const activePreview = useRef<ReturnType<typeof createStreamPreview> | undefined>(undefined);

  useEffect(() => () => {
    activePreview.current?.cancel();
    currentAbortController.current?.abort();
  }, []);

  useEffect(() => {
    setSelectedSuggestionIndex(0);
  }, [input]);

  useEffect(() => {
    if (!isStreaming && queuedQueries.length > 0) {
      const [nextQuery, ...remaining] = queuedQueries;
      setQueuedQueries(remaining);
      handlePrompt(nextQuery, remaining);
    }
  }, [isStreaming, queuedQueries]);

  const cancelCurrentTask = () => {
    if (currentAbortController.current) {
      currentAbortController.current.abort();
      currentAbortController.current = null;
    }
    if (lastTiming.current?.id && lastTiming.current.id === activeAssistantId.current) {
      lastTiming.current.timer.finish();
    }
    activePreview.current?.flush();
    activePreview.current = undefined;
    activeAssistantId.current = undefined;
    setQueuedQueries([]);
    setTaskStage('cancelled');
    setIsStreaming(false);
  };

  const setPromptValue = (value: string, cursor = value.length) => {
    setInput(value);
    setInputCursor(promptBoundary(value, clamp(cursor, 0, value.length)));
  };

  const pushPromptHistory = (query: string) => {
    if (/^\s*\/(?:defend|horizon|propose|apply)(?:\s|$)/i.test(query)) return;
    setPromptHistory((previous) => {
      const withoutDuplicateTail = previous[previous.length - 1] === query ? previous.slice(0, -1) : previous;
      return [...withoutDuplicateTail, query].slice(-80);
    });
    setHistoryCursor(null);
  };

  const appendTurn = (query: string, response = '', streamed = false) => {
    const userMsgId = `user-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const assistantMsgId = `assistant-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    setHistory((previous) => [
      ...previous,
      { id: userMsgId, role: 'user', content: query },
      { id: assistantMsgId, role: 'assistant', content: response, streamed }
    ]);
    return assistantMsgId;
  };

  const updateAssistant = (id: string, update: string | ((text: string) => string)) => {
    setHistory(previous => {
      const index = previous.findIndex(message => message.id === id);
      if (index < 0) return previous;
      const message = previous[index];
      const content = typeof update === 'string' ? update : update(message.content);
      if (message.content === content) return previous;
      const updated = previous.slice();
      updated[index] = { ...message, content };
      return updated;
    });
  };

  const requestConfirmation = (message: string, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const id = ++nextApprovalId.current;
      const onAbort = () => finish(false);
      const finish = (approved: boolean) => {
        signal.removeEventListener('abort', onAbort);
        setConfirmations(previous => previous.filter(item => item.id !== id));
        resolve(approved && !signal.aborted);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      setConfirmations(previous => [...previous, { id, message, resolve: finish }]);
    });
  };

  const runDelegatedStream = async (query: string, routedPrompt = query, localOnly = false) => {
    const controller = new AbortController();
    currentAbortController.current = controller;
    const assistantId = appendTurn(query, '', true);
    activeAssistantId.current = assistantId;
    setPromptValue('');
    setTaskStage('starting');
    setIsStreaming(true);

    const timing = new TurnTimer(controller.signal);
    lastTiming.current = { id: assistantId, timer: timing };
    const preview = createStreamPreview(text => updateAssistant(assistantId, text));
    activePreview.current = preview;
    let fullText = '';
    const receive = (chunk: string) => {
      fullText += chunk;
      preview.update(fullText);
      // A routing notice can consume the first frame. Publish the first public
      // text immediately, then leave token bursts on the normal preview timer.
      if (timing.waitingForText && chunk.trim() && hasPublicText(fullText)) {
        timing.firstText();
        preview.flush();
      }
    };
    try {
      let checkFailed = false;
      const daemonBody = localOnly ? undefined : serializeDaemonPrompt(routedPrompt);
      const useDaemon = daemonBody !== undefined && await daemonAvailable(controller.signal);
      if (daemonBody !== undefined) timing.probe(useDaemon);

      if (controller.signal.aborted) return;
      setTaskStage('running');
      if (useDaemon) {
        const response = await fetch('http://127.0.0.1:8899/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: daemonBody,
          signal: controller.signal
        });
        if (!response.ok) {
          throw new Error(`Daemon execution failed with status ${response.status}`);
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Daemon stream returned empty body.');
        const decoder = new TextDecoder();
        while (true) {
          if (controller.signal.aborted) break;
          const { done, value } = await reader.read();
          if (done || controller.signal.aborted) break;
          const chunk = decoder.decode(value, { stream: true });
          receive(chunk);
        }
        if (!controller.signal.aborted) fullText += decoder.decode();
      } else {
        const orchestrator = await getOrchestrator();
        if (controller.signal.aborted) return;
        const stream = orchestrator.delegateTask(routedPrompt, message => {
          if (controller.signal.aborted) return Promise.resolve(false);
          preview.flush();
          const stopApproval = timing.begin('approvals');
          return requestConfirmation(message, controller.signal).finally(stopApproval);
        }, controller.signal, result => {
          if (result.status !== 'passed' && result.status !== 'skipped') checkFailed = true;
        });
        for await (const chunk of stream) {
          if (controller.signal.aborted) break;
          receive(chunk);
        }
        if (!controller.signal.aborted) {
          orchestrator.recordTurn(query, fullText);
        }
      }
      if (!controller.signal.aborted) setTaskStage(checkFailed ? 'failed' : 'completed');
    } catch (error: any) {
      if (currentAbortController.current === controller) {
        if (error.name === 'AbortError' || controller.signal.aborted) {
          setTaskStage('cancelled');
        } else {
          const message = error instanceof Error ? error.message : String(error);
          fullText = [fullText, `[VERTEX ERROR] ${message}`].filter(Boolean).join('\n');
          setTaskStage('failed');
        }
      }
    } finally {
      timing.finish();
      preview.cancel();
      if (currentAbortController.current === controller) {
        updateAssistant(assistantId, fullText);
        currentAbortController.current = null;
        activeAssistantId.current = undefined;
        activePreview.current = undefined;
        setIsStreaming(false);
      }
    }
  };

  const runImmediateTask = (query: string, task: (signal: AbortSignal, progress: (text: string) => void) => Promise<ImmediateResult>, privateTask = false) => {
    const controller = new AbortController();
    currentAbortController.current = controller;
    setPromptValue('');
    const assistantId = appendTurn(query);
    activeAssistantId.current = assistantId;
    setTaskStage('starting');
    setIsStreaming(true);
    void (async () => {
      try {
        setTaskStage('running');
        const result = await task(controller.signal, text => {
          if (!controller.signal.aborted) updateAssistant(assistantId, text);
        });
        if (!controller.signal.aborted) {
          const text = typeof result === 'string' ? result : result.text;
          updateAssistant(assistantId, text);
          if (!privateTask) orchestratorRef.current?.recordTurn(query, text);
          setTaskStage(typeof result !== 'string' && result.failed ? 'failed' : 'completed');
        }
      } catch (error: any) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          updateAssistant(assistantId, `[VERTEX ERROR] ${privateTask ? formatApprovalAction(message) : message}`);
          setTaskStage('failed');
        }
      } finally {
        if (currentAbortController.current === controller) {
          currentAbortController.current = null;
          activeAssistantId.current = undefined;
          setIsStreaming(false);
        }
      }
    })();
  };

  const clearSession = (remaining: string[]) => {
    orchestratorRef.current?.clearHistory();
    onClear({ theme, trustedDirectory: process.cwd(), agent: orchestratorRef.current, queuedQueries: remaining, promptHistory });
  };

  const openAttachments = (draft: string, cursor: number) => {
    setAttachmentDraft({ text: draft, cursor });
    setAttachmentNotice('');
    setPromptValue('');
  };

  const closeAttachments = () => {
    const draft = attachmentDraft;
    setAttachmentDraft(null);
    setAttachmentNotice('');
    setPromptValue(draft?.text ?? '', draft?.cursor ?? 0);
  };

  const attachPaths = (paths: string) => {
    try {
      setAttachments(addAttachments(attachments, paths));
      closeAttachments();
    } catch (error) {
      setAttachmentNotice(formatApprovalAction(error instanceof Error ? error.message : String(error)));
    }
  };

  const handlePrompt = (draft: string, remaining: string[] = []) => {
    const query = draft.trim();
    const defense = query.match(/^\/(defend|horizon)(?:\s+([\s\S]*))?$/i);
    if (defense) {
      const name = defense[1].toLowerCase();
      const args = defense[2] ?? '';
      const label = name === 'defend' ? '/defend' : '/horizon ' + (args.match(/^[a-z-]+/i)?.[0].slice(0, 20) ?? 'status');
      runImmediateTask(label, async (signal, progress) => {
        const { defenseCommand } = await import('./defense/commands.js');
        return defenseCommand(name, args, { signal, progress, consent: message => {
          if (!process.stdin.isTTY || !process.stdout.isTTY || ['1', 'true'].includes(process.env.MOCK_TTY ?? ''))
            throw new Error('A real interactive terminal is required for approval.');
          return requestConfirmation(message, signal);
        } });
      }, true);
      return;
    }
    const [projectCommand, argument] = query.toLowerCase().split(/\s+/, 2);
    if (projectCommand === '/propose' || projectCommand === '/apply' ||
        (projectCommand === '/verify' && argument && !argument.startsWith('-'))) {
      const paths = attachments.map(item => item.path);
      runImmediateTask(query, async (signal, progress) => {
        const { ProposalSession } = await import('./engineering/session.js');
        proposalSession.current ??= new ProposalSession();
        const result = await proposalSession.current.handle(query, paths, {
          signal, progress, confirm: message => requestConfirmation(message, signal)
        });
        if (typeof result !== 'string' && 'usedFiles' in result && result.usedFiles && !signal.aborted) {
          setAttachments([]);
          setAttachmentNotice('');
        }
        return result;
      }, true);
      return;
    }
    if (/^\/verify(?:\s|$)/i.test(query)) {
      const flags = query.toLowerCase().split(/\s+/).slice(1);
      if (flags.some(flag => !['--plan', '--full'].includes(flag))) {
        setPromptValue('');
        appendTurn(query, 'Usage: /verify [--plan] [--full]');
        return;
      }
      runImmediateTask(query, async (signal, progress) => {
        const { verifyProject, formatChecks } = await import('./engineering/checks.js');
        const result = await verifyProject({
          signal, progress, confirm: message => requestConfirmation(message, signal)
        }, {plan: flags.includes('--plan'), full: flags.includes('--full')});
        return {text: formatChecks(result), failed: !['passed', 'planned'].includes(result.status)};
      }, true);
      return;
    }
    if (/^\/code(?:\s|$)/i.test(query)) {
      // Verification and edits must share the terminal's workspace and approval flow.
      void runDelegatedStream(query, attachments.length ? promptWithAttachments(query, attachments) : query, true);
      setAttachments([]);
      setAttachmentNotice('');
      return;
    }
    if (isEvidenceOnlyTriage(query)) {
      // Keep pasted evidence local to this turn and leave pending attachments in the composer.
      void runDelegatedStream(draft, draft, true);
      return;
    }
    const isShellEscape = query.startsWith('!') || query.startsWith('$');
    const rawCmd = isShellEscape ? query.slice(1).trim() : query;
    const cmdTokens = rawCmd.split(/\s+/);
    const primaryCmd = cmdTokens[0]?.toLowerCase();

    const standardBinaries = [
      'ls', 'pwd', 'git', 'cat', 'grep', 'mkdir', 'rm', 'cd',
      'ping', 'ipconfig', 'ifconfig', 'whoami', 'netstat', 'uname', 'dir'
    ];
    const isDirectCmd = isShellEscape || standardBinaries.includes(primaryCmd);

    if (isDirectCmd) {
      setPromptValue('');
      if (primaryCmd === 'clear') return clearSession(remaining);
      if (primaryCmd === 'cd') {
        const targetDir = cmdTokens.slice(1).join(' ').trim() || os.homedir();
        runImmediateTask(query, async () => {
          try {
            const resolved = path.resolve(process.cwd(), targetDir);
            process.chdir(resolved);
            process.env.VERTEX_WORKSPACE_ROOT = resolved;
            setAttachments([]);
            setAttachmentNotice('');
            return `Changed directory to: ${resolved}`;
          } catch (e: any) {
            return `[CD ERROR]: ${e.message}`;
          }
        });
        return;
      }
      runImmediateTask(query, async () => {
        const { exec: execCb } = await import('child_process');
        const { promisify: prom } = await import('util');
        const execP = prom(execCb);
        try {
          const { stdout, stderr } = await execP(rawCmd, {
            cwd: process.cwd(),
            timeout: 30000,
            maxBuffer: 1024 * 1024
          });
          const out = stdout.trim();
          const err = stderr.trim();
          return out + (err ? `\nSTDERR: ${err}` : '') || 'Command completed successfully.';
        } catch (e: any) {
          return `[SHELL ERROR]: ${e.message}\n${e.stderr || ''}`;
        }
      });
      return;
    }

    const lowerQuery = query.toLowerCase();

    if (lowerQuery === '/theme') {
      setPromptValue('');
      setThemeIndex(themeOptions.findIndex(option => option.name === theme));
      setThemeError(undefined);
      setThemePicker('command');
      return;
    }

    const missingArgumentUsage: Record<string, string> = {
      '/phantom': 'Usage: /phantom <red team prompt>\nExample: /phantom run full kill-chain on 192.168.1.50',
      '/recon': 'Usage: /recon <target>\nExample: /recon scan and enumerate subdomains for target.com',
      '/nyx': 'Usage: /nyx <offensive security prompt>\nExample: /nyx scan 192.168.1.0/24 with nmap service detection',
      '/search': 'Usage: /search <query>\nExample: /search kali linux nmap nse scripts',
      '/open': 'Usage: /open <url>',
      '/summarize-url': 'Usage: /summarize-url <url>',
      '/screenshot-url': 'Usage: /screenshot-url <url> [filePath]',
      '/goal': 'Usage: /goal <objective>',
      '/schedule': 'Usage: /schedule <seconds> <command>\nExample: /schedule 30 /health',
      '/skill': 'Usage: /skill <ncbi|uniprot|pubchem|pubmed|arxiv> <query>',
      '/safe-sandbox': 'Usage: /safe-sandbox [--image alpine:latest|python:3.12-alpine|node:22-alpine] <command>',
      '/sandbox': 'Usage: /sandbox <shell command>\nExample: /sandbox ls -la'
    };
    if (Object.prototype.hasOwnProperty.call(missingArgumentUsage, lowerQuery)) {
      setPromptValue('');
      appendTurn(query, missingArgumentUsage[lowerQuery]);
      return;
    }

    if (lowerQuery === '?' || lowerQuery === '/?') {
      setPromptValue('');
      appendTurn(query, 'Shortcuts:\n? - Show shortcuts\n/ - List commands\nCtrl+O - Show or hide recent runtime details\nTab - Attach files or images while editing\nShift+Enter - Newline in supported terminals (or paste multiline text)\nCtrl+C - Exit\nUp/Down Arrow - Navigate history\nLeft/Right Arrow - Move cursor' + (showPet ? '\nCtrl+P - Play with the Vertex pet' : ''));
      return;
    }

    if (lowerQuery === '/' || lowerQuery === 'help' || lowerQuery === '/help') {
      setPromptValue('');
      appendTurn(query, [
        'VERTEX COMMANDS',
        '',
        ...COMMANDS.map((cmd) => `${cmd.name.padEnd(16)} ${cmd.desc}`),
        '',
        'Tip: type / followed by a few letters to filter commands. Use ↑/↓ to select, Tab to complete, then Enter to run.',
        'Use ? to view keyboard shortcuts.'
      ].join('\n'));
      return;
    }

    if (lowerQuery === '/clear' || lowerQuery === 'clear') return clearSession(remaining);

    if (lowerQuery === '/detach') {
      setAttachments([]);
      setAttachmentNotice('');
      setPromptValue('');
      return;
    }

    if (lowerQuery === '/attach' || /^\/attach[ \t]+/i.test(query)) {
      const argument = query.slice('/attach'.length).trim();
      if (argument) attachPaths(argument);
      else openAttachments('', 0);
      return;
    }

    if (lowerQuery === 'exit' || lowerQuery === 'quit' || lowerQuery === '/exit' || lowerQuery === '/quit') {
      exit();
      return;
    }

    if (lowerQuery === '/doctor') {
      setPromptValue('');
      appendTurn(query, formatDiagnosticReport(collectDiagnostics()));
      return;
    }

    if (lowerQuery === '/init') {
      setPromptValue('');
      try {
        const result = initializeWorkspaceConfig(process.cwd());
        appendTurn(query, result.message);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        appendTurn(query, `[INIT ERROR] ${message}`);
      }
      return;
    }

    if (lowerQuery === '/health') {
      setPromptValue('');
      const status = collectHealthStatus();
      appendTurn(query, formatHealthReport(status));
      return;
    }

    if (lowerQuery === '/scope' || lowerQuery === '/scope show') {
      setPromptValue('');
      appendTurn(query, describeScope());
      return;
    }

    if (lowerQuery.startsWith('/phantom ')) {
      const p = query.slice('/phantom '.length).trim();
      if (!p) {
        setPromptValue('');
        appendTurn(query, 'Usage: /phantom <red team prompt>\nExample: /phantom run full kill-chain on 192.168.1.50');
        return;
      }
      runDelegatedStream(query, `[ROUTE_DIRECT:PhantomAgent] ${p}`);
      return;
    }

    if (lowerQuery.startsWith('/sentinel')) {
      const p = query.slice('/sentinel'.length).trim() || 'run full defensive audit and timeline analysis';
      runDelegatedStream(query, `[ROUTE_DIRECT:SentinelAgent] ${p}`);
      return;
    }

    if (lowerQuery.startsWith('/recon ')) {
      const p = query.slice('/recon '.length).trim();
      if (!p) {
        setPromptValue('');
        appendTurn(query, 'Usage: /recon <target>\nExample: /recon scan and enumerate subdomains for target.com');
        return;
      }
      runDelegatedStream(query, `[ROUTE_DIRECT:ReconAgent] ${p}`);
      return;
    } else if (lowerQuery.startsWith('/loot')) {
      const arg = query.slice('/loot'.length).trim().toLowerCase();
      setPromptValue('');
      runImmediateTask(query, async () => {
        const { getLootStore } = await import('./core/LootStore.js');
        const store = getLootStore();
        if (arg === 'stats') return store.getStats();
        if (arg === 'export') return store.exportJson();
        if (arg === 'hashcat') return store.exportHashcat() || 'No hashes in vault.';
        return store.query({ target: arg || undefined });
      });
      return;
    } else if (lowerQuery.startsWith('/attack-graph')) {
      setPromptValue('');
      runImmediateTask(query, async () => {
        const { getAttackGraph } = await import('./core/AttackGraph.js');
        const graph = getAttackGraph();
        return graph.planNextPhase();
      });
      return;
    }

    if (lowerQuery.startsWith('/search ')) {
      const searchQuery = query.slice('/search '.length).trim();
      if (!searchQuery) {
        setPromptValue('');
        appendTurn(query, 'Usage: /search <query>\nExample: /search kali linux nmap nse scripts');
        return;
      }
      runImmediateTask(query, () => new BrowserAgent().searchDuckDuckGo(searchQuery));
      return;
    }

    if (lowerQuery.startsWith('/open ')) {
      const url = query.slice('/open '.length).trim();
      if (!url) {
        setPromptValue('');
        appendTurn(query, 'Usage: /open <url>');
        return;
      }
      runImmediateTask(query, () => new BrowserAgent().navigateUrl(url));
      return;
    }

    if (lowerQuery.startsWith('/summarize-url ')) {
      const url = query.slice('/summarize-url '.length).trim();
      if (!url) {
        setPromptValue('');
        appendTurn(query, 'Usage: /summarize-url <url>');
        return;
      }
      runImmediateTask(query, () => new BrowserAgent().summarizeUrl(url));
      return;
    }

    if (lowerQuery.startsWith('/screenshot-url ')) {
      const parts = query.slice('/screenshot-url '.length).trim().split(/\s+/);
      const url = parts[0] || '';
      const filePath = parts[1] || `artifacts/screenshots/screenshot-${Date.now()}.png`;
      if (!url) {
        setPromptValue('');
        appendTurn(query, 'Usage: /screenshot-url <url> [filePath]');
        return;
      }
      runImmediateTask(query, () => new BrowserAgent().screenshotUrl(url, filePath));
      return;
    }

    if (lowerQuery.startsWith('/goal ')) {
      const goal = query.slice('/goal '.length).trim();
      if (!goal) {
        setPromptValue('');
        appendTurn(query, 'Usage: /goal <objective>');
        return;
      }
      runDelegatedStream(query, `Run autonomously and completely finish this objective: ${goal}`);
      return;
    }

    if (lowerQuery.startsWith('/schedule ')) {
      const scheduleArgs = query.slice('/schedule '.length).trim();
      const parts = scheduleArgs.match(/^(\d+)\s+(.+)$/);
      if (!parts) {
        setPromptValue('');
        appendTurn(query, 'Usage: /schedule <seconds> <command>\nExample: /schedule 30 /health');
        return;
      }
      const timeArg = parts[1];
      const cmdToRun = parts[2];
      const seconds = parseInt(timeArg);

      setPromptValue('');
      if (/^\s*\/(?:defend|horizon|verify|propose|apply)(?:\s|$)/i.test(cmdToRun)) {
        appendTurn('/schedule', 'Run this command directly. It cannot be scheduled.');
        return;
      }
      if (isNaN(seconds) || seconds <= 0) {
        appendTurn(query, '[SCHEDULE ERROR]: Only integer seconds are supported.');
        return;
      }

      appendTurn(query, `Scheduled job: executing "${cmdToRun}" every ${seconds} seconds.`);
      const intervalId = setInterval(() => {
        handlePrompt(cmdToRun);
      }, seconds * 1000);

      (global as any).vertexTimers = (global as any).vertexTimers || [];
      (global as any).vertexTimers.push({ id: intervalId, cmd: cmdToRun, sec: seconds });
      return;
    }

    if (lowerQuery === '/grill-me') {
      runDelegatedStream(query, 'Start an interactive interview with me to align on our plan. Ask me up to 3 clarifying questions one-by-one to probe for requirements, constraints, and architecture.');
      return;
    }

    if (lowerQuery === '/learn') {
      runDelegatedStream(query, 'Analyze the conversation history. Extract any lessons, rules, guidelines, or reusable patterns we established, and save them in markdown format to ~/.vertex/learned_rules.md.');
      return;
    }

    if (lowerQuery === '/mode' || lowerQuery === '/mode safe') {
      setPromptValue('');
      if (lowerQuery === '/mode safe') {
        const mode = forceSafeMode();
        appendTurn(query, `Autonomy mode set to ${mode} for this process. This is a safety downgrade; it does not enable unrestricted execution.`);
      } else {
        const mode = getAutonomyMode();
        appendTurn(query, `Current autonomy mode: ${mode}. Use /mode safe to downgrade to semi_auto. Enabling full_auto_lab requires explicit configuration outside the interactive UI.`);
      }
      return;
    }

    if (lowerQuery === '/skills' || lowerQuery.startsWith('/skills show ')) {
      setPromptValue('');
      try {
        if (lowerQuery.startsWith('/skills show ')) {
          const skillName = query.slice('/skills show '.length).trim();
          if (!skillName) {
            appendTurn(query, 'Usage: /skills show <name>');
            return;
          }
          const skillText = readWorkspaceSkill(skillName);
          appendTurn(query, `[LOCAL SKILL: ${skillName}]\nUntrusted Markdown content only; VERTEX does not execute skill files.\n\n${skillText}`);
          return;
        }
        const skills = listWorkspaceSkills();
        if (skills.length === 0) {
          appendTurn(query, 'No local Markdown skills found. Add trusted files as .vertex/skills/<name>.md (max 64 KiB each). Files are treated as data, not executable code.');
          return;
        }
        appendTurn(query, 'Local Markdown skills (read-only; not executed):\n' + skills.map((skill) => `- ${skill.name} (${skill.bytes} bytes)`).join('\n') + '\nUse /skills show <name> to inspect a file.');
      } catch (error) {
        appendTurn(query, `[SKILL LOADER ERROR]: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (lowerQuery.startsWith('/skill ')) {
      const skillArgs = query.slice('/skill '.length).trim();
      const skillParts = skillArgs.split(/\s+/);
      const skillName = skillParts[0]?.toLowerCase();
      const skillParam = skillParts.slice(1).join(' ');

      if (!skillName || !skillParam) {
        setPromptValue('');
        appendTurn(query, 'Usage: /skill <ncbi|uniprot|pubchem|pubmed|arxiv> <query>');
        return;
      }

      if (skillName === 'ncbi') {
        runImmediateTask(query, () => new NcbiFetchTool().execute({ id: skillParam }));
        return;
      }
      if (skillName === 'uniprot') {
        runImmediateTask(query, () => new UniProtFetchTool().execute({ accession: skillParam }));
        return;
      }
      if (skillName === 'pubchem') {
        runImmediateTask(query, () => new PubChemSearchTool().execute({ name: skillParam }));
        return;
      }
      if (skillName === 'pubmed') {
        runImmediateTask(query, () => new PubMedSearchTool().execute({ query: skillParam }));
        return;
      }
      if (skillName === 'arxiv') {
        runImmediateTask(query, () => new ArxivSearchTool().execute({ query: skillParam }));
        return;
      }

      setPromptValue('');
      appendTurn(query, `Unknown skill: ${skillName}. Choose from: ncbi, uniprot, pubchem, pubmed, arxiv.`);
      return;
    }

    if (lowerQuery.startsWith('/gpu')) {
      const gpuArgs = query.slice(4).trim();
      const gpuParts = gpuArgs.split(/\s+/);
      const subCmd = (gpuParts[0] || 'help').toLowerCase();

      if (subCmd === 'help' || !subCmd) {
        setPromptValue('');
        appendTurn(query, 'GPU Commands:\n/gpu deploy <script> [--gpu <model>] [--provider <name>] [--image <img>]\n/gpu status [instanceId]\n/gpu list [provider]\n/gpu logs <instanceId>\n/gpu destroy <instanceId>\n/gpu ssh <instanceId> <command>');
        return;
      }

      if (subCmd === 'deploy') {
        const scriptParts = gpuParts.slice(1);
        let gpu = 'a100', provider = 'auto', image = 'pytorch/pytorch:latest', script = '';
        const scriptTokens: string[] = [];
        for (let i = 0; i < scriptParts.length; i++) {
          if (scriptParts[i] === '--gpu' && scriptParts[i+1]) { gpu = scriptParts[++i]; }
          else if (scriptParts[i] === '--provider' && scriptParts[i+1]) { provider = scriptParts[++i]; }
          else if (scriptParts[i] === '--image' && scriptParts[i+1]) { image = scriptParts[++i]; }
          else { scriptTokens.push(scriptParts[i]); }
        }
        script = scriptTokens.join(' ');
        if (!script) { setPromptValue(''); appendTurn(query, 'Usage: /gpu deploy <script> [--gpu a100] [--provider runpod]'); return; }
        runDelegatedStream(query, `Deploy a GPU job on provider "${provider}" with GPU "${gpu}" using image "${image}". Script to run: ${script}`);
        return;
      }

      if (subCmd === 'status') {
        const instanceId = gpuParts[1] || '';
        runDelegatedStream(query, instanceId
          ? `Check the status of GPU instance ${instanceId}`
          : 'List all active GPU jobs and their current status');
        return;
      }

      if (subCmd === 'list') {
        const providerName = gpuParts[1] || 'auto';
        runDelegatedStream(query, `List available GPU types and pricing from provider: ${providerName}`);
        return;
      }

      if (subCmd === 'logs') {
        const instanceId = gpuParts[1];
        if (!instanceId) { setPromptValue(''); appendTurn(query, 'Usage: /gpu logs <instanceId>'); return; }
        runDelegatedStream(query, `Stream logs from GPU instance ${instanceId}`);
        return;
      }

      if (subCmd === 'destroy') {
        const instanceId = gpuParts[1];
        if (!instanceId) { setPromptValue(''); appendTurn(query, 'Usage: /gpu destroy <instanceId>'); return; }
        runDelegatedStream(query, `Terminate and destroy GPU instance ${instanceId}`);
        return;
      }

      if (subCmd === 'ssh') {
        const instanceId = gpuParts[1];
        const remoteCmd = gpuParts.slice(2).join(' ');
        if (!instanceId || !remoteCmd) { setPromptValue(''); appendTurn(query, 'Usage: /gpu ssh <instanceId> <command>'); return; }
        runDelegatedStream(query, `Execute command on GPU instance ${instanceId} via SSH: ${remoteCmd}`);
        return;
      }

      // Unknown subcommand — delegate to orchestrator
      runDelegatedStream(query, `GPU operation: ${gpuArgs}`);
      return;
    }

    if (lowerQuery.startsWith('/safe-sandbox ')) {
      const raw = query.slice('/safe-sandbox '.length).trim();
      const imageMatch = raw.match(/^--image\s+(\S+)\s+([\s\S]+)$/);
      const image = imageMatch?.[1];
      const command = (imageMatch?.[2] || raw).trim();
      if (!command) {
        setPromptValue('');
        appendTurn(query, 'Usage: /safe-sandbox [--image alpine:latest|python:3.12-alpine|node:22-alpine] <command>');
        return;
      }
      runImmediateTask(query, async signal => {
        const { SafetyResearchSandboxTool } = await import('./tools/DockerSandbox.js');
        if (signal.aborted) return '';
        return new SafetyResearchSandboxTool().execute({ command, image }, message => requestConfirmation(message, signal));
      });
      return;
    }

    if (lowerQuery.startsWith('/sandbox ')) {
      const sandboxCmd = query.slice('/sandbox '.length).trim();
      if (!sandboxCmd) {
        setPromptValue('');
        appendTurn(query, 'Usage: /sandbox <shell command>\nExample: /sandbox ls -la');
        return;
      }
      const prompt = `Use the sandbox_execute tool to run the following command in an isolated Docker container and return the output. Command: ${sandboxCmd}`;
      void runDelegatedStream(query, `[ROUTE_DIRECT:CyberAgent] ${prompt}`);
      return;
    }

    if (lowerQuery.startsWith('/audit')) {
      const auditPath = query.slice('/audit'.length).trim() || process.cwd();
      const prompt = [
        `Perform a comprehensive security audit on this path: ${auditPath}`,
        'Run the following checks in sequence:',
        '1. Scan for exposed secrets using env_secrets_scan',
        '2. Run file_integrity on the target path',
        '3. Run network_audit to inspect active connections',
        '4. Run process_inspect to list suspicious processes',
        '5. Compile a structured EXECUTIVE SUMMARY with a FINDINGS TABLE and RECOMMENDATIONS.'
      ].join('\n');
      void runDelegatedStream(query, `[ROUTE_DIRECT:CyberAgent] ${prompt}`);
      return;
    }

    if (lowerQuery.startsWith('/nyx ')) {
      const nyxPrompt = query.slice('/nyx '.length).trim();
      if (!nyxPrompt) {
        setPromptValue('');
        appendTurn(query, 'Usage: /nyx <offensive security prompt>\nExample: /nyx scan 192.168.1.0/24 with nmap service detection and vuln scripts');
        return;
      }
      void runDelegatedStream(query, `[ROUTE_DIRECT:NyxAgent] ${nyxPrompt}`);
      return;
    }

    if (attachments.length) {
      // Workspace-relative paths belong to this session. A daemon can have a different cwd.
      void runDelegatedStream(draft, promptWithAttachments(draft, attachments), true);
      setAttachments([]);
      setAttachmentNotice('');
    } else {
      void runDelegatedStream(draft);
    }
  };

  const submitPrompt = (value: string) => {
    if (!value.trim() || isStreaming) return;
    pushPromptHistory(value);
    handlePrompt(value);
  };

  const recallPromptHistory = (direction: -1 | 1) => {
    if (promptHistory.length === 0) return;
    if (direction === -1) {
      if (historyCursor === null) savedDraft.current = { text: input, cursor: inputCursor };
      const nextIndex = historyCursor === null ? promptHistory.length - 1 : Math.max(0, historyCursor - 1);
      setHistoryCursor(nextIndex);
      setPromptValue(promptHistory[nextIndex]);
      return;
    }
    if (historyCursor === null) return;
    const nextIndex = historyCursor + 1;
    if (nextIndex >= promptHistory.length) {
      setHistoryCursor(null);
      setPromptValue(savedDraft.current.text, savedDraft.current.cursor);
      return;
    }
    setHistoryCursor(nextIndex);
    setPromptValue(promptHistory[nextIndex]);
  };

  const insertPromptText = (text: string) => {
    setPromptValue(input.slice(0, inputCursor) + text + input.slice(inputCursor), inputCursor + text.length);
  };

  const handleCharInput = (char: string, key: Key) => {
    if (key.ctrl && char === 'c') {
      exit();
      return;
    }

    if (themePicker && !confirmPrompt) {
      if (key.eventType === 'repeat' || key.eventType === 'release') return;
      if (key.escape && themePicker === 'command') {
        setThemePicker(null);
      } else if (key.return || key.escape) {
        const selected = key.escape ? theme : themeOptions[themeIndex].name;
        if (!key.escape) {
          try {
            saveThemePreference(selected);
          } catch {
            setThemeError('Could not save the theme. Esc continues without saving.');
            return;
          }
        }
        setTheme(selected);
        setThemePicker(null);
      } else if (key.upArrow || key.downArrow) {
        setThemeIndex(index => (index + (key.downArrow ? 1 : -1) + themeOptions.length) % themeOptions.length);
      } else if (/^[1-9]$/.test(char) && Number(char) <= themeOptions.length) {
        setThemeIndex(Number(char) - 1);
      }
      return;
    }

    if (!isTrusted) {
      if (char === '1' || (key.return && trustCursor === 1)) {
        process.env.VERTEX_WORKSPACE_ROOT = process.cwd();
        setIsTrusted(true);
      } else if (char === '2' || (key.return && trustCursor === 2) || key.escape) {
        exit();
      } else if (key.upArrow) {
        setTrustCursor(1);
      } else if (key.downArrow) {
        setTrustCursor(2);
      }
      return;
    }

    if (confirmPrompt) {
      // Route approval keys through the session's existing input listener.
      // The dialog can become visible before a newly mounted hook subscribes.
      if (settledApproval.current === confirmPrompt.id ||
        key.eventType === 'repeat' || key.eventType === 'release') return;

      if (key.escape || (key.return && approvalSelection !== null)) {
        settledApproval.current = confirmPrompt.id;
        confirmPrompt.resolve(!key.escape && approvalSelection === true);
      } else {
        const choice = char.toLowerCase();
        if (choice === 'y' || choice === '1' || key.upArrow) {
          setApprovalChoice({ id: confirmPrompt.id, approved: true });
        } else if (choice === 'n' || choice === '2' || key.downArrow) {
          setApprovalChoice({ id: confirmPrompt.id, approved: false });
        }
      }
      return;
    }

    if (key.ctrl && char === 'o') {
      setShowDetails(previous => !previous);
      return;
    }

    if (showPet && key.ctrl && char === 'p') {
      setPetInteraction(previous => previous + 1);
      return;
    }

    if (attachmentDraft) {
      if (key.escape) return closeAttachments();
      if (key.return) {
        if (input.trim()) attachPaths(input);
        return;
      }
      if (key.tab || key.upArrow || key.downArrow) return;
    } else if (key.tab && !input.startsWith('/') && !isStreaming) {
      return openAttachments(input, inputCursor);
    }

    const showSuggestions = /^\/[^\s]*$/.test(input);
    const filteredCommands = commandSuggestions(input);

    if (key.tab && filteredCommands.length > 0) {
      const completed = filteredCommands[selectedSuggestionIndex]?.name;
      if (completed) setPromptValue(completed);
      return;
    }

    if ((key.return && (key.shift || key.meta)) || (key.ctrl && char === 'j')) {
      insertPromptText('\n');
      return;
    }

    if (key.return) {
      const verb = input.trim().match(/^(\/[a-z][a-z0-9_-]*)(?=[ \t]|$)/i)?.[1].toLowerCase();
      if (verb && verb !== '/quit' && !COMMANDS.some(command => command.name === verb)) {
        if (filteredCommands.length === 0) {
          appendTurn(input, 'Unknown command. Type /help to see available commands.');
        }
        return;
      }
      if (input.trim().length > 0) {
        if (isStreaming) {
          const q = input;
          pushPromptHistory(q);
          setQueuedQueries((prev) => [...prev, q]);
          setPromptValue('');
        } else {
          submitPrompt(input);
        }
      }
      return;
    }

    if (key.escape) {
      if (showDetails) setShowDetails(false);
      else if (isStreaming) cancelCurrentTask();
      else if (input.length > 0) setPromptValue('');
      return;
    }

    if (key.upArrow) {
      if (showSuggestions && filteredCommands.length > 0) {
        setSelectedSuggestionIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length);
        return;
      }
      recallPromptHistory(-1);
      return;
    }

    if (key.downArrow) {
      if (showSuggestions && filteredCommands.length > 0) {
        setSelectedSuggestionIndex((prev) => (prev + 1) % filteredCommands.length);
        return;
      }
      recallPromptHistory(1);
      return;
    }

    if (key.leftArrow) {
      setInputCursor((current) => previousGrapheme(input, current));
      return;
    }

    if (key.rightArrow) {
      setInputCursor((current) => nextGrapheme(input, current));
      return;
    }

    if (key.home || (key.ctrl && char === 'a')) {
      setInputCursor(inputCursor === 0 ? 0 : input.lastIndexOf('\n', inputCursor - 1) + 1);
      return;
    }

    if (key.end || (key.ctrl && char === 'e')) {
      const end = input.indexOf('\n', inputCursor);
      setInputCursor(end === -1 ? input.length : end);
      return;
    }

    if (key.ctrl && char === 'u') {
      setPromptValue('');
      return;
    }

    if (key.backspace) {
      if (inputCursor > 0) {
        const start = previousGrapheme(input, inputCursor);
        setPromptValue(input.slice(0, start) + input.slice(inputCursor), start);
      }
      return;
    }

    if (key.delete) {
      if (inputCursor < input.length) {
        const nextValue = input.slice(0, inputCursor) + input.slice(nextGrapheme(input, inputCursor));
        setPromptValue(nextValue, inputCursor);
      }
      return;
    }

    if (char && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && !key.ctrl && !key.meta) {
      insertPromptText(normalizePaste(char));
    }
  };

  usePaste(text => {
    if (isTrusted && !confirmPrompt && !themePicker) insertPromptText(normalizePaste(text));
  });

  useInput((char, key) => {
    if (char.length > 1 && /[\r\n]/.test(char)) {
      if (isTrusted && !confirmPrompt && !themePicker) insertPromptText(normalizePaste(char));
      return;
    }
    handleCharInput(char, key);
  });

  // Only parse a streamed reply once per update. The spinner has its own clock.
  const activeIndex = isStreaming ? history.findIndex(message => message.id === activeAssistantId.current) : -1;
  const active = activeIndex < 0 ? undefined : history[activeIndex];
  const latest = active ?? (showDetails ? history.at(-1) : undefined);
  const projection = React.useMemo(() => latest?.streamed
    ? projectConversation(latest.content, isStreaming)
    : undefined, [latest, isStreaming]);

  if (themePicker === 'startup') {
    return <ThemePicker firstRun selected={themeOptions[themeIndex].name} width={layoutWidth} rows={rows} error={themeError} />;
  }

  if (!isTrusted) {
    return <TrustGate trustCursor={trustCursor} width={layoutWidth} short={short} />;
  }

  const committed = activeIndex < 0 ? history : history.slice(0, activeIndex);
  const timing = lastTiming.current;
  const diagnostics = showDetails ? [...(projection?.diagnostics ?? [])] : [];
  if (showDetails && timing && timing.id === latest?.id) diagnostics.push(...timingLines(timing.timer));
  const detailRows = Math.max(1, Math.min(6, Math.floor(rows / 4)));
  const detailPreview = conversationTail(diagnostics.map(text => ({ kind: 'text', text })), layoutWidth, detailRows);
  // Leave room for the editor, status and pet before allocating rows to a live reply.
  const walkingPet = showPet && process.env.VERTEX_UI_PET === '1';
  const workRows = walkingPet && !confirmPrompt ? 6 : 2;
  const menuRows = /^\/[^\s]*$/.test(input) ? Math.min(6, commandSuggestions(input).length) + 1 : 0;
  const editorRows = 6 + menuRows + (input.includes('\n') ? (rows < 19 ? 2 : 4) : 0);
  const detailsHeight = showDetails && !confirmPrompt ? detailPreview.length + 2 : 0;
  const previewRows = Math.max(1, Math.min(12, rows - workRows - editorRows - detailsHeight));

  return (
    <Box flexDirection="column" width={layoutWidth}>
      <Static items={[welcomeBlock, ...committed]}>
        {(h) => h.role === 'welcome' ? (
          <VertexHeader key={h.id} width={layoutWidth} short={short}
            model={offlineMode() ? 'Offline · ' + (process.env.LOCAL_MODEL || 'Set LOCAL_MODEL') : process.env.AI_MODEL}
            cwd={process.cwd()} avatar={showPet} />
        ) : (
          <ConversationMessage key={h.id} role={h.role} content={h.content} streamed={h.streamed} width={layoutWidth} />
        )}
      </Static>
      {active && (
        <ConversationMessage role={active.role} content={active.content} streamed={active.streamed} liveLines={projection?.lines} width={layoutWidth} previewRows={previewRows} />
      )}

      {showDetails && !confirmPrompt && (
        <Box flexDirection="column" marginTop={1} paddingLeft={2}>
          <Text color={colors.accent}>Runtime details · Ctrl+O to close</Text>
          <Text color={colors.muted}>{detailPreview.map(line => line.text).join('\n') || 'No runtime details for the latest turn.'}</Text>
        </Box>
      )}

      {confirmPrompt ? (
        <PermissionPrompt
          key={confirmPrompt.id}
          command={confirmPrompt.message}
          pending={confirmations.length}
          selection={approvalSelection}
        />
      ) : !themePicker && (
        <Box marginTop={taskStage === 'idle' || taskStage === 'completed' ? 0 : 1} alignItems="center">
          {taskStage !== 'idle' && taskStage !== 'completed' && (
            <AgentStatusMonitor key={active?.id} status={taskStage} progress={projection?.progress} width={layoutWidth} />
          )}
          {showPet && (walkingPet || petInteraction > 0) && (
            <VertexPet working={walkingPet && isStreaming} interaction={petInteraction} celebrate={walkingPet && taskStage === 'completed'} />
          )}
        </Box>
      )}

      {themePicker === 'command' && !confirmPrompt && (
        <ThemePicker firstRun={false} selected={themeOptions[themeIndex].name} width={layoutWidth} rows={rows} error={themeError} />
      )}

      {!themePicker && !confirmPrompt && attachments.length > 0 && (
        <Text color={colors.muted} wrap="truncate-end">
          {attachments.length} attached · {attachments.map(item => formatApprovalAction(item.path)).join(', ')} · /detach
        </Text>
      )}
      {!themePicker && !confirmPrompt && attachmentNotice && <Text color={colors.muted}>{attachmentNotice}</Text>}

      {!themePicker && !confirmPrompt && (
        <PromptBar
          attaching={attachmentDraft !== null}
          cursor={inputCursor}
          input={input}
          isStreaming={isStreaming}
          selectedSuggestionIndex={selectedSuggestionIndex}
          width={layoutWidth}
          height={rows}
        />
      )}
      <TerminalStatus
        width={layoutWidth}
        short={short}
        approval={Boolean(confirmPrompt)}
        running={isStreaming}
        mode={getAutonomyMode()}
        queued={queuedQueries.length}
      />
    </Box>
  );
};

export default App;
