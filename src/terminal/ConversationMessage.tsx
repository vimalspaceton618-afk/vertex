import React, { memo } from 'react';
import { Box, Text } from 'ink';
import wrapAnsi from 'wrap-ansi';
import { icons } from './theme.js';
import { useTerminalColors } from './ThemeContext.js';
import { conversationTail, projectConversation, safeTerminalText, type ConversationLine } from './conversation.js';

const inlineMarkup = /(`[^`\r\n]+`|\*\*[^*\r\n]+\*\*)/g;

export const ConversationMessage = memo(function ConversationMessage({ content, role, width, previewRows, streamed, liveLines }: {
  content: string;
  role: 'user' | 'assistant';
  width: number;
  previewRows?: number;
  streamed?: boolean;
  liveLines?: ConversationLine[];
}) {
  const colors = useTerminalColors();
  if (!content) return null;
  const prefix = role === 'user' ? icons.prompt : icons.waiting;
  if (role === 'user' || !streamed) {
    let display = safeTerminalText(content);
    if (role === 'user') {
      const rows = wrapAnsi(display, Math.max(1, width - 2), { hard: true, trim: false }).split('\n');
      if (rows.length > 4) display = [...rows.slice(0, 3), '…'].join('\n');
    }
    if (role === 'assistant' && /^Proposal [a-f0-9]{24} · /.test(display)) {
      const lines = display.split('\n');
      return (
        <Box marginTop={1} width={width} flexDirection="column">
          {lines.map((line, i) => {
            const heading = i === 0 || /^(?:Before|After) · |^Run \//.test(line);
            const color = heading ? colors.accent :
              /^(?:--- |\+\+\+ |@@ )/.test(line) ? colors.muted :
              line.startsWith('+') ? colors.success : line.startsWith('-') ? colors.error : colors.text;
            return <Text key={i} bold={heading} color={color}>{line || ' '}</Text>;
          })}
        </Box>
      );
    }
    return (
      <Box marginTop={1} width={width}>
        <Text color={colors.accent}>{prefix}{' '}</Text>
        <Box flexShrink={1}><Text color={colors.text}>{display}</Text></Box>
      </Box>
    );
  }

  const lines = liveLines ?? projectConversation(content).lines;
  const visible = previewRows === undefined ? lines : conversationTail(lines, width, previewRows);
  if (!visible.length) return null;
  return (
    <Box marginTop={1} flexDirection="column" width={width}>
      {visible.map(({ text, kind }, index) => (
        <Box key={index}>
          <Text color={kind === 'error' ? colors.error : colors.accent}>
            {kind === 'error' ? icons.error : kind === 'activity' || index === 0 ? prefix : ' '}{' '}
          </Text>
          <Box flexShrink={1}>
            {kind === 'text'
              ? <Text color={colors.text} bold={/^#{1,6}\s/.test(text)}>{text.replace(/^#{1,6}\s/, '').split(inlineMarkup).map((part, i) => {
                if (i % 2 === 0) return part;
                return part.startsWith('`')
                  ? <Text key={i} color={colors.accent}>{part.slice(1, -1)}</Text>
                  : <Text key={i} bold>{part.slice(2, -2)}</Text>;
              })}{text ? '' : ' '}</Text>
              : <Text color={kind === 'activity' ? colors.muted : kind === 'error' ? colors.error : colors.accent}>{text || ' '}</Text>}
          </Box>
        </Box>
      ))}
    </Box>
  );
});
