export const DEFAULT_ONE_SKILLS_URL = 'http://10.100.5.21:7788'

export type SkillMarketProvider = 'skills.sh' | 'one-skills'

/**
 * Normalize the configured One Skills base URL.
 *
 * Blank means the source is disabled. Anything that is not a plain http(s) URL without
 * credentials, query or hash is rejected (returns ''), so a typo cannot silently become a
 * different server. A trailing slash is stripped because callers append `/api/...` paths.
 */
export function normalizeOneSkillsUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  if (url.username !== '' || url.password !== '') return ''
  if (url.search !== '' || url.hash !== '') return ''
  const pathname = url.pathname.replace(/\/+$/u, '')
  return `${url.origin}${pathname}`
}

export function oneSkillsUrlIsValid(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return value.trim() === '' || normalizeOneSkillsUrl(value) !== ''
}
