/** Text, path and session-coordinate helpers shared by more than one module. */

const PRIVATE_TAG = /<private>[\s\S]*?<\/private>/gi;
/** Host-injected reminders are never user content; they must not become a title. */
const HOST_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
/** Ordered specific-first so `sk-ant-` beats `sk-` and `<redacted .../>` is never re-matched. */
const SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<redacted type=\'private_key_pem\'/>'],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '<redacted type=\'github_pat\'/>'],
  [/\bglpat-[A-Za-z0-9_\-]{20,}\b/g, '<redacted type=\'gitlab_token\'/>'],
  [/\bsk-ant-[A-Za-z0-9_\-]{20,}\b/g, '<redacted type=\'anthropic_key\'/>'],
  [/\bsk-[A-Za-z0-9_\-]{20,}\b/g, '<redacted type=\'openai_key\'/>'],
  // Check AWS keys after prefixed vendor tokens so `-AKIA` mid-token cannot truncate the outer match.
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted type=\'aws_access_key\'/>'],
  [/\bAIza[0-9A-Za-z_\-]{35}\b/g, '<redacted type=\'google_api_key\'/>'],
  [/\bxox[baprs]-[0-9A-Za-z\-]{10,}\b/g, '<redacted type=\'slack_token\'/>'],
  [/\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g, '<redacted type=\'jwt\'/>'],
  [/\b(Bearer\s+)[A-Za-z0-9._\-+/=]{20,}/g, '$1<redacted type=\'bearer_token\'/>'],
  [
    /((?:API_KEY|SECRET_KEY|SECRET_ACCESS_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD|PRIVATE_KEY)\s*[:=]\s*['"]?)(?!\.{0,2}\/)([A-Za-z0-9_\-/.+=]{16,})(['"]?)/gi,
    '$1<redacted type=\'secret_assignment\'/>$3',
  ],
];

let redactEnabled = true;

/** Toggle automatic secret redaction performed by `clean`. */
export function setRedactEnabled(enabled: boolean): void {
  redactEnabled = enabled;
}

/** Replace high-confidence secret patterns in-place while preserving surrounding context. */
export function redact(text: string): string {
  if (text === '') return '';
  let result = text;
  for (const [pattern, replacement] of SECRET_RULES) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/** Strip `<private>` bodies and host reminders, redact secrets when enabled, then collapse whitespace. */
export function clean(text: unknown): string {
  const stripped = String(text ?? '')
    .replace(PRIVATE_TAG, '[private]')
    .replace(HOST_REMINDER, ' ');
  const safe = redactEnabled ? redact(stripped) : stripped;
  return safe.replace(/\s+/gu, ' ').trim();
}

export function clamp(text: unknown, max: number): string {
  const value = String(text ?? '');
  if (max <= 0) return '';
  if (value.length <= max) return value;
  let end = max - 1;
  const slice = value.slice(0, end);
  // Never leave a half-cut `<redacted .../>` tag in the output.
  const openTag = slice.lastIndexOf('<redacted');
  if (openTag !== -1 && slice.indexOf('/>', openTag) === -1) {
    end = openTag;
  }
  return end <= 0 ? '…' : `${value.slice(0, end)}…`;
}

interface TextBlock {
  type: string;
  text?: string;
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as TextBlock[])
    .filter((block) => block !== null && typeof block === 'object' && (block.type === 'text' || block.type === 'reasoning'))
    .map((block) => String(block.text ?? ''))
    .join('\n');
}

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function pickPath(args: Record<string, unknown>): string {
  for (const key of ['file_path', 'path', 'filePath', 'target']) {
    const candidate = args[key];
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return '';
}

export function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).pop() ?? value;
}

export function projectOf(session: { readonly header?: { readonly cwd?: string } } | undefined): {
  cwd: string;
  project: string;
} {
  const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : '';
  return { cwd, project: cwd === '' ? '' : basename(cwd) };
}

export function isoDate(value: unknown, endOfDay: boolean): number | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.getTime() + (endOfDay ? 86_399_999 : 0);
}

export function stamp(epoch: number): string {
  const date = new Date(epoch);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

