import FuseModule from 'fuse.js'

/**
 * Ranks assets for a Fuse extended query exactly as `new Fuse(docs, FUSE_OPTIONS).search(query)` does, without
 * doing the same work over and over. test/v2/keyword.test.ts holds the two to the same order and scores.
 *
 * Fuse fuzzy-matches every word against every category, tag and name of every asset, on the only thread, which
 * took 40-60ms PER WORD on the nodes. On 2027-01-01 about 5 long searches a second were enough to stop both of
 * them from answering anything, /ping included, and Cloudflare marked them down.
 *
 * Two things make that avoidable. The library has ~36k such texts but only ~5k different ones, as assets share
 * tags. And Fuse scores a text on its own, by the first word in the query that matches it. So each word is matched
 * once against the distinct texts, the few that match are remembered, and a query only combines those.
 */

export interface KeywordDoc {
  name: string
  tags: string[]
  categories: string[]
}

// fuse.js 6 ships ES-style typings (`export default`) on a CommonJS build, so under Node ESM the default import
// is the class itself while TypeScript sees a module object with a `default`. Describing the slice used here
// avoids a cast per call. (Kept on 6.x: 7.x scores differently and reordered /search results.)
interface FuseText {
  /** The text. */
  v: string
  /** Its field-length norm. */
  n: number
}
interface FuseRecord {
  /** Position of the doc in the list given to Fuse. */
  i: number
  /** Its texts by key index. */
  $: Record<number, FuseText | FuseText[] | undefined>
}
interface KeywordFuse {
  search(pattern: string): { refIndex: number; score: number }[]
  getIndex(): { keys: unknown[]; records: FuseRecord[] }
}
const Fuse = FuseModule as unknown as new (docs: KeywordDoc[] | string[], options: object) => KeywordFuse

const MATCH_OPTIONS = { includeScore: true, useExtendedSearch: true, threshold: 0.2 }
export const FUSE_OPTIONS = { ...MATCH_OPTIONS, keys: ['categories', 'tags', 'name'] }

/** The texts one word matches, and how well (0 is perfect). */
interface WordMatches {
  texts: Int32Array
  scores: Float64Array
}

// The nodes have 1GB. A day's searches use about 9k different words, 5k of them take about 4MB, and the byte limit
// is for very short words, which can match thousands of texts each.
const MAX_WORDS = 5000
const MAX_BYTES = 10 * 1024 * 1024
/** Rough cost of an entry besides its numbers: the key, two array objects and the Map slot. */
const ENTRY_OVERHEAD = 400

const sizeOf = ({ texts, scores }: WordMatches) => texts.byteLength + scores.byteLength + ENTRY_OVERHEAD

export class KeywordRanker {
  private words = new Map<string, WordMatches>()
  private bytes = 0
  private hits = 0
  private misses = 0
  private maxWords: number
  private maxBytes: number

  private textFuse: KeywordFuse
  /** Doc d's texts are entries starts[d] to starts[d + 1] of docTexts, in the order Fuse multiplies their scores. */
  private starts: Int32Array
  private docTexts: Int32Array
  private norms: Float64Array
  private docIndexes: Int32Array
  /** Best score per text for the query being ranked, -1 for no match. Reused, as ranking never yields. */
  private textScores: Float64Array

  constructor(docs: KeywordDoc[], { maxWords = MAX_WORDS, maxBytes = MAX_BYTES } = {}) {
    this.maxWords = maxWords
    this.maxBytes = maxBytes

    // Fuse's own index, so that which texts count, their order and their norms are its decisions and not a copy.
    const { keys, records } = new Fuse(docs, FUSE_OPTIONS).getIndex()
    const ids = new Map<string, number>()
    const starts = [0]
    const docTexts: number[] = []
    const norms: number[] = []
    for (const record of records) {
      keys.forEach((_, key) => {
        for (const { v, n } of [record.$[key] ?? []].flat()) {
          let id = ids.get(v)
          if (id === undefined) {
            id = ids.size
            ids.set(v, id)
          }
          docTexts.push(id)
          norms.push(n)
        }
      })
      starts.push(docTexts.length)
    }

    this.starts = Int32Array.from(starts)
    this.docTexts = Int32Array.from(docTexts)
    this.norms = Float64Array.from(norms)
    this.docIndexes = Int32Array.from(records, (record) => record.i)
    this.textScores = new Float64Array(ids.size)
    // Without norms and sorting, the score of a hit is the raw score that Fuse would go on to weigh per asset.
    this.textFuse = new Fuse([...ids.keys()], { ...MATCH_OPTIONS, ignoreFieldNorm: true, shouldSort: false })
  }

  private match(word: string): WordMatches {
    const known = this.words.get(word)
    if (known) {
      this.hits++
      // Re-inserting moves it to the end of the Map's order, so the first entry is always the least recently used.
      this.words.delete(word)
      this.words.set(word, known)
      return known
    }
    this.misses++

    const found = this.textFuse.search(word)
    const matches = {
      texts: Int32Array.from(found, (hit) => hit.refIndex),
      scores: Float64Array.from(found, (hit) => hit.score),
    }
    this.words.set(word, matches)
    this.bytes += sizeOf(matches)
    for (const [oldest, { texts, scores }] of this.words) {
      if (this.words.size <= this.maxWords && this.bytes <= this.maxBytes) break
      this.words.delete(oldest)
      this.bytes -= sizeOf({ texts, scores })
    }
    return matches
  }

  /** `query` is in Fuse's extended syntax. Best first, with Fuse's score (lower is better). */
  rank(query: string): { refIndex: number; score: number }[] {
    const { starts, docTexts, norms, docIndexes, textScores } = this
    textScores.fill(-1)
    // "|" is OR. Each alternative goes to Fuse whole, so quotes and spaces (AND) inside it mean what they always did.
    for (const word of query.toLowerCase().split('|')) {
      if (!word.trim()) continue
      const { texts, scores } = this.match(word.trim())
      for (let i = 0; i < texts.length; i++) {
        // The first word that matches a text decides its score, not the best one.
        if (textScores[texts[i]] < 0) textScores[texts[i]] = scores[i]
      }
    }

    const results: { refIndex: number; score: number }[] = []
    for (let d = 0; d < docIndexes.length; d++) {
      let score = 1
      let matched = false
      for (let i = starts[d]; i < starts[d + 1]; i++) {
        const textScore = textScores[docTexts[i]]
        if (textScore < 0) continue
        matched = true
        score *= Math.pow(textScore || Number.EPSILON, norms[i])
      }
      if (matched) results.push({ refIndex: docIndexes[d], score })
    }
    return results.sort((a, b) => a.score - b.score || a.refIndex - b.refIndex)
  }

  stats() {
    return { words: this.words.size, bytes: this.bytes, hits: this.hits, misses: this.misses }
  }
}
