import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Fastify from 'fastify'

import changelogRoute, {
  compareChangelogEntries,
  createReleasesCache,
  extractNextLink,
  normalizeReleases,
  parseSemver,
  type GitHubRelease,
} from '../../routes/changelog.ts'
import cachedFirestore from '../../utils/cachedFirestore.ts'

describe('changelog helpers', () => {
  it('parses semver tags with or without v prefix', () => {
    assert.deepEqual(parseSemver('v1.2.4'), [1, 2, 4])
    assert.deepEqual(parseSemver('1.10.0'), [1, 10, 0])
    assert.equal(parseSemver('last_v1'), null)
    assert.equal(parseSemver('v1.2.4-beta.1'), null)
  })

  it('extracts rel="next" only from api.github.com', () => {
    assert.equal(
      extractNextLink(
        '<https://api.github.com/repositories/123/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/123/releases?per_page=100&page=3>; rel="last"'
      ),
      'https://api.github.com/repositories/123/releases?per_page=100&page=2'
    )
    assert.equal(extractNextLink('<https://evil.example/next>; rel="next"'), null)
    assert.equal(extractNextLink(null), null)
  })

  it('normalizes releases, drops drafts/prereleases/empty bodies, and sorts by semver desc', () => {
    const raw: GitHubRelease[] = [
      {
        tag_name: 'v1.1.9',
        name: 'v1.1.9',
        created_at: '2024-08-30T07:49:38Z',
        published_at: '2024-08-30T08:01:01Z',
        body: '- Nine\r\n- Items\r\n',
        html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.1.9',
      },
      {
        tag_name: 'v1.1.10',
        name: '',
        created_at: '2024-11-25T12:55:07Z',
        published_at: '2024-11-25T12:55:54Z',
        body: '  - Ten  ',
        html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.1.10',
      },
      {
        tag_name: 'v1.0.8',
        name: 'v1.0.8',
        created_at: '2023-01-11T05:50:56Z',
        published_at: '2026-12-01T15:09:10Z',
        body: '- Backfilled',
        html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.0.8',
      },
      {
        tag_name: 'v2.0.0',
        name: 'Draft',
        created_at: '2026-12-01T00:00:00Z',
        body: '- Should be skipped',
        draft: true,
      },
      {
        tag_name: 'v1.3.0',
        name: 'Pre',
        created_at: '2026-12-01T00:00:00Z',
        body: '- Should be skipped',
        prerelease: true,
      },
      {
        tag_name: 'v1.1.2',
        name: 'v1.1.2',
        created_at: '2023-07-02T06:48:42Z',
        body: '   ',
      },
    ]

    const result = normalizeReleases(raw)
    assert.deepEqual(
      result.map((r) => r.version),
      ['v1.1.10', 'v1.1.9', 'v1.0.8']
    )
    assert.equal(result[0].name, 'v1.1.10')
    assert.equal(result[0].body, '- Ten')
    assert.equal(result[1].body, '- Nine\n- Items')
    // Uses created_at (original tag date) rather than backfill published_at.
    assert.equal(result[2].date, '2023-01-11T05:50:56Z')
  })

  it('falls back to date desc for non-semver tags', () => {
    const a = { version: 'older', name: 'older', date: '2024-01-01T00:00:00Z', body: 'x', url: 'u' }
    const b = { version: 'newer', name: 'newer', date: '2025-01-01T00:00:00Z', body: 'x', url: 'u' }
    assert.ok(compareChangelogEntries(b, a) < 0)
  })
})

describe('createReleasesCache', () => {
  it('caches responses, paginates, clears on demand, and falls back to stale on GitHub errors', async () => {
    let calls = 0
    let failNext = false
    const fakeFetch = (async (url: string | URL) => {
      calls++
      if (failNext) {
        return new Response('rate limited', { status: 403, statusText: 'Forbidden' })
      }
      const href = String(url)
      if (!href.includes('page=2')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'v1.2.4',
              name: 'v1.2.4',
              created_at: '2026-12-01T14:17:42Z',
              body: '- Latest',
              html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.2.4',
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: '<https://api.github.com/repos/Poly-Haven/polyhavenassets/releases?per_page=100&page=2>; rel="next"',
            },
          }
        )
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v1.0.0',
            name: 'v1.0.0',
            created_at: '2022-08-24T16:12:49Z',
            body: 'Initial release',
            html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.0.0',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch

    const cache = createReleasesCache({
      repo: 'Poly-Haven/polyhavenassets',
      ttlMs: 60_000,
      fetchImpl: fakeFetch,
      getToken: () => undefined,
    })

    const first = await cache.get()
    assert.equal(calls, 2)
    assert.deepEqual(
      first.map((r) => r.version),
      ['v1.2.4', 'v1.0.0']
    )

    // Cache hit should not hit fetch again.
    const second = await cache.get()
    assert.equal(calls, 2)
    assert.deepEqual(second, first)

    // Clearing forces a refresh, and a GitHub error serves lastKnownGood instead of failing.
    cache.clear()
    failNext = true
    const fallback = await cache.get()
    assert.equal(calls, 3)
    assert.deepEqual(fallback, first)

    // Once GitHub recovers, next request refreshes cleanly.
    failNext = false
    const refreshed = await cache.get()
    assert.equal(calls, 5)
    assert.deepEqual(refreshed, first)
  })
})

describe('GET /changelog/blender route', () => {
  it('returns 200 with Cache-Control and flushes via cachedFirestore.clearCache()', async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response(
        JSON.stringify([
          {
            tag_name: calls === 1 ? 'v1.2.4' : 'v1.2.5',
            name: calls === 1 ? 'v1.2.4' : 'v1.2.5',
            created_at: '2026-12-01T14:17:42Z',
            body: calls === 1 ? '- First' : '- Updated',
            html_url: 'https://github.com/Poly-Haven/polyhavenassets/releases/tag/v1.2.4',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch

    try {
      const fastify = Fastify()
      fastify.register(changelogRoute, { prefix: '/changelog' })
      await fastify.ready()

      cachedFirestore.clearCache()
      const res1 = await fastify.inject({ method: 'GET', url: '/changelog/blender' })
      assert.equal(res1.statusCode, 200)
      assert.equal(res1.headers['cache-control'], 'public, max-age=43200')
      assert.equal(res1.json()[0].version, 'v1.2.4')
      assert.equal(calls, 1)

      // Cached on second hit.
      const res2 = await fastify.inject({ method: 'GET', url: '/changelog/blender' })
      assert.equal(res2.json()[0].version, 'v1.2.4')
      assert.equal(calls, 1)

      // Flushing cachedFirestore also flushes the changelog cache.
      cachedFirestore.clearCache()
      const res3 = await fastify.inject({ method: 'GET', url: '/changelog/blender' })
      assert.equal(res3.statusCode, 200)
      assert.equal(res3.json()[0].version, 'v1.2.5')
      assert.equal(calls, 2)

      await fastify.close()
    } finally {
      globalThis.fetch = origFetch
      cachedFirestore.clearCache()
    }
  })
})
