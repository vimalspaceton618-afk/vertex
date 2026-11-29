// Some OpenAI-compatible endpoints put private reasoning and serialized calls
// into delta.content. Screen reserved tags before publishing or storing text.
// Only structured tool_calls from the provider can invoke registered tools.
const privateTags = new Set([
    'think', 'thinking', 'analysis', 'reasoning', 'tool_call', 'tool_calls',
    'function_call', 'invoke', 'function', 'parameter',
]);
const tagStart = /^<(\/?)([a-z_]+)(?=[\s/>])/i;
const partialTag = /^<\/?([a-z_]*)$/i;

export function createPublicAnswer() {
    let pending = '';
    const hidden: string[] = [];

    function push(chunk: string): string {
        pending += chunk;
        let visible = '';
        while (pending.length) {
            const index = pending.indexOf('<');
            if (index < 0) {
                if (!hidden.length) visible += pending;
                pending = '';
                break;
            }
            if (!hidden.length) visible += pending.slice(0, index);
            pending = pending.slice(index);

            const match = tagStart.exec(pending);
            const partial = partialTag.exec(pending);
            if (partial && [...privateTags].some(tag => tag.startsWith(partial[1].toLowerCase()))) break;
            if (!match || !privateTags.has(match[2].toLowerCase())) {
                if (!hidden.length) visible += '<';
                pending = pending.slice(1);
                continue;
            }
            const end = pending.indexOf('>');
            if (end < 0) break;
            const tag = match[2].toLowerCase();
            if (match[1]) {
                const position = hidden.lastIndexOf(tag);
                if (position >= 0) hidden.length = position;
            } else if (pending[end - 1] !== '/') {
                hidden.push(tag);
            }
            pending = pending.slice(end + 1);
        }
        return visible;
    }

    function finish(): string {
        // A literal less-than sign at the end is safe to release. Unfinished
        // reserved tags and unclosed private blocks are discarded.
        const tail = !hidden.length && pending === '<' ? pending : '';
        pending = '';
        hidden.length = 0;
        return tail;
    }

    return { push, finish };
}
