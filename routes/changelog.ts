import type { FastifyInstance } from 'fastify'

import cachedFirestore from '../utils/cachedFirestore.ts'

export interface GitHubRelease {
  tag_name: string
  name?: string | null
  created_at?: string | null
  published_at?: string | null
  body?: string | null
  html_url?: string | null
  draft?: boolean
  prerelease?: boolean
}

export interface ChangelogEntry {
  version: string
  name: string
  date: string
  body: string
  url: string
}

const BLENDER_REPO = 'Poly-Haven/polyhavenassets'
const CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutes, matching cachedFirestore
const FETCH_TIMEOUT_MS = 10_000
const MAX_PAGES = 5
const EDGE_MAX_AGE = 43200 // 12 hours

/** Parse a `v1.2.3` or `1.2.3` tag into numeric parts; null for non-semver tags. */
export const parseSemver = (tag: string): [number, number, number] | null => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Semver descending when both tags parse, falling back to date descending. */
export const compareChangelogEntries = (a: ChangelogEntry, b: ChangelogEntry): number => {
  const va = parseSemver(a.version)
  const vb = parseSemver(b.version)
  if (va && vb) {
    for (let i = 0; i < 3; i++) {
      if (vb[i] !== va[i]) return vb[i] - va[i]
    }
  }
  return b.date.localeCompare(a.date)
}

/** Extract `rel="next"` from a GitHub Link header, refusing any non-GitHub origin. */
export const extractNextLink = (linkHeader: string | null): string | null => {
  if (!linkHeader) return null
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim())
    if (match && match[1].startsWith('https://api.github.com/')) {
      return match[1]
    }
  }
  return null
}

/** Filter drafts/prereleases/empty bodies, normalize line endings and dates, and sort newest-first. */
export const normalizeReleases = (releases: GitHubRelease[]): ChangelogEntry[] => {
  const entries: ChangelogEntry[] = []
  for (const rel of releases) {
    if (rel.draft || rel.prerelease) continue
    const body = (rel.body ?? '').replace(/\r\n/g, '\n').trim()
    if (!body) continue
    const version = rel.tag_name?.trim()
    if (!version) continue
    // Prefer created_at over published_at: backfilled releases created from historical annotated tags
    // inherit the tag's original date in created_at while published_at is the backfill timestamp.
    const date = rel.created_at || rel.published_at || ''
    entries.push({
      version,
      name: (rel.name || '').trim() || version,
      date,
      body,
      url: rel.html_url || `https://github.com/${BLENDER_REPO}/releases/tag/${encodeURIComponent(version)}`,
    })
  }
  return entries.sort(compareChangelogEntries)
}

interface ReleasesCacheOptions {
  repo: string
  ttlMs?: number
  fetchImpl?: typeof fetch
  getToken?: () => string | undefined
}

export const createReleasesCache = ({
  repo,
  ttlMs = CACHE_TTL_MS,
  fetchImpl = (input, init) => fetch(input, init),
  getToken = () => process.env.GITHUB_TOKEN,
}: ReleasesCacheOptions) => {
  let cached: { data: ChangelogEntry[]; fetchedAt: number } | null = null
  let lastKnownGood: ChangelogEntry[] | null = null
  let inFlight: Promise<ChangelogEntry[]> | null = null
  let generation = 0

  const fetchAllFromGitHub = async (): Promise<ChangelogEntry[]> => {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Poly-Haven-API',
    }
    const token = getToken()?.trim()
    if (token) headers.Authorization = `Bearer ${token}`

    const all: GitHubRelease[] = []
    let nextUrl: string | null = `https://api.github.com/repos/${repo}/releases?per_page=100`
    for (let page = 0; page < MAX_PAGES && nextUrl; page++) {
      const res = await fetchImpl(nextUrl, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) {
        throw new Error(`GitHub API ${res.status} ${res.statusText} (${nextUrl})`)
      }
      const batch = (await res.json()) as GitHubRelease[]
      if (!Array.isArray(batch)) {
        throw new Error(`GitHub API returned non-array releases payload (${nextUrl})`)
      }
      all.push(...batch)
      nextUrl = extractNextLink(res.headers.get('link'))
    }
    return normalizeReleases(all)
  }

  const get = async (): Promise<ChangelogEntry[]> => {
    if (cached && Date.now() - cached.fetchedAt < ttlMs) {
      return cached.data
    }
    if (inFlight) return inFlight

    let promise!: Promise<ChangelogEntry[]>
    promise = (async () => {
      try {
        let gen = generation
        let entries = await fetchAllFromGitHub()

        // A /clear_cache landed while this GitHub fetch was in flight; re-fetch once so we don't
        // cache pre-release data right when an explicit purge expected freshness.
        if (gen !== generation) {
          gen = generation
          entries = await fetchAllFromGitHub()
        }

        lastKnownGood = entries
        if (gen === generation) {
          cached = { data: entries, fetchedAt: Date.now() }
        }
        return entries
      } catch (err) {
        if (lastKnownGood) {
          console.error(`[CHANGELOG ${repo}] GitHub refresh failed, serving last known good:`, err)
          return lastKnownGood
        }
        throw err
      } finally {
        if (inFlight === promise) {
          inFlight = null
        }
      }
    })()

    inFlight = promise
    return promise
  }

  const clear = () => {
    generation++
    cached = null
  }

  return { get, clear }
}

const blenderReleases = createReleasesCache({ repo: BLENDER_REPO })
// Subscribe to /clear_cache so admin's purge flow drops this cache on every API node before
// purging Cloudflare (preventing stale refill).
cachedFirestore.onClear(() => blenderReleases.clear())

export default async function (fastify: FastifyInstance) {
  fastify.get('/blender', async (req, reply) => {
    try {
      const entries = await blenderReleases.get()
      reply.header('Cache-Control', `public, max-age=${EDGE_MAX_AGE}`)
      return reply.code(200).send(entries)
    } catch (err) {
      console.error('[CHANGELOG BLENDER] Failed to load releases from GitHub:', err)
      reply.header('Cache-Control', 'no-store')
      return reply.code(503).send({
        error: '503 Service Unavailable',
        message: 'Could not load changelog right now, please retry in a moment',
      })
    }
  })
}
