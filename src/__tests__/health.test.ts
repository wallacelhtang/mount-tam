import { describe, expect, it } from 'vitest'
import { checkMemberHealth, checkMemberHealthWithRetries, hasWebringEmbed, partitionByHealth, scriptHasWebringEmbed, siteScripts } from '../health'
import type { Member } from '../members'

const jane: Member = { slug: 'jane-doe', name: 'Jane Doe', url: 'https://jane.com' }

describe('hasWebringEmbed', () => {
  it('detects script widget with matching slug, iframe embed, and direct ring links', () => {
    expect(hasWebringEmbed('<div data-webring="mount-tam" data-member="jane-doe"></div>', 'jane-doe')).toBe(true)
    expect(hasWebringEmbed('<div data-member="jane-doe" data-webring="mount-tam"></div>', 'jane-doe')).toBe(true)
    expect(hasWebringEmbed('<div data-webring=mount-tam data-member=jane-doe></div>', 'jane-doe')).toBe(true)
    expect(hasWebringEmbed('<iframe src="https://mount-tam.workers.dev/embed/jane-doe?text_color=%23fff"></iframe>', 'jane-doe')).toBe(true)
    expect(hasWebringEmbed('<a href="https://mount-tam.workers.dev/next/jane-doe">next</a>', 'jane-doe')).toBe(true)
    expect(hasWebringEmbed('<a href="https://ring.example/prev/jane-doe">prev</a>', 'jane-doe', 'https://ring.example')).toBe(true)
  })

  it('rejects broken widgets, wrong slugs, and unrelated hosts', () => {
    expect(hasWebringEmbed('<html><body>Hello world</body></html>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<div data-webring="mount-tam" data-member="your-slug"></div>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<div data-webring=mount-tam data-member=jane-doe/>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<div data-webring="mount-tam"></div>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<iframe src="https://mount-tam.workers.dev/embed/other-person"></iframe>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<iframe src="https://example.com/embed/jane-doe"></iframe>', 'jane-doe')).toBe(false)
    expect(hasWebringEmbed('<a href="https://example.com/next/jane-doe">next</a>', 'jane-doe')).toBe(false)
  })
})

describe('checkMemberHealth', () => {
  it('returns null when site is 200 and embeds the widget', async () => {
    const mockFetch = async () => new Response('<iframe src="https://mount-tam.workers.dev/embed/jane-doe"></iframe>', { status: 200 })
    expect(await checkMemberHealth(jane, mockFetch as unknown as typeof fetch)).toBeNull()
  })

  it('reports missing embed, HTTP errors, and unreachable sites', async () => {
    const noEmbed = async () => new Response('<html>hi</html>', { status: 200 })
    expect(await checkMemberHealth(jane, noEmbed as unknown as typeof fetch)).toBe('embed missing from site')

    const notFound = async () => new Response('nope', { status: 404 })
    expect(await checkMemberHealth(jane, notFound as unknown as typeof fetch)).toBe('HTTP 404')

    const offline = async () => {
      throw new Error('ECONNREFUSED')
    }
    expect(await checkMemberHealth(jane, offline as unknown as typeof fetch)).toBe('site unreachable')
  })

  it('caps buffered response size to avoid unbounded memory use', async () => {
    let chunksRead = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead++
        controller.enqueue(new Uint8Array(128 * 1024).fill(65))
      },
    })
    const oversized = async () => new Response(stream, { status: 200 })
    expect(await checkMemberHealth(jane, oversized as unknown as typeof fetch)).toBe('embed missing from site')
    expect(chunksRead).toBeLessThanOrEqual(5)
  })
})

describe('sites that add the widget with JavaScript', () => {
  const shell =
    '<html><head><script type="module" src="/assets/main.js"></script>' +
    '<link rel="modulepreload" href="/assets/index.js"><link rel="stylesheet" href="/a.css">' +
    '<script src="https://cdn.example/lib.js"></script></head><body><div id="root"></div></body></html>'
  const bundle = 'const U="https://mount-tam.com",C="jane-doe";s.src=`${U}/embed.js`;'

  it("lists the page's own scripts only", () => {
    expect(siteScripts(shell, 'https://jane.example/')).toEqual([
      'https://jane.example/assets/main.js',
      'https://jane.example/assets/index.js',
    ])
  })

  it('finds the ring and the member in a script', () => {
    expect(scriptHasWebringEmbed(bundle, 'jane-doe')).toBe(true)
    expect(scriptHasWebringEmbed(bundle, 'john-doe')).toBe(false)
    expect(scriptHasWebringEmbed('const C="jane-doe"', 'jane-doe')).toBe(false)
    expect(scriptHasWebringEmbed(bundle, 'jane-doe', 'https://ring.example')).toBe(false)
    expect(scriptHasWebringEmbed('e("div",{"data-webring":"mount-tam","data-member":"jane-doe"})', 'jane-doe')).toBe(false)
    expect(scriptHasWebringEmbed('x="<div data-webring=\'mount-tam\' data-member=\'jane-doe\'></div>"', 'jane-doe')).toBe(true)
  })

  it('skips commented-out tags and data-src, and follows <base> and &amp;', () => {
    const html =
      '<base href="/app/"><!-- <script src="/old.js"></script> -->' +
      '<script data-src="/lazy.js" src="main.js?a=1&amp;b=2"></script>' +
      '<link rel="preload modulepreload" href="chunk.js">'
    expect(siteScripts(html, 'https://jane.example/')).toEqual([
      'https://jane.example/app/main.js?a=1&b=2',
      'https://jane.example/app/chunk.js',
    ])
  })

  it('says so when scripts were left unread', async () => {
    const { fetchFn } = site({ '/assets/main.js': 'boot()' })
    expect(await checkMemberHealth(jane, fetchFn)).toBe('embed not in the HTML; scripts not fully read')
  })

  const site = (scripts: Record<string, string>) => {
    const asked: string[] = []
    const fetchFn = async (url: string) => {
      asked.push(url)
      if (url === jane.url) return new Response(shell, { status: 200 })
      const body = scripts[new URL(url).pathname]
      return body === undefined ? new Response('no', { status: 404 }) : new Response(body, { status: 200 })
    }
    return { asked, fetchFn: fetchFn as unknown as typeof fetch }
  }

  it('passes when a script on the site sets up the widget', async () => {
    const { asked, fetchFn } = site({ '/assets/main.js': 'boot()', '/assets/index.js': bundle })
    expect(await checkMemberHealth(jane, fetchFn)).toBeNull()
    expect(asked.some((u) => u.startsWith('https://cdn.example'))).toBe(false)
  })

  it('still fails when no script mentions the ring', async () => {
    const { fetchFn } = site({ '/assets/main.js': 'boot()', '/assets/index.js': 'more()' })
    expect(await checkMemberHealth(jane, fetchFn)).toBe('embed missing from site')
  })
})

describe('checkMemberHealthWithRetries', () => {
  const member: Member = { slug: 'jane', name: 'Jane', url: 'https://jane.com' }
  const good = () => new Response('<a href="https://mount-tam.com/next/jane">next</a>')

  it('passes a site that fails once and then answers', async () => {
    let calls = 0
    const flaky = (async () => {
      if (calls++ === 0) throw new Error('timeout')
      return good()
    }) as unknown as typeof fetch
    expect(await checkMemberHealthWithRetries(member, flaky, undefined, { waitMs: 0 })).toBeNull()
    expect(calls).toBe(2)
  })

  it('reports the last reason when every try fails, and does not retry a passing site', async () => {
    let calls = 0
    const down = (async () => {
      calls++
      return new Response('', { status: 503 })
    }) as unknown as typeof fetch
    expect(await checkMemberHealthWithRetries(member, down, undefined, { waitMs: 0 })).toBe('HTTP 503')
    expect(calls).toBe(3)

    calls = 0
    const up = (async () => {
      calls++
      return good()
    }) as unknown as typeof fetch
    expect(await checkMemberHealthWithRetries(member, up, undefined, { waitMs: 0 })).toBeNull()
    expect(calls).toBe(1)
  })
})

describe('partitionByHealth', () => {
  it('splits alive and failed members and ignores inherited Object properties', () => {
    const john: Member = { slug: 'john-doe', name: 'John Doe', url: 'https://john.com' }
    const ctor: Member = { slug: 'constructor', name: 'Ctor', url: 'https://ctor.com' }
    const { alive, failed } = partitionByHealth([jane, john, ctor], { 'john-doe': 'embed missing from site' })
    expect(alive.map((m) => m.slug)).toEqual(['jane-doe', 'constructor'])
    expect(failed).toEqual([{ member: john, reason: 'embed missing from site' }])
  })
})
