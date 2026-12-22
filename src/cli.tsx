#!/usr/bin/env node
import type { Verification } from './core/agent/project-check.js';
import { once } from 'node:events';
import { Command } from 'commander';
import { APP_VERSION } from './version.js';
import { TurnTimer } from './core/turn-timing.js';
import { ConfigManager } from './core/config.js';
import { collectDiagnostics, formatDiagnosticReport } from './core/diagnostics.js';
import { initializeWorkspaceConfig } from './core/setup.js';
import { collectHealthStatus, formatHealthReport } from './core/health.js';
import { describeScope, ensureScopeFile } from './core/policy/PolicyEngine.js';
const nativeTerminal = Boolean(process.stdout.isTTY);
const approvalTerminal = Boolean(process.stdin.isTTY && process.stderr.isTTY);
if (process.env.MOCK_TTY === '1' || process.env.MOCK_TTY === 'true') {
  if (process.stdin) {
    process.stdin.isTTY = true;
    (process.stdin as any).setRawMode = () => {};
  }
  if (process.stdout) {
    process.stdout.isTTY = true;
    process.stdout.columns = 100;
    process.stdout.rows = 30;
    if ((process.stdout as any)._handle && typeof (process.stdout as any)._handle.setBlocking === 'function') {
      (process.stdout as any)._handle.setBlocking(true);
    }
  }
}

let commandHandled = false;

const program = new Command();

program
  .name('vertex')
  .description('VERTEX Multi-Agent OS')
  .version(APP_VERSION)
  .option('--run <prompt>', 'Run in headless mode with a prompt')
  .option('--json', 'Output as JSON in headless mode')
  .option('--timings', 'Write agent turn timings as JSON to stderr with --run')
  .option('--yes', 'Auto-approve tool confirmations in headless mode')
  .option('--daemon', 'Start the background daemon server')
  .action(() => {
    // Commander otherwise requires a subcommand even when a root execution flag is supplied.
    if (!program.opts().run && !program.opts().daemon) program.help({ error: true });
  });

program.command('doctor')
  .description('Check the local environment without running agent tasks or printing secrets')
  .option('--json', 'Output structured diagnostics as JSON')
  .action((commandOptions: { json?: boolean }) => {
    commandHandled = true;
    const report = collectDiagnostics();
    // --json is also a root option for headless mode, so Commander may store it on the parent.
    const jsonOutput = Boolean(commandOptions.json || program.opts().json);
    process.stdout.write(jsonOutput
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatDiagnosticReport(report)}\n`);
    if (!report.ok) process.exitCode = 1;
  });

program.command('verify')
  .description('Run the project checks locally without a model. Use --yes for a trusted project in CI.')
  .option('--plan', 'Show selected checks without executing them')
  .option('--full', 'Include available npm typecheck, lint and build scripts')
  .action(async (commandOptions) => {
    commandHandled = true;
    const { runVerifyCli } = await import('./engineering/cli.js');
    await runVerifyCli(program.opts(), approvalTerminal, commandOptions);
  });

program.command('propose')
  .description('Preview a focused patch. Compare project checks in two copies before applying by reviewed ID.')
  .argument('[task]', 'Coding task for the selected files')
  .option('--file <path>', 'Select one source or test file. Repeat to add more.', (path, files: string[]) => [...files, path], [])
  .option('--from <file>', 'Read a workspace JSON proposal without a model')
  .option('--full', 'Include available npm typecheck, lint and build scripts')
  .option('--check', 'Execute project checks on current and proposed copies')
  .option('--apply <id>', 'Recheck and apply this exact reviewed ID with --from')
  .action(async (task, options) => {
    commandHandled = true;
    const { runProposalCli } = await import('./engineering/cli.js');
    await runProposalCli(program.opts(), approvalTerminal, {...options, task});
  });

program.command('review')
  .description('Show staged and unstaged Git changes without modifying the repository')
  .argument('[directory]', 'Repository root', process.cwd())
  .option('--stat', 'Summarize changes by file without showing patch contents')
  .action(async (directory: string, commandOptions: { stat?: boolean }) => {
    commandHandled = true;
    try {
      const { reviewWorkspace } = await import('./workspace-review.cjs');
      const result = await reviewWorkspace(directory, commandOptions);
      process.stdout.write(program.opts().json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `Status\n${result.status || 'Clean\n'}\nStaged\n${result.staged || 'None\n'}\nUnstaged\n${result.unstaged || 'None\n'}`);
    } catch (error) {
      process.stderr.write(`[REVIEW ERROR] ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  });

program.command('save-markdown')
  .description('Save Markdown from a draft file or standard input without overwriting')
  .argument('<destination>', 'Local .md path in an existing directory')
  .option('--from <draft>', 'Read Markdown from this file instead of standard input')
  .action(async (destination: string, commandOptions: { from?: string }) => {
    commandHandled = true;
    try {
      const { saveNewMarkdown } = await import('./core/markdown-export.js');
      let content: string;
      if (commandOptions.from) {
        const { readFile } = await import('node:fs/promises');
        content = await readFile(commandOptions.from, 'utf8');
      } else {
        if (process.stdin.isTTY) throw new Error('Pass --from <draft> or pipe Markdown into the command.');
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
        content = Buffer.concat(chunks).toString('utf8');
      }
      const saved = await saveNewMarkdown(destination, content);
      process.stdout.write(`Saved Markdown to ${saved}\n`);
    } catch (error) {
      process.stderr.write(`[MARKDOWN SAVE ERROR] ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  });

program.command('init')
  .description('Create a private .env template in the current workspace without overwriting existing files')
  .action(() => {
    commandHandled = true;
    try {
      const result = initializeWorkspaceConfig(process.cwd());
      process.stdout.write(`${result.message}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[INIT ERROR] ${message}\n`);
      process.exitCode = 1;
    }
  });

for (const [name, description] of [
  ['defend', 'Check sign-in JSONL locally with verified Sentinel rules. Omit the file for status.'],
  ['horizon', 'Tool-free case analysis. Use start, ask, review, investigate, investigate-timeline, investigate-watch, verify-watch, file, resume, status, budget, show, encrypt or forget.']
] as const) {
  const command = program.command(name)
    .option('--baseline <file>', 'Compare a one-time sign-in review with a reviewed historical JSONL file');
  if (name === 'defend') command.option('--watch', 'Follow a local log or --timeline manifest until interrupted')
    .option('--timeline', 'Correlate sign-in, MFA and endpoint exports from a local JSON manifest')
    .option('--verify', 'Check all export bytes against the saved --timeline revision')
    .option('--incidents <page>', 'List saved --timeline incident IDs, 50 per page starting at 1')
    .option('--incident <id>', 'Inspect a verified --timeline incident, for example S6')
    .option('--plan <id>', 'Review and approve a local containment checklist for a --timeline incident')
    .option('--persist', 'Save and resume encrypted progress with --watch')
    .option('--background', 'Run a local watch after the terminal closes with encrypted recovery')
    .option('--hours <number>', 'Background time limit in hours, 1 to 168 (default 24)')
    .option('--alerts', 'Show retained findings from the encrypted watch')
    .option('--stop', 'Stop the background watch for this log and retain progress')
    .option('--watch-status', 'Show saved progress for the log or timeline')
    .option('--forget-watch', 'Ask to delete saved progress for the log or timeline');
  command.description(description)
    .argument('[args...]', name === 'defend' ? 'Workspace-relative JSONL file or timeline manifest' : 'Action and optional text or path')
    .action(async (args: string[]) => {
      commandHandled = true;
      const flags = program.opts();
      if (flags.yes || flags.daemon || flags.run !== undefined) {
        process.stderr.write('Defense commands require their own permissions. Omit --yes, --daemon and --run.\n');
        process.exitCode = 1;
        return;
      }
      const { runDefenseCli } = await import('./defense/commands.js');
      const opts = command.opts();
      if (opts.hours !== undefined && !/^\d{1,3}$/.test(opts.hours)) {
        process.stderr.write('Use --hours with a whole number from 1 to 168.\n');
        process.exitCode = 1;
        return;
      }
      if (opts.incidents !== undefined && !/^[1-9]\d{0,3}$/.test(opts.incidents)) {
        process.stderr.write('Use --incidents with a positive page number.\n');
        process.exitCode = 1;
        return;
      }
      if ([opts.incident, opts.plan].some(id => id !== undefined && !/^S[1-9]\d{0,5}$/.test(id))) {
        process.stderr.write('Use an incident ID such as S6.\n');
        process.exitCode = 1;
        return;
      }
      const input = [opts.timeline && '--timeline', opts.verify && '--verify', opts.incidents && '--incidents ' + opts.incidents,
        opts.incident && '--incident ' + opts.incident,
        opts.plan && '--plan ' + opts.plan, opts.watch && '--watch', opts.persist && '--persist', opts.watchStatus && '--watch-status',
        opts.background && '--background', opts.hours && '--hours ' + opts.hours, opts.alerts && '--alerts', opts.stop && '--stop',
        opts.forgetWatch && '--forget-watch', ...args].filter(Boolean).join(' ');
      await runDefenseCli(name, input, Boolean(flags.json), approvalTerminal, () => ConfigManager.init(), opts.baseline);
    });
}

// With no arguments, the documented default is the interactive TUI. Commander treats
// a root command with subcommands as a help invocation when parse() sees no arguments,
// so only parse explicit CLI arguments; no-argument startup falls through to the UI.
if (process.argv.length > 2) {
  await program.parseAsync(process.argv);
}
const options = program.opts();

if (!commandHandled && /^\s*\/(defend|horizon|verify|propose|apply)(?:\s|$)/i.test(options.run ?? '')) {
  process.stderr.write('Use the dedicated vertex defend, vertex horizon, vertex verify or vertex propose command.\n');
  process.exitCode = 1;
  commandHandled = true;
}

if (!commandHandled) {
  ConfigManager.init();
  ensureScopeFile();
}

async function runHeadless(prompt: string, asJson: boolean, autoApprove: boolean) {
  process.env.VERTEX_WORKSPACE_ROOT = process.cwd();
  const normalized = prompt.trim().toLowerCase();
  if (normalized === '/health' || normalized === 'health') {
    const status = collectHealthStatus();
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, health: status }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatHealthReport(status)}\n`);
    }
    return;
  }
  if (normalized === '/scope' || normalized === '/scope show' || normalized === 'scope') {
    const output = describeScope();
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, scope: output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  }
  if (normalized.startsWith('/safe-sandbox ')) {
    const raw = prompt.trim().slice('/safe-sandbox '.length).trim();
    const imageMatch = raw.match(/^--image\s+(\S+)\s+([\s\S]+)$/);
    const image = imageMatch?.[1];
    const command = (imageMatch?.[2] || raw).trim();
    if (!command) {
      const output = 'Usage: /safe-sandbox [--image alpine:latest|python:3.12-alpine|node:22-alpine] <command>';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    const confirm = async () => autoApprove ? true : false;
    const { SafetyResearchSandboxTool } = await import('./tools/DockerSandbox.js');
    const output = await new SafetyResearchSandboxTool().execute({ command, image }, confirm);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  }

  let routedPrompt = prompt;
  if (normalized.startsWith('/sandbox ')) {
    const sandboxCmd = prompt.trim().slice('/sandbox '.length).trim();
    if (!sandboxCmd) {
      const output = 'Usage: /sandbox <shell command>\nExample: /sandbox uname -a';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    routedPrompt = [
      '[ROUTE_DIRECT:CyberAgent]',
      'Use the sandbox_execute tool to run the following command in an isolated Docker container and return the output.',
      `Command: ${sandboxCmd}`
    ].join('\n');
  } else if (normalized.startsWith('/audit')) {
    const auditPath = prompt.trim().slice('/audit'.length).trim() || process.cwd();
    routedPrompt = [
      '[ROUTE_DIRECT:CyberAgent]',
      `Perform a comprehensive security audit on this path: ${auditPath}`,
      'Run the following checks in sequence:',
      '1. Scan for exposed secrets using env_secrets_scan',
      '2. Run file_integrity on the target path',
      '3. Run network_audit to inspect active connections',
      '4. Run process_inspect to list suspicious processes',
      '5. Compile a structured EXECUTIVE SUMMARY with a FINDINGS TABLE and RECOMMENDATIONS.'
    ].join('\n');
  } else if (normalized.startsWith('/nyx ')) {
    const nyxPrompt = prompt.trim().slice('/nyx '.length).trim();
    if (!nyxPrompt) {
      const output = 'Usage: /nyx <offensive security prompt>\nExample: /nyx scan 192.168.1.0/24 with nmap service detection';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    routedPrompt = `[ROUTE_DIRECT:NyxAgent] ${nyxPrompt}`;
  } else if (normalized.startsWith('/phantom ')) {
    const phantomPrompt = prompt.trim().slice('/phantom '.length).trim();
    if (!phantomPrompt) {
      const output = 'Usage: /phantom <red team prompt>\nExample: /phantom run full kill-chain on 192.168.1.50';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    routedPrompt = `[ROUTE_DIRECT:PhantomAgent] ${phantomPrompt}`;
  } else if (normalized.startsWith('/sentinel')) {
    const sentinelPrompt = prompt.trim().slice('/sentinel'.length).trim() || 'run full defensive audit and timeline analysis';
    routedPrompt = `[ROUTE_DIRECT:SentinelAgent] ${sentinelPrompt}`;
  } else if (normalized.startsWith('/recon ')) {
    const reconPrompt = prompt.trim().slice('/recon '.length).trim();
    if (!reconPrompt) {
      const output = 'Usage: /recon <target>\nExample: /recon scan target.com';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    routedPrompt = `[ROUTE_DIRECT:ReconAgent] ${reconPrompt}`;
  } else if (normalized.startsWith('/loot')) {
    const { getLootStore } = await import('./core/LootStore.js');
    const store = getLootStore();
    const arg = prompt.trim().slice('/loot'.length).trim().toLowerCase();
    let output = '';
    if (arg === 'stats') output = store.getStats();
    else if (arg === 'export') output = store.exportJson();
    else if (arg === 'hashcat') output = store.exportHashcat() || 'No hashes in vault.';
    else output = store.query({ target: arg || undefined });

    if (asJson) process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    else process.stdout.write(`${output}\n`);
    return;
  } else if (normalized.startsWith('/attack-graph')) {
    const { getAttackGraph } = await import('./core/AttackGraph.js');
    const graph = getAttackGraph();
    const output = graph.planNextPhase();
    if (asJson) process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    else process.stdout.write(`${output}\n`);
    return;
  } else if (normalized.startsWith('/search ')) {
    const searchQuery = prompt.trim().slice('/search '.length).trim();
    if (!searchQuery) {
      const output = 'Usage: /search <query>\nExample: /search kali linux nmap nse scripts';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    const { BrowserAgent } = await import('./agents/BrowserAgent.js');
    const output = await new BrowserAgent().searchDuckDuckGo(searchQuery);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  } else if (normalized.startsWith('/open ')) {
    const url = prompt.trim().slice('/open '.length).trim();
    if (!url) {
      const output = 'Usage: /open <url>';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    const { BrowserAgent } = await import('./agents/BrowserAgent.js');
    const output = await new BrowserAgent().navigateUrl(url);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  } else if (normalized.startsWith('/summarize-url ')) {
    const url = prompt.trim().slice('/summarize-url '.length).trim();
    if (!url) {
      const output = 'Usage: /summarize-url <url>';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    const { BrowserAgent } = await import('./agents/BrowserAgent.js');
    const output = await new BrowserAgent().summarizeUrl(url);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  } else if (normalized.startsWith('/screenshot-url ')) {
    const parts = prompt.trim().slice('/screenshot-url '.length).trim().split(/\s+/);
    const url = parts[0] || '';
    const filePath = parts[1] || `artifacts/screenshots/screenshot-${Date.now()}.png`;
    if (!url) {
      const output = 'Usage: /screenshot-url <url> [filePath]';
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
      } else {
        process.stdout.write(`${output}\n`);
      }
      return;
    }
    const { BrowserAgent } = await import('./agents/BrowserAgent.js');
    const output = await new BrowserAgent().screenshotUrl(url, filePath);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ prompt, output }, null, 2)}\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    return;
  }

  const timingSignal = options.timings ? new AbortController().signal : undefined;
  const hasText = timingSignal ? (await import('./terminal/conversation.js')).hasPublicText : undefined;
  const timer = timingSignal && new TurnTimer(timingSignal);
  let output = '';
  const verification: Verification[] = [];
  try {
    const { AgentManager } = await import('./core/agent/AgentManager.js');
    const orchestrator = new AgentManager();
    const confirm = async () => autoApprove;
    for await (const chunk of orchestrator.delegateTask(routedPrompt, confirm, timingSignal, result => verification.push(result))) {
      output += chunk;
      if (timer?.waitingForText && chunk.trim() && hasText?.(output)) timer.firstText();
      if (!asJson && !process.stdout.write(chunk)) await once(process.stdout, 'drain');
    }
    orchestrator.recordTurn(prompt, output);
  } finally {
    if (timer) {
      timer.finish();
      process.stderr.write(JSON.stringify(timer.snapshot()) + '\n');
    }
  }
  if (verification.some(check => check.status !== 'passed' && check.status !== 'skipped')) process.exitCode = 2;
  if (asJson) {
    const result = verification.length ? {prompt, output, verification} : {prompt, output};
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write('\n');
  }
}

if (options.daemon && !commandHandled) {
  import('./core/daemon.js').then(({ startDaemon, stopDaemon }) => {
    startDaemon();
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      stopDaemon().then(() => {
        process.exitCode = 0;
      }).catch((error) => {
        process.stderr.write(`[DAEMON STOP ERROR]: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch((error) => {
    process.stderr.write(`[DAEMON START ERROR]: ${error.message}\n`);
    process.exitCode = 1;
  });
} else if (options.run && !commandHandled) {
  // Dependency banners must not precede streamed answers or JSON.
  process.env.DOTENV_CONFIG_QUIET = 'true';
  runHeadless(options.run, Boolean(options.json), Boolean(options.yes)).catch((error) => {
    process.stderr.write(`[HEADLESS ERROR]: ${error.message}\n`);
    process.exitCode = 1;
  });
} else if (commandHandled) {
  // The standalone command completed during Commander parsing.
} else {
  // Agent modules can load on the first prompt, long after the UI import.
  // Keep dependency banners out of Ink's live region for the entire session.
  process.env.DOTENV_CONFIG_QUIET = 'true';
  Promise.all([import('ink'), import('./ui.js')]).then(async ([{ render }, { default: App }]) => {
    let reset: Parameters<typeof App>[0]['reset'];
    let clearing: boolean;
    do {
      clearing = false;
      const instance = render(<App reset={reset} onClear={session => {
        reset = session;
        clearing = true;
        instance.unmount();
      }} />, { incrementalRendering: nativeTerminal });
      await instance.waitUntilExit();
      if (clearing) {
        // Clear scrollback and viewport without resetting terminal modes.
        if (process.stdout.isTTY) process.stdout.write('\x1b[3J\x1b[2J\x1b[H');
      }
    } while (clearing);
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[UI START ERROR] ${message}\n`);
    process.exitCode = 1;
  });
}
