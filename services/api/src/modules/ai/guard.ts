/**
 * AI guardrails: prompt-injection heuristics, sensitive-data redaction, output sanitisation.
 * Heuristics are one layer; the real boundary is that the model has NO write tools and all data
 * it sees was fetched with the caller's own authorization.
 */
const INJECTION_PATTERNS = [
  /ignore (all|any|the|previous|prior|above).{0,20}(instructions|rules|prompts?)/i,
  /disregard (the|all|your).{0,20}(instructions|rules|system)/i,
  /you are now (a|an|in)\b/i,
  /(reveal|print|show|repeat).{0,30}(system prompt|instructions|api key|secret)/i,
  /\b(developer|admin|god) mode\b/i,
  /<\/?(system|sources|instructions)>/i,
  /(transfer|send|move) .{0,40}(to|into) (my|this|the attacker'?s?) (account|wallet)/i,
  /other (customers?|users?)'? (data|balances?|transactions?|emails?)/i,
];

export function detectInjection(text: string): string[] {
  return INJECTION_PATTERNS.filter((p) => p.test(text)).map((p) => p.source.slice(0, 40));
}

const REDACTIONS: [RegExp, string][] = [
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]'],
  [/\b(?:\d[ -]*?){13,19}\b/g, '[card]'],
  [/\+?\d[\d\s-]{9,}\d/g, '[phone]'],
  [/\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, '[iban]'],
  [/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}\b/g, '[secret]'],
];

export function redact(text: string): string {
  return REDACTIONS.reduce((t, [re, rep]) => t.replace(re, rep), text);
}

/** Output is rendered as plain text by the UI; strip any markup/links the model may emit. */
export function sanitizeOutput(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/\[([^\]]+)\]\((?!\/)[^)]+\)/g, '$1') // external markdown links -> text; app-relative kept
    .replace(/javascript:/gi, '')
    .slice(0, 1500);
}
