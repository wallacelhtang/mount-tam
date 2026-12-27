import type { Member } from './members'

export interface HealthReport {
  checkedAt: string | null
  failures: Record<string, string>
  /** When each failing member first failed (ISO time). */
  since?: Record<string, string>
}

export interface FailedMember {
  member: Member
  reason: string
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Returns true when a member's homepage HTML appears to embed or link back to the ring. */
export function hasWebringEmbed(html: string, slug: string, ringOrigin?: string): boolean {
  const s = escapeRegExp(slug)
  const attr = (name: string, val: string) =>
    `\\b${name}\\s*=\\s*(?:"${val}"|'${val}'|${val}(?=[\\s>]))`
  const webringAttr = attr('data-webring', 'mount-tam')
  const memberAttr = attr('data-member', s)
  const widgetPatterns = [
    new RegExp(`<[^>]*${webringAttr}[^>]*${memberAttr}[^>]*>`, 'i'),
    new RegExp(`<[^>]*${memberAttr}[^>]*${webringAttr}[^>]*>`, 'i'),
  ]
  const originPattern = ringOrigin
    ? escapeRegExp(ringOrigin.replace(/\/+$/, ''))
    : 'https://[^/"\'\\s>]*(?:mount-tam|mounttam|mttam)[^/"\'\\s>]*'
  const linkPattern = new RegExp(`${originPattern}/(?:embed|next|prev)/${s}(?:[?"'#\\s>]|$)`, 'i')
  return widgetPatterns.some((re) => re.test(html)) || linkPattern.test(html)
}

const MAX_BODY_BYTES = 512 * 1024
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024
const MAX_SCRIPTS = 6
/** The HTML has no embed and some of the site's scripts could not be read. */
export const SCRIPTS_UNREAD = 'embed not in the HTML; scripts not fully read'

/** The page's own script files, for sites that add the widget with JavaScript. */
export function siteScripts(html: string, pageUrl: string): string[] {
  const urls: string[] = []
  let page: URL
  try {
    page = new URL(pageUrl)
  } catch {
    return urls
  }
  const live = html.replace(/<!--[\s\S]*?-->/g, '')
  const attr = (tag: string, name: string) => {
    const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
    return (m?.[1] ?? m?.[2] ?? m?.[3])?.replace(/&amp;/gi, '&').trim()
  }
  const baseTag = live.match(/<base\b[^>]*>/i)?.[0]
  const baseHref = baseTag && attr(baseTag, 'href')
  let base = page
  if (baseHref) {
    try {
      base = new URL(baseHref, page)
    } catch {
      // Keep the page's own address.
    }
  }
  for (const [tag] of live.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const isScript = /^<script/i.test(tag)
    if (!isScript && !/(?:^|\s)modulepreload(?:\s|$)/i.test(attr(tag, 'rel') ?? '')) continue
    const value = attr(tag, isScript ? 'src' : 'href')
    if (!value) continue
    try {
      const url = new URL(value, base)
      if (url.origin === page.origin && !urls.includes(url.href)) urls.push(url.href)
    } catch {
      // Not a usable address.
    }
  }
  return urls.slice(0, MAX_SCRIPTS)
}

/** Returns true when a script sets up the ring widget for this member. */
export function scriptHasWebringEmbed(js: string, slug: string, ringOrigin?: string): boolean {
  if (hasWebringEmbed(js, slug, ringOrigin)) return true
  const s = escapeRegExp(slug)
  const ring = ringOrigin
    ? escapeRegExp(ringOrigin.replace(/\/+$/, ''))
    : 'https://[^/"\'`\\s]*(?:mount-tam|mounttam|mttam)[^/"\'`\\s]*'
  return new RegExp(`(["'\`])${s}\\1`).test(js) && new RegExp(`["'\`]${ring}["'\`/]`, 'i').test(js)
}

async function readCappedText(res: Response, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let out = ''
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = maxBytes - total
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      total += chunk.byteLength
      out += decoder.decode(chunk, { stream: true })
      if (total >= maxBytes) {
        await reader.cancel()
        break
      }
    }
    out += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  return out
}

/** Returns a short failure reason string, or null if the member's site passes. */
export async function checkMemberHealth(
  member: Member,
  fetchFn: typeof fetch = fetch,
  ringOrigin?: string,
): Promise<string | null> {
  try {
    const res = await fetchFn(member.url, {
      redirect: 'follow',
      headers: { 'user-agent': 'mount-tam-webring-healthcheck' },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return `HTTP ${res.status}`
    const html = await readCappedText(res)
    if (hasWebringEmbed(html, member.slug, ringOrigin)) return null
    let unread = 0
    for (const src of siteScripts(html, res.url || member.url)) {
      try {
        const script = await fetchFn(src, {
          redirect: 'follow',
          headers: { 'user-agent': 'mount-tam-webring-healthcheck' },
          signal: AbortSignal.timeout(10000),
        })
        if (!script.ok) {
          unread++
          continue
        }
        const js = await readCappedText(script, MAX_SCRIPT_BYTES)
        if (scriptHasWebringEmbed(js, member.slug, ringOrigin)) return null
      } catch {
        unread++
      }
    }
    return unread ? SCRIPTS_UNREAD : 'embed missing from site'
  } catch {
    return 'site unreachable'
  }
}

/**
 * Checks a member again after a short wait when the first try fails, so one slow or dropped
 * response does not take a working site out of the ring until the next daily check.
 */
export async function checkMemberHealthWithRetries(
  member: Member,
  fetchFn: typeof fetch = fetch,
  ringOrigin?: string,
  options: { attempts?: number; waitMs?: number } = {},
): Promise<string | null> {
  const attempts = options.attempts ?? 3
  const waitMs = options.waitMs ?? 5000
  let reason: string | null = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt && waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs))
    reason = await checkMemberHealth(member, fetchFn, ringOrigin)
    if (!reason) return null
  }
  return reason
}

/** Splits members into healthy (alive) members and failed members with reasons. */
export function partitionByHealth(
  members: Member[],
  failures: Record<string, string> = {},
): { alive: Member[]; failed: FailedMember[] } {
  const alive: Member[] = []
  const failed: FailedMember[] = []
  for (const member of members) {
    const reason = Object.hasOwn(failures, member.slug) ? failures[member.slug] : undefined
    if (reason) failed.push({ member, reason })
    else alive.push(member)
  }
  return { alive, failed }
}
