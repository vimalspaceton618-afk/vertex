import React from 'react';
import { Box, Text, useAnimation } from 'ink';
import { basename } from 'node:path';
import type { LiveProgress } from './terminal/conversation.js';
import { icons, motion } from './terminal/theme.js';
import { useTerminalColors } from './terminal/ThemeContext.js';
import { WelcomePet } from './terminal/VertexPet.js';
import { stripVTControlCharacters } from 'node:util';
import { inspectInstallation } from './installation.js';
import { APP_VERSION_LABEL } from './version.js';

export function getTerminalLayoutWidth(columns: number | undefined): number {
  return typeof columns === 'number' && Number.isFinite(columns) && columns >= 1 ? Math.floor(columns) : 80;
}

function terminalMetadata(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

export function VertexHeader({ width, short, model, cwd, avatar }: {
  width: number;
  short: boolean;
  model?: string;
  cwd: string;
  avatar: boolean;
}) {
  const colors = useTerminalColors();
  const installation = React.useMemo(() => inspectInstallation(cwd), [cwd]);
  return (
    <Box width={width} alignItems="center" marginBottom={short ? 0 : 1}>
      {avatar && <Box marginRight={2}><WelcomePet /></Box>}
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text color={colors.text} wrap="truncate-end">
          <Text bold>Welcome to VERTEX</Text><Text color={colors.muted}> {APP_VERSION_LABEL}</Text>
        </Text>
        {width >= 30 && !short && <Text color={colors.muted} wrap="truncate-end">{model ? terminalMetadata(model) : 'Model not configured'}</Text>}
        {width >= 30 && !short && <Text color={colors.muted} wrap="truncate-middle">{terminalMetadata(cwd)}</Text>}
        {installation.hint && <Text color={colors.warning}>{installation.hint}</Text>}
      </Box>
    </Box>
  );
}

export function TerminalStatus({ width, short, approval, running, mode, queued }: {
  width: number;
  short: boolean;
  approval: boolean;
  running: boolean;
  mode: string;
  queued: number;
}) {
  const colors = useTerminalColors();
  if (approval) return <Text color={colors.warning} wrap="truncate-end">Approval required · {mode}</Text>;
  const queue = queued ? ` · ${queued} queued` : '';
  const hint = running
    ? (width < 50 + queue.length ? 'Esc to interrupt' : 'Esc to interrupt · Enter queues') + queue
    : width < 50 ? 'Enter send' : 'Enter send · / commands · ? help';
  if (short || width < 40) {
    return <Text color={colors.muted} wrap="truncate-end">{hint} · {mode}</Text>;
  }
  return (
    <Box width={width} justifyContent="space-between" paddingX={1}>
      <Box flexShrink={1} marginRight={1}>
        {width > hint.length + mode.length + 9 && (
          <Text color={colors.muted} wrap="truncate-end">{terminalMetadata(basename(process.cwd()))} </Text>
        )}
        <Box flexShrink={0}><Text color={colors.accent}>({mode})</Text></Box>
      </Box>
      <Box flexShrink={0}>
        <Text color={colors.muted}>{hint}</Text>
      </Box>
    </Box>
  );
}

export type TaskLifecycleStatus = 'starting' | 'running' | 'completed' | 'failed' | 'cancelled';

const bloom = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

function ActivityGlyph() {
  const colors = useTerminalColors();
  const { frame } = useAnimation({ interval: 100, isActive: motion });
  const index = frame % bloom.length;
  return (
    <Text color={index === 5 ? colors.warning : colors.accent} aria-hidden>
      {motion ? bloom[index] : icons.waiting}
    </Text>
  );
}

function RetryLabel({ seconds }: { seconds: number }) {
  const { time } = useAnimation({ interval: 1000, isActive: motion });
  const remaining = seconds - Math.floor(time / 1000);
  if (!motion) return <Text>Rate limited · waiting to retry</Text>;
  return <Text>{remaining > 0 ? `Rate limited · retry in ${remaining}s` : 'Retrying'}</Text>;
}

export function AgentStatusMonitor({ status, progress, width }: {
  status: TaskLifecycleStatus;
  progress?: LiveProgress;
  width: number;
}) {
  const colors = useTerminalColors();
  const active = status === 'starting' || status === 'running';
  const { time } = useAnimation({ interval: 1000, isActive: active && motion });
  if (!active) {
    return <Text color={status === 'failed' ? colors.error : colors.warning}>
      {status === 'failed' ? icons.error + ' Failed' : icons.waiting + ' Interrupted'}
    </Text>;
  }
  const seconds = Math.floor(time / 1000);
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const retry = progress && 'retrySeconds' in progress;
  return (
    <Text wrap="truncate-end" color={retry ? colors.warning : colors.accent}>
      <ActivityGlyph />{' '}
      {retry
        ? <RetryLabel key={progress.line} seconds={progress.retrySeconds} />
        : progress?.label ?? (status === 'starting' ? 'Starting' : 'Thinking')}
      {motion ? '…' : ''}
      {motion && width >= 44 && <Text color={colors.muted}> ({elapsed})</Text>}
    </Text>
  );
}

export interface ToolExecutionCardProps {
  toolName: string;
  command: string;
  status: 'running' | 'success' | 'error';
}

export const ToolExecutionCard: React.FC<ToolExecutionCardProps> = ({
  toolName,
  command,
  status
}) => {
  const colors = useTerminalColors();
  return (
    <Box
      borderStyle="single"
      borderColor={colors.border}
      paddingX={1}
      paddingY={0}
      flexDirection="column"
      marginY={1}
    >
      <Box justifyContent="space-between">
        <Text color={colors.accent} bold>{toolName}</Text>
        {status === 'running' && <Text color={colors.warning}><ActivityGlyph /> Running</Text>}
        {status === 'success' && <Text color={colors.success}>✔ Passed</Text>}
        {status === 'error' && <Text color={colors.error}>✖ Failed</Text>}
      </Box>
      <Box paddingLeft={2} marginTop={1}>
        <Text color={colors.muted}>&gt; {command}</Text>
      </Box>
    </Box>
  );
};

export type Severity = 'CRITICAL' | 'MEDIUM' | 'LOW';

export interface Finding {
  severity: Severity;
  category: string;
  detail: string;
}

export const AuditFindingsTable: React.FC<{ findings: Finding[] }> = ({ findings }) => {
  const colors = useTerminalColors();
  const getSeverityColor = (sev: Severity) => {
    switch (sev) {
      case 'CRITICAL': return colors.error;
      case 'MEDIUM': return colors.warning;
      case 'LOW': return colors.accent;
      default: return colors.text;
    }
  };

  if (!findings || findings.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" marginY={1}>
      <Text bold underline>Security Audit Findings</Text>
      
      {/* Table Header */}
      <Box marginY={1} borderBottom borderColor={colors.border}>
        <Box width="15%"><Text color={colors.muted}>SEVERITY</Text></Box>
        <Box width="25%"><Text color={colors.muted}>CATEGORY</Text></Box>
        <Box width="60%"><Text color={colors.muted}>DETAIL</Text></Box>
      </Box>

      {/* Table Rows */}
      {findings.map((finding, idx) => (
        <Box key={idx} marginBottom={1}>
          <Box width="15%">
            <Text color={getSeverityColor(finding.severity)} bold>
              {finding.severity}
            </Text>
          </Box>
          <Box width="25%">
            <Text>{finding.category}</Text>
          </Box>
          <Box width="60%">
            <Text color={colors.muted}>{finding.detail}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  );
};

export function formatApprovalAction(command: string): string {
  return command.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, character =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

export function PermissionPrompt({ command, pending, selection }: {
  command: string;
  pending: number;
  selection: boolean | null;
}) {
  const colors = useTerminalColors();

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={colors.warning} bold>Permission required{pending > 1 ? ` · ${pending} pending` : ''}</Text>
      <Box flexDirection="column" paddingLeft={2}>
        {command.split('\n').map((line, index) => (
          <Text key={index}>{formatApprovalAction(line) || ' '}</Text>
        ))}
      </Box>
      <Text color={selection === true ? colors.accent : colors.text}>
        {selection === true ? icons.prompt : ' '} 1. Allow once (Y)
      </Text>
      <Text color={selection === false ? colors.accent : colors.text}>
        {selection === false ? icons.prompt : ' '} 2. Deny (N)
      </Text>
      <Text color={colors.muted}>Select, then Enter. Esc denies.</Text>
    </Box>
  );
}
