const TELEGRAM_TOKEN = /(bot)?\d{6,}:[A-Za-z0-9_-]{30,}/g
const secrets = new Set<string>()

export function registerSecret(value: string | undefined) {
  if (value && value.length >= 8) secrets.add(value)
}

export function redact(text: string): string {
  let result = text
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    result = result.replaceAll(secret, '[redacted]')
  }
  return result.replace(TELEGRAM_TOKEN, (_match, prefix = '') => `${prefix}[redacted]`)
}
