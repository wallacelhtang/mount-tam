// Read side of the analytics: every number on /admin/analytics comes from one of these queries.
import { dayOf, ensureSchema } from './store'

export const RANGES = { '24h': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365, all: 0 } as const
export type Range = keyof typeof RANGES

/** What is being looked at: the ring's own pages, every member site's widget views, or one member's. */
export type Scope = { type: 'site' } | { type: 'members' } | { type: 'member'; slug: string }

export interface Filter {
  scope: Scope
  /** Only events at or after this time (ms since the epoch). */
  since: number
}

export const rangeStart = (range: Range, now = Date.now()) => (RANGES[range] ? now - RANGES[range] * 86_400_000 : 0)

function where(filter: Filter): { sql: string; params: (string | number)[] } {
  const { scope, since } = filter
  if (scope.type === 'site') return { sql: `e.kind = 'view' AND e.ts >= ?`, params: [since] }
  if (scope.type === 'members') return { sql: `e.kind = 'widget' AND e.ts >= ?`, params: [since] }
  return { sql: `e.kind = 'widget' AND e.ts >= ? AND e.member = ?`, params: [since, scope.slug] }
}

async function all<T>(db: D1Database, sql: string, params: (string | number)[] = []): Promise<T[]> {
  await ensureSchema(db)
  return (await db.prepare(sql).bind(...params).all<T>()).results
}

export interface Totals {
  views: number
  visitors: number
  visits: number
  bots: number
  /** Average visible time per view on the ring's own pages, in ms; null when nothing was measured. */
  activeMs: number | null
}

export async function totals(db: D1Database, filter: Filter): Promise<Totals> {
  const w = where(filter)
  const [counts, visits, bots, active] = await Promise.all([
    all<{ views: number; visitors: number }>(db, `SELECT COUNT(*) AS views, COUNT(DISTINCT e.visitor) AS visitors FROM events e WHERE ${w.sql}`, w.params),
    all<{ visits: number }>(
      db,
      `SELECT COUNT(*) AS visits FROM (
         SELECT e.ts, e.ref_host, e.tag, LAG(e.ts) OVER (PARTITION BY e.visitor ORDER BY e.ts) AS prev FROM events e WHERE ${w.sql}
       ) WHERE ${NEW_VISIT}`,
      w.params,
    ),
    all<{ bots: number | null }>(db, 'SELECT SUM(count) AS bots FROM bots WHERE day >= ?', [dayOf(filter.since)]),
    filter.scope.type === 'site'
      ? all<{ active: number | null }>(db, `SELECT AVG(longest) AS active FROM (SELECT MAX(active_ms) AS longest FROM events WHERE kind = 'leave' AND ts >= ? GROUP BY visitor, COALESCE(name, id))`, [filter.since])
      : Promise.resolve([{ active: null }]),
  ])
  return { views: counts[0]?.views ?? 0, visitors: counts[0]?.visitors ?? 0, visits: visits[0]?.visits ?? 0, bots: bots[0]?.bots ?? 0, activeMs: active[0]?.active ?? null }
}

/** A visit starts with a visitor's first view, after 30 idle minutes, or on arrival from another site or a tagged link. */
const NEW_VISIT = 'prev IS NULL OR ts - prev > 1800000 OR ref_host IS NOT NULL OR tag IS NOT NULL'

export interface DayRow {
  day: string
  views: number
  visitors: number
}

export async function daily(db: D1Database, filter: Filter): Promise<DayRow[]> {
  const w = where(filter)
  return all<DayRow>(db, `SELECT e.day AS day, COUNT(*) AS views, COUNT(DISTINCT e.visitor) AS visitors FROM events e WHERE ${w.sql} GROUP BY e.day ORDER BY e.day`, w.params)
}

export interface Row {
  label: string
  views: number
  visitors: number
}

// Fixed SQL expressions only: nothing a visitor or the admin types is ever placed in a query.
const DIMENSIONS = {
  source: { expr: `COALESCE(e.ref_host, 'Direct')`, extra: '' },
  tag: { expr: 'e.tag', extra: 'AND e.tag IS NOT NULL' },
  refpage: { expr: 'e.ref_url', extra: 'AND e.ref_url IS NOT NULL' },
  page: { expr: `COALESCE(e.path, 'Page not known (iframe widget)')`, extra: '' },
  member: { expr: 'e.member', extra: 'AND e.member IS NOT NULL' },
  // Pages across every member's site: the same path on two sites is two pages.
  memberpage: { expr: `e.member || COALESCE(e.path, ' (page not known)')`, extra: 'AND e.member IS NOT NULL' },
  country: { expr: `COALESCE(v.country, 'Unknown')`, extra: '' },
  city: { expr: `v.city || ', ' || COALESCE(v.country, '')`, extra: 'AND v.city IS NOT NULL' },
  device: { expr: `COALESCE(v.device, 'Unknown')`, extra: '' },
  browser: { expr: `COALESCE(v.browser, 'Unknown')`, extra: '' },
  os: { expr: `COALESCE(v.os, 'Unknown')`, extra: '' },
  language: { expr: `COALESCE(v.lang, 'Unknown')`, extra: '' },
  timezone: { expr: `COALESCE(v.tz, 'Unknown')`, extra: '' },
  width: {
    expr: `CASE WHEN v.width IS NULL THEN 'Unknown' WHEN v.width < 480 THEN 'Under 480 px' WHEN v.width < 768 THEN '480 to 767 px' WHEN v.width < 1280 THEN '768 to 1279 px' ELSE '1280 px and up' END`,
    extra: '',
  },
} as const
export type Dimension = keyof typeof DIMENSIONS

/** `by` is the count the rows are ranked on; pass 'views' where views are what is shown. */
export async function breakdown(db: D1Database, filter: Filter, dimension: Dimension, limit = 12, by: 'visitors' | 'views' = 'visitors'): Promise<Row[]> {
  const w = where(filter)
  const { expr, extra } = DIMENSIONS[dimension]
  return all<Row>(
    db,
    `SELECT ${expr} AS label, COUNT(*) AS views, COUNT(DISTINCT e.visitor) AS visitors
     FROM events e JOIN visitors v ON v.id = e.visitor WHERE ${w.sql} ${extra}
     GROUP BY label ORDER BY ${by === 'views' ? 'views DESC, visitors DESC' : 'visitors DESC, views DESC'}, label LIMIT ?`,
    [...w.params, limit],
  )
}

/** The page each visit started on; `views` counts visits. */
export async function landings(db: D1Database, filter: Filter, limit = 50): Promise<Row[]> {
  const w = where(filter)
  const page = DIMENSIONS[filter.scope.type === 'members' ? 'memberpage' : 'page'].expr
  return all<Row>(
    db,
    `SELECT label, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM (
       SELECT ${page} AS label, e.visitor AS visitor, e.ts AS ts, e.ref_host AS ref_host, e.tag AS tag,
         LAG(e.ts) OVER (PARTITION BY e.visitor ORDER BY e.ts) AS prev
       FROM events e WHERE ${w.sql}
     ) WHERE ${NEW_VISIT} GROUP BY label ORDER BY views DESC, label LIMIT ?`,
    [...w.params, limit],
  )
}

/** Things done on the ring's own pages or through the widget: 'event' rows are panel opens, 'click' rows are ring links. */
export const actionRows = (db: D1Database, kind: 'event' | 'click', since: number) =>
  all<Row>(db, `SELECT name AS label, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM events WHERE kind = ? AND ts >= ? AND name IS NOT NULL GROUP BY name ORDER BY views DESC, name LIMIT 100`, [kind, since])

export interface ReadRow {
  label: string
  views: number
  /** Views that reported how long they were open. */
  timed: number
  ms: number
  /** Timed views that stayed visible for 30 seconds or more. */
  reads: number
}

/** How long the ring's own pages were looked at, page by page. */
export const reading = (db: D1Database, since: number) =>
  all<ReadRow>(
    db,
    `SELECT p.label AS label, p.views AS views, COALESCE(t.timed, 0) AS timed, COALESCE(t.ms, 0) AS ms, COALESCE(t.reads, 0) AS reads
     FROM (SELECT COALESCE(path, '/') AS label, COUNT(*) AS views FROM events WHERE kind = 'view' AND ts >= ? GROUP BY label) p
     LEFT JOIN (
       SELECT label, COUNT(*) AS timed, SUM(longest) AS ms, SUM(CASE WHEN longest >= 30000 THEN 1 ELSE 0 END) AS reads
       FROM (
         SELECT COALESCE(MAX(l.path), '/') AS label, MAX(l.active_ms) AS longest FROM events l
         WHERE l.kind = 'leave' AND l.ts >= ?
           -- A tab opened before the period reports its time inside it; without its view it would be a read with no view.
           AND EXISTS (SELECT 1 FROM events o WHERE o.kind = 'view' AND o.visitor = l.visitor AND o.ts >= ? AND o.ts <= l.ts AND COALESCE(o.path, '/') = COALESCE(l.path, '/'))
         GROUP BY l.visitor, COALESCE(l.name, l.id)
       )
       GROUP BY label
     ) t ON t.label = p.label
     ORDER BY p.views DESC, p.label LIMIT 50`,
    [since, since, since],
  )

export interface VisitorPage {
  member: string | null
  path: string | null
  views: number
  ms: number | null
}

/** Every page one visitor opened, on the ring and on members' sites, with the time spent where it was measured. */
export async function visitorPages(db: D1Database, id: string): Promise<VisitorPage[]> {
  const [pages, times] = await Promise.all([
    all<{ member: string | null; path: string | null; views: number }>(db, `SELECT CASE WHEN kind = 'widget' THEN member END AS member, path, COUNT(*) AS views FROM events WHERE visitor = ? AND kind IN ('view', 'widget') GROUP BY 1, 2 ORDER BY views DESC LIMIT 50`, [id]),
    all<{ path: string; ms: number }>(db, `SELECT path, SUM(longest) AS ms FROM (SELECT COALESCE(MAX(path), '/') AS path, MAX(active_ms) AS longest FROM events WHERE visitor = ? AND kind = 'leave' GROUP BY COALESCE(name, id)) GROUP BY path`, [id]),
  ])
  const spent = new Map(times.map((t) => [t.path, t.ms]))
  return pages.map((p) => ({ ...p, ms: p.member === null ? (spent.get(p.path ?? '/') ?? null) : null }))
}

export const botRows = (db: D1Database, since: number) =>
  all<{ label: string; views: number }>(db, 'SELECT name AS label, SUM(count) AS views FROM bots WHERE day >= ? GROUP BY name ORDER BY views DESC, name', [dayOf(since)])

export interface Place {
  city: string | null
  country: string | null
  lat: number
  lon: number
  visitors: number
}

export async function places(db: D1Database, filter: Filter): Promise<Place[]> {
  const w = where(filter)
  return all<Place>(
    db,
    `SELECT v.city AS city, v.country AS country, AVG(v.lat) AS lat, AVG(v.lon) AS lon, COUNT(DISTINCT e.visitor) AS visitors
     FROM events e JOIN visitors v ON v.id = e.visitor WHERE ${w.sql} AND v.lat IS NOT NULL AND v.lon IS NOT NULL
     GROUP BY v.city, v.country ORDER BY visitors DESC LIMIT 300`,
    w.params,
  )
}

export interface RingRow {
  member: string
  views: number
  visitors: number
  next: number
  prev: number
  random: number
  arrivals: number
}

/** Per member: widget views on their site, clicks leaving it through the ring, and clicks arriving. */
export async function ringRows(db: D1Database, since: number): Promise<Map<string, RingRow>> {
  const [views, out, into] = await Promise.all([
    all<{ member: string; views: number; visitors: number }>(db, `SELECT member, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM events WHERE kind = 'widget' AND ts >= ? AND member IS NOT NULL GROUP BY member`, [since]),
    all<{ member: string; name: string; clicks: number }>(db, `SELECT member, name, COUNT(*) AS clicks FROM events WHERE kind = 'click' AND ts >= ? AND member IS NOT NULL GROUP BY member, name`, [since]),
    all<{ target: string; clicks: number }>(db, `SELECT target, COUNT(*) AS clicks FROM events WHERE kind = 'click' AND ts >= ? AND target IS NOT NULL GROUP BY target`, [since]),
  ])
  const rows = new Map<string, RingRow>()
  const row = (member: string) => {
    if (!rows.has(member)) rows.set(member, { member, views: 0, visitors: 0, next: 0, prev: 0, random: 0, arrivals: 0 })
    return rows.get(member)!
  }
  for (const v of views) Object.assign(row(v.member), { views: v.views, visitors: v.visitors })
  for (const o of out) if (o.name === 'next' || o.name === 'prev' || o.name === 'random') row(o.member)[o.name] = o.clicks
  for (const i of into) row(i.target).arrivals = i.clicks
  return rows
}

export interface VisitorRow {
  id: string
  ip: string | null
  label: string | null
  city: string | null
  country: string | null
  device: string | null
  browser: string | null
  os: string | null
  first_ts: number
  last_ts: number
  /** Page views in the period (widget views when a member is chosen). */
  events: number
  visits: number
}

export async function visitorRows(db: D1Database, filter: Filter, search = '', limit = 200): Promise<VisitorRow[]> {
  const w = where(filter)
  const like = `%${search.replace(/[%_]/g, '')}%`
  // Search also looks through everything the visitor did: where they came from, the pages and the members' sites.
  const matches = `AND (v.city LIKE ? OR v.country LIKE ? OR v.ip LIKE ? OR l.label LIKE ? OR v.id LIKE ?
    OR EXISTS (SELECT 1 FROM events x WHERE x.visitor = v.id AND (x.ref_host LIKE ? OR x.tag LIKE ? OR x.path LIKE ? OR x.member LIKE ?)))`
  return all<VisitorRow>(
    db,
    `SELECT v.id, v.ip, l.label, v.city, v.country, v.device, v.browser, v.os, v.first_ts, v.last_ts, COUNT(*) AS events,
       SUM(CASE WHEN ${NEW_VISIT} THEN 1 ELSE 0 END) AS visits
     FROM (SELECT e.visitor, e.ts, e.ref_host, e.tag, LAG(e.ts) OVER (PARTITION BY e.visitor ORDER BY e.ts) AS prev FROM events e WHERE ${w.sql}) e
     JOIN visitors v ON v.id = e.visitor LEFT JOIN labels l ON l.ip = v.ip
     WHERE 1 = 1 ${search ? matches : ''}
     GROUP BY v.id ORDER BY MAX(e.ts) DESC LIMIT ?`,
    [...w.params, ...(search ? Array<string>(9).fill(like) : []), limit],
  )
}

export interface VisitorDetail extends Omit<VisitorRow, 'events'> {
  region: string | null
  tz: string | null
  lang: string | null
  width: number | null
  lat: number | null
  lon: number | null
}

export interface TimelineEvent {
  ts: number
  kind: string
  member: string | null
  target: string | null
  name: string | null
  path: string | null
  ref_host: string | null
  tag: string | null
  active_ms: number | null
}

export async function visitorDetail(db: D1Database, id: string): Promise<{ visitor: VisitorDetail; events: TimelineEvent[] } | null> {
  const [visitor] = await all<VisitorDetail>(
    db,
    `SELECT v.id, v.ip, l.label, v.city, v.region, v.country, v.device, v.browser, v.os, v.first_ts, v.last_ts, v.tz, v.lang, v.width, v.lat, v.lon
     FROM visitors v LEFT JOIN labels l ON l.ip = v.ip WHERE v.id = ?`,
    [id],
  )
  if (!visitor) return null
  const events = await all<TimelineEvent>(db, 'SELECT ts, kind, member, target, name, path, ref_host, tag, active_ms FROM events WHERE visitor = ? ORDER BY ts DESC LIMIT 300', [id])
  return { visitor, events }
}

/** Attaches a friendly name to an IP address, or removes it when the name is empty. */
export async function setLabel(db: D1Database, ip: string, label: string): Promise<void> {
  await ensureSchema(db)
  const name = label.trim().slice(0, 60)
  if (name) await db.prepare('INSERT INTO labels (ip, label) VALUES (?, ?) ON CONFLICT (ip) DO UPDATE SET label = excluded.label').bind(ip, name).run()
  else await db.prepare('DELETE FROM labels WHERE ip = ?').bind(ip).run()
}

export async function eventsToday(db: D1Database, now = Date.now()): Promise<number> {
  const [row] = await all<{ events: number }>(db, 'SELECT events FROM usage WHERE day = ?', [dayOf(now)])
  return row?.events ?? 0
}

/** Direct, Search, Social or Other, from a referring host. */
export function sourceCategory(host: string): 'Direct' | 'Search' | 'Social' | 'Other' {
  if (host === 'Direct') return 'Direct'
  if (/(^|\.)(google|bing|duckduckgo|yahoo|yandex|baidu|ecosia|brave|kagi|startpage)\./.test(host)) return 'Search'
  if (/(^|\.)(x\.com|t\.co|twitter\.com|facebook\.com|instagram\.com|linkedin\.com|lnkd\.in|reddit\.com|threads\.net|bsky\.app|mastodon\.[a-z]+|youtube\.com|tiktok\.com|news\.ycombinator\.com)$/.test(host)) return 'Social'
  return 'Other'
}
