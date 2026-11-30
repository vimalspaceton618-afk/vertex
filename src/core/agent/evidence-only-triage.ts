export const evidenceTriageCommand = /^\/triage(?=\s|$)/i;

const triageHeading = /^(?:#{1,6}[ \t]+)?(?:security agent test[ \t]*[—–:-][ \t]*)?(?:read[- ]only incident triage|evidence[- ]only (?:incident )?triage)\b/i;

export function isEvidenceOnlyTriage(input: string): boolean {
    const request = input.trimStart();
    if (evidenceTriageCommand.test(request)) return true;
    const heading = request.replace(/^(?:```|~~~)[^\r\n]*\r?\n/, '').trimStart().split(/\r?\n/, 1)[0];
    return triageHeading.test(heading);
}
