// Analytics screens: who visits the ring and each member's site, read from the D1 database.
import type { Context, Hono } from 'hono'
import type { Child } from 'hono/jsx'
import {
  RANGES,
  actionRows,
  botRows,
  breakdown,
  daily,
  eventsToday,
  landings,
  places,
  reading,
  rangeStart,
  ringRows,
  setLabel,
  sourceCategory,
  totals,
  visitorDetail,
  visitorPages,
  visitorRows,
  type Filter,
  type Place,
  type Range,
  type Row,
  type Scope,
  type TimelineEvent,
  type VisitorPage,
} from '../analytics/queries'
import { DEFAULT_DAILY_EVENT_LIMIT } from '../analytics/store'
import type { Member } from '../members'
import type { Session } from './session'
import { Layout, Notice, when } from './ui'

type Env = { Bindings: { DB?: D1Database; ANALYTICS_DAILY_EVENT_LIMIT?: string }; Variables: { session: Session } }
type Ctx = Context<Env>

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'content', label: 'Content' },
  { id: 'sources', label: 'Sources' },
  { id: 'audience', label: 'Audience' },
  { id: 'engagement', label: 'Engagement' },
  { id: 'interactions', label: 'Interactions' },
  { id: 'ring', label: 'Ring' },
  { id: 'visitors', label: 'Visitors' },
] as const
type Tab = (typeof TABS)[number]['id']
const RANGE_LABELS: Record<Range, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days', '1y': '1 year', all: 'All time' }

interface View {
  tab: Tab
  range: Range
  scope: Scope
  q: string
}

const scopeValue = (scope: Scope) => (scope.type === 'member' ? scope.slug : scope.type === 'members' ? 'members' : '')

function href(view: View, change: Partial<View> = {}): string {
  const next = { ...view, ...change }
  const params = new URLSearchParams()
  if (next.tab !== 'overview') params.set('tab', next.tab)
  if (next.range !== '7d') params.set('range', next.range)
  if (scopeValue(next.scope)) params.set('scope', scopeValue(next.scope))
  if (next.q && next.tab === 'visitors') params.set('q', next.q)
  const query = params.toString()
  return `/admin/analytics${query ? `?${query}` : ''}`
}

const number = (n: number) => n.toLocaleString('en-US')
const iso = (ts: number) => new Date(ts).toISOString()

function duration(ms: number | null): string {
  if (ms === null) return 'No data'
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

/** Dots on a world map, sized by visitors. Longitude and latitude are plotted directly (equirectangular). */
const WorldMap = ({ spots, link }: { spots: Place[]; link?: (place: Place) => string | undefined }) => {
  const most = Math.max(1, ...spots.map((p) => p.visitors))
  return (
    <figure class="map">
      <svg viewBox="0 0 1000 420" role="img" aria-label={`World map with ${spots.length} visitor locations`}>
        <image href="/world.svg" x="0" y="0" width="1000" height="500" />
        {spots.map((p) => {
          const dot = (
            <circle cx={(((p.lon + 180) / 360) * 1000).toFixed(1)} cy={(((90 - p.lat) / 180) * 500).toFixed(1)} r={(3 + 9 * Math.sqrt(p.visitors / most)).toFixed(1)}>
              <title>{`${[p.city, p.country].filter(Boolean).join(', ') || 'Unknown place'}: ${number(p.visitors)} ${p.visitors === 1 ? 'visitor' : 'visitors'}`}</title>
            </circle>
          )
          const to = link?.(p)
          return to ? <a href={to}>{dot}</a> : dot
        })}
      </svg>
      {!spots.length && <figcaption class="muted">No located visitors in this period.</figcaption>}
    </figure>
  )
}

const FOLD = 12

/** A ranked list with a bar behind each row. Rows past the first twelve fold away under "Show all". */
const Bars = ({ title, rows, unit = 'visitors', both = false, counted = 'Views', empty = 'Nothing recorded in this period.', note }: { title: string; rows: { label: string; visitors?: number; views: number }[]; unit?: 'visitors' | 'views'; both?: boolean; counted?: string; empty?: string; note?: (label: string) => Child }) => {
  const value = (r: { visitors?: number; views: number }) => (unit === 'visitors' ? (r.visitors ?? 0) : r.views)
  const most = Math.max(1, ...rows.map(value))
  const line = (r: { label: string; visitors?: number; views: number }) => (
    <li style={`--share:${((value(r) / most) * 100).toFixed(1)}%`}>
      <span>{r.label}{note?.(r.label)}</span>
      <b>{number(value(r))}</b>
      {both && <i>{number(r.visitors ?? 0)}</i>}
    </li>
  )
  return (
    <section class="panel list">
      <h2>{title}</h2>
      {rows.length ? (
        <>
          {both && <p class="mono heads"><span>{counted}</span><span>Visitors</span></p>}
          <ol>{rows.slice(0, FOLD).map(line)}</ol>
          {rows.length > FOLD && (
            <details>
              <summary>Show all {number(rows.length)}</summary>
              <ol>{rows.slice(FOLD).map(line)}</ol>
            </details>
          )}
        </>
      ) : (
        <p class="muted">{empty}</p>
      )}
    </section>
  )
}

/** Bars over time: the wide pale bar is page views, the narrow dark bar inside it is visitors. */
const Chart = ({ days }: { days: { day: string; views: number; visitors: number }[] }) => {
  const most = Math.max(1, ...days.map((d) => d.views))
  const every = Math.max(1, Math.ceil(days.length / 6))
  return (
    <section class="panel">
      <h2>Views and visitors per day</h2>
      {days.length ? (
        <>
          <p class="legend"><span class="key views" /> Page views <span class="key people" /> Visitors <span class="tallest">Tallest bar: {number(most)}</span></p>
          <div class="chart" role="img" aria-label="Page views and visitors per day">
            {days.map((d) => (
              <span style={`--h:${((d.views / most) * 100).toFixed(1)}%;--v:${(d.views ? Math.min(1, d.visitors / d.views) * 100 : 0).toFixed(1)}%`} title={`${d.day}: ${number(d.views)} ${d.views === 1 ? 'view' : 'views'}, ${number(d.visitors)} ${d.visitors === 1 ? 'visitor' : 'visitors'}`}><i /></span>
            ))}
          </div>
          <p class="mono axis">{days.map((d, i) => <span>{i % every === 0 ? d.day.slice(5) : ''}</span>)}</p>
        </>
      ) : (
        <p class="muted">Nothing recorded in this period.</p>
      )}
    </section>
  )
}

/** Direct, Search, Social and Other, added up from referring sites. Views add up across sites; visitors would be counted once per site. */
function kinds(sources: Row[]): Row[] {
  const groups = new Map<string, Row>()
  for (const s of sources) {
    const key = sourceCategory(s.label)
    const g = groups.get(key) ?? { label: key, views: 0, visitors: 0 }
    groups.set(key, { label: key, views: g.views + s.views, visitors: g.visitors + s.visitors })
  }
  return [...groups.values()].sort((a, b) => b.views - a.views)
}

/** Across all member sites a page is its site and path together. */
const pageOf = (scope: Scope) => (scope.type === 'members' ? 'memberpage' : 'page')

const panelName = (name: string) => name.slice(6, 7).toUpperCase() + name.slice(7)

// Builds a link with a tag on the end (?ref=linkedin-bio). Visits that arrive through it show under "Tagged links".
const TAG_SCRIPT = `(function(){var f=document.getElementById('tagmaker');if(!f)return;var o=f.querySelector('output'),b=f.querySelector('button');function link(){var t=f.tag.value.trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,60);return t?'https://mount-tam.com/?ref='+t+f.panel.value:''}function show(){var l=link();o.textContent=l||'Type a tag to make a link.';b.disabled=!l}f.addEventListener('input',show);f.addEventListener('submit',function(e){e.preventDefault();var l=link();if(!l||!navigator.clipboard)return;navigator.clipboard.writeText(l).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Copy link'},1500)})});show()})()`

const TagLinkMaker = () => (
  <form class="panel" id="tagmaker">
    <h2>Make a tagged link</h2>
    <div class="fields">
      <label><span class="label">Opens on</span>
        <select name="panel">
          <option value="">Home</option><option value="#about">About</option><option value="#members">Members</option><option value="#wander">Wander</option><option value="#join">Join</option>
        </select>
      </label>
      <label><span class="label">Tag: where you'll share it</span><input name="tag" maxlength={60} placeholder="linkedin-bio" autocomplete="off" /></label>
    </div>
    <output class="slug" aria-live="polite" />
    <button class="button small" type="submit" disabled>Copy link</button>
    <script dangerouslySetInnerHTML={{ __html: TAG_SCRIPT }} />
  </form>
)

const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
const CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', second: '2-digit' })

/** Splits a newest-first timeline into Pacific days, keeping the order. */
function byDay(events: TimelineEvent[]): [string, TimelineEvent[]][] {
  const days = new Map<string, TimelineEvent[]>()
  for (const e of events) {
    const day = DAY.format(e.ts)
    days.set(day, [...(days.get(day) ?? []), e])
  }
  return [...days]
}

function describe(e: TimelineEvent, names: Map<string, string>): string {
  const member = (slug: string | null) => (slug ? (names.get(slug) ?? slug) : 'the ring')
  if (e.kind === 'view') return `Viewed mount-tam.com${e.path ?? '/'}`
  if (e.kind === 'leave') return `Left after ${duration(e.active_ms)} on the page`
  if (e.kind === 'widget') return `Viewed ${member(e.member)}'s site${e.path ? ` (${e.path})` : ''}${e.name === 'iframe' ? ', iframe widget' : ''}`
  if (e.kind === 'click') return `Clicked ${e.name ?? 'a ring link'} from ${member(e.member)} to ${member(e.target)}`
  return e.name?.startsWith('panel:') ? `Opened the ${e.name.slice(6)} panel` : (e.name ?? 'Event')
}

export function registerAnalytics(admin: Hono<any>, { members }: { members: Member[] }) {
  const app = admin as Hono<Env>
  const names = new Map(members.map((m) => [m.slug, m.name]))

  const off = (c: Ctx) =>
    c.html(
      <Layout title="Analytics" session={c.get('session')} current="analytics">
        <Notice kind="warn">Analytics is off: this deployment has no database attached. The README explains how the deploy creates it.</Notice>
      </Layout>,
    )

  const unreachable = (c: Ctx, error: unknown) => {
    console.error('admin: analytics query failed', error)
    return c.html(
      <Layout title="Analytics" session={c.get('session')} current="analytics">
        <Notice kind="error">The analytics database did not answer. It may be over its daily limit, which resets at midnight UTC. The ring itself is not affected.</Notice>
      </Layout>,
      503,
    )
  }

  function viewOf(c: Ctx): View {
    const tab = c.req.query('tab')
    const range = c.req.query('range') ?? ''
    const scope = c.req.query('scope') ?? ''
    return {
      tab: TABS.some((t) => t.id === tab) ? (tab as Tab) : 'overview',
      range: Object.hasOwn(RANGES, range) ? (range as Range) : '7d',
      scope: scope === 'members' ? { type: 'members' } : names.has(scope) ? { type: 'member', slug: scope } : { type: 'site' },
      q: (c.req.query('q') ?? '').trim().slice(0, 80),
    }
  }

  app.get('/analytics', async (c) => {
    const db = c.env.DB
    if (!db) return off(c)
    const view = viewOf(c)
    const filter: Filter = { scope: view.scope, since: rangeStart(view.range) }
    const limit = Number(c.env.ANALYTICS_DAILY_EVENT_LIMIT) || DEFAULT_DAILY_EVENT_LIMIT
    const onSite = view.scope.type === 'site'
    const what = view.scope.type === 'member' ? `${names.get(view.scope.slug)}'s site` : onSite ? 'mount-tam.com' : 'all member sites'

    let body: Child
    let used: number
    try {
      used = await eventsToday(db)
      if (view.tab === 'overview') {
        const [sum, days, spots, pages, sources, countries] = await Promise.all([totals(db, filter), daily(db, filter), places(db, filter), breakdown(db, filter, pageOf(view.scope), 6, 'views'), breakdown(db, filter, 'source', 500), breakdown(db, filter, 'country', 6)])
        body = (
          <>
            <div class="cards tight">
              <div class="card"><span class="label">Visitors</span><b>{number(sum.visitors)}</b><span class="sub">different people</span></div>
              <div class="card"><span class="label">Visits</span><b>{number(sum.visits)}</b><span class="sub">separate sittings</span></div>
              <div class="card"><span class="label">Page views</span><b>{number(sum.views)}</b><span class="sub">on {what}</span></div>
              {onSite && <div class="card"><span class="label">Time per view</span><b class="small">{duration(sum.activeMs)}</b><span class="sub">tab visible</span></div>}
              <div class="card"><span class="label">Bots</span><b>{number(sum.bots)}</b><span class="sub">requests, whole ring, not counted above</span></div>
            </div>
            <Chart days={days} />
            <section class="panel"><h2>Where visitors are</h2><WorldMap spots={spots} /></section>
            <div class="grid three">
              <Bars title={onSite ? 'Top pages' : 'Top pages on member sites'} rows={pages} unit="views" />
              <Bars title="Top sources" rows={kinds(sources)} unit="views" />
              <Bars title="Top countries" rows={countries} />
            </div>
          </>
        )
      } else if (view.tab === 'sources') {
        const [sources, tags, bots, refPages, landed] = await Promise.all([breakdown(db, filter, 'source', 500), breakdown(db, filter, 'tag', 100, 'views'), botRows(db, filter.since), breakdown(db, filter, 'refpage', 100, 'views'), landings(db, filter)])
        body = (
          <div class="grid">
            {/* Views add up across sites; visitors would be counted once per site they came from. */}
            <Bars title="Kind of source, by views" rows={kinds(sources)} unit="views" />
            <Bars title="Referring sites" rows={sources.filter((r) => r.label !== 'Direct').sort((a, b) => b.views - a.views)} both unit="views" empty="Nobody arrived from another site in this period." />
            <Bars title="Referring pages" rows={refPages} both unit="views" empty="No site shared the exact page its link was on. Many only share their name." />
            <Bars title="Landing pages" rows={landed} both unit="views" counted="Visits" />
            <Bars title="Tagged links (?ref= or ?utm_source=)" rows={tags} both unit="views" empty="Nobody arrived by a tagged link in this period. Make one below." />
            <Bars title="Bots, whole ring" rows={bots} unit="views" />
            <TagLinkMaker />
          </div>
        )
      } else if (view.tab === 'content') {
        const memberScope: Scope = view.scope.type === 'member' ? view.scope : { type: 'members' }
        const [panels, sitePages, memberPages, byMember] = await Promise.all([
          actionRows(db, 'event', filter.since),
          breakdown(db, { scope: { type: 'site' }, since: filter.since }, 'page', 100, 'views'),
          breakdown(db, { scope: memberScope, since: filter.since }, pageOf(memberScope), 100, 'views'),
          breakdown(db, { scope: { type: 'members' }, since: filter.since }, 'member', 500, 'views'),
        ])
        body = (
          <div class="grid">
            <Bars title="Panels opened on mount-tam.com" rows={panels.filter((r) => r.label.startsWith('panel:')).map((r) => ({ ...r, label: panelName(r.label) }))} both unit="views" counted="Opens" empty="Nobody switched panel in this period." />
            <Bars title="Pages on mount-tam.com" rows={sitePages} both unit="views" />
            <Bars title="Member sites, by widget views" rows={byMember.map((r) => ({ ...r, label: names.get(r.label) ?? r.label }))} both unit="views" empty="No member's widget was seen in this period." />
            <Bars title={view.scope.type === 'member' ? `Pages on ${names.get(view.scope.slug)}'s site` : 'Pages on member sites'} rows={memberPages} both unit="views" empty="No member page showed the widget in this period." />
          </div>
        )
      } else if (view.tab === 'engagement') {
        const rows = (await reading(db, filter.since)).filter((r) => r.timed > 0)
        const share = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : 'No data')
        body = rows.length ? (
          <>
            <p>Every open is a view. A read is a view that stayed on screen for 30 seconds or more. Time only counts while the tab is the one being looked at. This tab always covers mount-tam.com; member sites do not report time.</p>
            <div class="scroll">
              <table>
                <thead><tr><th>Page</th><th>Views</th><th>Reads</th><th>Read rate</th><th>Average time</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr><td><b>{r.label}</b></td><td>{number(r.views)}</td><td>{number(r.reads)}</td><td>{share(r.reads, r.timed)}</td><td>{duration(r.ms / r.timed)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p class="muted">No page has reported how long it was open in this period yet.</p>
        )
      } else if (view.tab === 'interactions') {
        const [events, clicks] = await Promise.all([actionRows(db, 'event', filter.since), actionRows(db, 'click', filter.since)])
        const clickNames: Record<string, string> = { next: 'Next member', prev: 'Previous member', random: 'Random member' }
        body = (
          <>
            <p>What people did on mount-tam.com and with the widget on members' sites. This tab always covers the whole ring.</p>
            <div class="grid">
              <Bars title="Panels opened" rows={events.filter((r) => r.label.startsWith('panel:')).map((r) => ({ ...r, label: panelName(r.label) }))} both unit="views" counted="Times" empty="Nobody switched panel in this period." />
              <Bars title="Ring links clicked" rows={clicks.map((r) => ({ ...r, label: clickNames[r.label] ?? r.label }))} both unit="views" counted="Times" empty="Nobody clicked a ring link in this period." />
              <Bars title="Other events" rows={events.filter((r) => !r.label.startsWith('panel:'))} both unit="views" counted="Times" empty="No other events in this period." />
            </div>
          </>
        )
      } else if (view.tab === 'audience') {
        const [spots, countries, cities, devices, browsers, systems, widths, languages, zones] = await Promise.all([
          places(db, filter),
          ...(['country', 'city', 'device', 'browser', 'os', 'width', 'language', 'timezone'] as const).map((d) => breakdown(db, filter, d)),
        ] as [Promise<Place[]>, ...Promise<Row[]>[]])
        body = (
          <>
            <section class="panel"><h2>Where visitors are</h2><WorldMap spots={spots} /></section>
            <div class="grid">
              <Bars title="Countries" rows={countries} />
              <Bars title="Cities" rows={cities} />
              <Bars title="Devices" rows={devices} />
              <Bars title="Browsers" rows={browsers} />
              <Bars title="Operating systems" rows={systems} />
              <Bars title="Screen width" rows={widths} />
              <Bars title="Languages" rows={languages} />
              <Bars title="Time zones" rows={zones} />
            </div>
          </>
        )
      } else if (view.tab === 'ring') {
        const rows = await ringRows(db, filter.since)
        const listed = [...new Set([...members.map((m) => m.slug), ...rows.keys()])]
          .map((slug) => rows.get(slug) ?? { member: slug, views: 0, visitors: 0, next: 0, prev: 0, random: 0, arrivals: 0 })
          .sort((a, b) => b.views - a.views || a.member.localeCompare(b.member))
        body = (
          <>
            <p>Widget views are pages on a member's site that showed the widget. Clicks out left that member through the ring; arrivals were sent to them by the ring. This tab always covers every member.</p>
            <div class="scroll">
              <table>
                <thead><tr><th>Member</th><th>Widget views</th><th>Visitors</th><th>Next</th><th>Previous</th><th>Random</th><th>Arrivals</th><th /></tr></thead>
                <tbody>
                  {listed.map((r) => (
                    <tr>
                      <td><b>{names.get(r.member) ?? r.member}</b><span class="slug">{r.member}</span></td>
                      <td>{number(r.views)}</td><td>{number(r.visitors)}</td><td>{number(r.next)}</td><td>{number(r.prev)}</td><td>{number(r.random)}</td><td>{number(r.arrivals)}</td>
                      <td>{names.has(r.member) && <a href={href(view, { tab: 'overview', scope: { type: 'member', slug: r.member } })}>Map and details</a>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      } else {
        const [rows, spots] = await Promise.all([visitorRows(db, filter, view.q), places(db, filter)])
        body = (
          <>
            <section class="panel">
              <h2>Where visitors are</h2>
              <WorldMap spots={spots} link={(p) => (p.city ? href(view, { q: p.city }) : undefined)} />
              <p class="muted">One dot per city. Click a dot to list the visitors from there.</p>
            </section>
            <form class="search" method="get" action="/admin/analytics">
              <input type="hidden" name="tab" value="visitors" />
              <input type="hidden" name="range" value={view.range} />
              <input type="hidden" name="scope" value={scopeValue(view.scope)} />
              <input name="q" value={view.q} placeholder="IP address, label, city, country, referrer, page or member" aria-label="Search visitors" />
              <button class="button small" type="submit">Search</button>
            </form>
            <div class="scroll">
              <table>
                <thead><tr><th>Visitor</th><th>Place</th><th>Device</th><th>Visits</th><th>Views</th><th>First seen</th><th>Last seen</th></tr></thead>
                <tbody>
                  {rows.map((v) => (
                    <tr>
                      <td><a href={`/admin/analytics/visitors/${v.id}`}><b>{v.label ?? v.ip ?? v.id}</b></a>{v.label && <span class="slug">{v.ip}</span>}</td>
                      <td>{[v.city, v.country].filter(Boolean).join(', ') || 'Unknown'}</td>
                      <td>{[v.device, v.browser, v.os].filter(Boolean).join(' · ')}</td>
                      <td>{number(v.visits)}</td>
                      <td>{number(v.events)}</td>
                      <td>{when(iso(v.first_ts))}</td>
                      <td>{when(iso(v.last_ts))}</td>
                    </tr>
                  ))}
                  {!rows.length && <tr><td colspan={7} class="muted">No visitors match.</td></tr>}
                </tbody>
              </table>
            </div>
            {view.q && <p><a href={href(view, { q: '' })}>Clear search</a></p>}
            {rows.length === 200 && <p class="muted">Showing the 200 most recent.</p>}
          </>
        )
      }
    } catch (error) {
      return unreachable(c, error)
    }

    return c.html(
      <Layout title="Analytics" session={c.get('session')} current="analytics">
        {used >= limit ? (
          <Notice kind="warn">Recording is paused until midnight Pacific: today's limit of {number(limit)} events was reached.</Notice>
        ) : used >= limit * 0.7 ? (
          <Notice kind="info">{number(used)} of today's {number(limit)} events are used. Recording pauses at the limit.</Notice>
        ) : null}
        <div class="filters">
          <nav class="tabs" aria-label="Analytics sections">
            {TABS.map((t) => <a href={href(view, { tab: t.id })} aria-current={t.id === view.tab ? 'page' : undefined}>{t.label}</a>)}
          </nav>
          <nav class="tabs" aria-label="Period">
            {(Object.keys(RANGES) as Range[]).map((r) => <a href={href(view, { range: r })} aria-current={r === view.range ? 'page' : undefined}>{RANGE_LABELS[r]}</a>)}
          </nav>
          <form method="get" action="/admin/analytics">
            {view.tab !== 'overview' && <input type="hidden" name="tab" value={view.tab} />}
            <input type="hidden" name="range" value={view.range} />
            <label class="pick">
              <span class="label">Showing</span>
              <select name="scope">
                <option value="" selected={onSite}>mount-tam.com</option>
                <option value="members" selected={view.scope.type === 'members'}>All member sites</option>
                {members.map((m) => <option value={m.slug} selected={view.scope.type === 'member' && view.scope.slug === m.slug}>{m.name}</option>)}
              </select>
            </label>
            <button class="button small ghost" type="submit">Show</button>
          </form>
        </div>
        {body}
        <p class="muted foot">Days are Pacific Time. Ad blockers hide some visits, so treat counts as a minimum. Your own visits while signed in are not recorded.</p>
      </Layout>,
    )
  })

  app.get('/analytics/visitors/:id', async (c) => {
    const db = c.env.DB
    if (!db) return off(c)
    const session = c.get('session')
    let found: Awaited<ReturnType<typeof visitorDetail>>
    let pages: VisitorPage[] = []
    try {
      found = await visitorDetail(db, c.req.param('id'))
      if (found) pages = await visitorPages(db, found.visitor.id)
    } catch (error) {
      return unreachable(c, error)
    }
    if (!found) {
      return c.html(<Layout title="Visitor" session={session} current="analytics"><Notice kind="error">No such visitor.</Notice><p><a href="/admin/analytics?tab=visitors">Back to visitors</a></p></Layout>, 404)
    }
    const { visitor: v, events } = found
    const spot: Place[] = v.lat !== null && v.lon !== null ? [{ city: v.city, country: v.country, lat: v.lat, lon: v.lon, visitors: 1 }] : []
    return c.html(
      <Layout title={v.label ?? 'Visitor'} session={session} current="analytics">
        <p><a href="/admin/analytics?tab=visitors">Back to visitors</a></p>
        {c.req.query('done') && <Notice kind="ok">Label saved.</Notice>}
        <dl class="facts">
          <div><dt>IP address</dt><dd>{v.ip ?? 'Unknown'}</dd></div>
          <div><dt>Place</dt><dd>{[v.city, v.region, v.country].filter(Boolean).join(', ') || 'Unknown'}</dd></div>
          <div><dt>Device</dt><dd>{[v.device, v.browser, v.os].filter(Boolean).join(' · ') || 'Unknown'}</dd></div>
          <div><dt>Screen width</dt><dd>{v.width ? `${v.width} px` : 'Unknown'}</dd></div>
          <div><dt>Language</dt><dd>{v.lang ?? 'Unknown'}</dd></div>
          <div><dt>Time zone</dt><dd>{v.tz ?? 'Unknown'}</dd></div>
          <div><dt>First seen</dt><dd>{when(iso(v.first_ts))}</dd></div>
          <div><dt>Last seen</dt><dd>{when(iso(v.last_ts))}</dd></div>
          <div><dt>Page views</dt><dd>{number(pages.reduce((sum, p) => sum + p.views, 0))}</dd></div>
          <div><dt>Visitor id</dt><dd>{v.id}</dd></div>
        </dl>
        {v.ip && (
          <form class="panel" method="post" action="/admin/analytics/label">
            <input type="hidden" name="csrf" value={session.csrf} />
            <input type="hidden" name="ip" value={v.ip} />
            <input type="hidden" name="visitor" value={v.id} />
            <label><span class="label">Label for this IP address</span><input name="label" value={v.label ?? ''} maxlength={60} placeholder="e.g. Mack's laptop; leave empty to remove" autocomplete="off" /></label>
            <button class="button small" type="submit">Save label</button>
          </form>
        )}
        <section class="panel"><h2>Location</h2><WorldMap spots={spot} /></section>
        <h2>Pages they opened</h2>
        <div class="scroll">
          <table>
            <thead><tr><th>Page</th><th>Views</th><th>Time</th></tr></thead>
            <tbody>
              {pages.map((p) => (
                <tr>
                  <td><b>{p.member ? `${names.get(p.member) ?? p.member}'s site` : 'mount-tam.com'}</b><span class="slug">{p.path ?? 'page not known'}</span></td>
                  <td>{number(p.views)}</td>
                  <td>{p.ms ? duration(p.ms) : 'No data'}</td>
                </tr>
              ))}
              {!pages.length && <tr><td colspan={3} class="muted">No page views kept for this visitor.</td></tr>}
            </tbody>
          </table>
        </div>
        <h2>Everything they did</h2>
        {byDay(events).map(([day, list]) => (
          <section>
            <h3 class="mono day">{day}</h3>
            <ol class="runs timeline">
              {list.map((e) => (
                <li>
                  <span class="mono">{CLOCK.format(e.ts)}</span>
                  <span>{describe(e, names)}</span>
                  {(e.ref_host || e.tag) && <span class="muted">{[e.ref_host && `from ${e.ref_host}`, e.tag && `tag ${e.tag}`].filter(Boolean).join(' · ')}</span>}
                </li>
              ))}
            </ol>
          </section>
        ))}
        {!events.length && <p class="muted">No events kept for this visitor.</p>}
        {events.length === 300 && <p class="muted">Showing the 300 most recent events.</p>}
      </Layout>,
    )
  })

  app.post('/analytics/label', async (c) => {
    const db = c.env.DB
    if (!db) return off(c)
    const form = await c.req.parseBody()
    const ip = typeof form.ip === 'string' ? form.ip.trim().slice(0, 64) : ''
    const visitor = typeof form.visitor === 'string' && /^[a-f0-9]{1,64}$/.test(form.visitor) ? form.visitor : ''
    if (!ip) return c.redirect('/admin/analytics?tab=visitors', 303)
    try {
      await setLabel(db, ip, typeof form.label === 'string' ? form.label : '')
    } catch (error) {
      return unreachable(c, error)
    }
    return c.redirect(visitor ? `/admin/analytics/visitors/${visitor}?done=1` : '/admin/analytics?tab=visitors', 303)
  })
}
