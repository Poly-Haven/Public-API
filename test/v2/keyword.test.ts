import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import FuseModule from 'fuse.js'
import { FUSE_OPTIONS, KeywordRanker } from '../../utils/keywordRanker.ts'
import type { KeywordDoc } from '../../utils/keywordRanker.ts'

// KeywordRanker is a faster way to get Fuse's own answer, so Fuse is the expected value throughout. All made up
// and seeded: nothing here reads Firestore.

const Fuse = FuseModule as unknown as new (
  docs: KeywordDoc[],
  options: object
) => { search(query: string): { refIndex: number; score: number }[] }

const VOCABULARY =
  'wood wooden oak old floor planks rock rocky moss mossy brick wall concrete painted metal rusty sky sunset forest sand beach chair table lamp barn door grass leaf snow night city pier 4k a b'.split(
    ' '
  )
const ODD_TEXTS = ['', ' ', 'élan vital', '苔むした岩', 'Ünter den Linden', 'vault: Old Barn', "painter's desk", 'a  b']

let seed = 1
const random = (max: number) => {
  seed = (seed * 48271) % 2147483647
  return seed % max
}
const words = (count: number) => Array.from({ length: count }, () => VOCABULARY[random(VOCABULARY.length)])
const text = () => (random(12) ? words(1 + random(3)).join(' ') : ODD_TEXTS[random(ODD_TEXTS.length)])
const texts = (max: number) => Array.from({ length: random(max) }, text)

const docs: KeywordDoc[] = Array.from({ length: 400 }, () => ({ name: text(), tags: texts(12), categories: texts(4) }))
const fuse = new Fuse(docs, FUSE_OPTIONS)
const answers = new Map<string, { refIndex: number; score: number }[]>()
const expected = (query: string) => {
  if (!answers.has(query)) {
    answers.set(
      query,
      fuse.search(query).map(({ refIndex, score }) => ({ refIndex, score }))
    )
  }
  return answers.get(query)
}

const typo = (word: string) => word.slice(0, random(word.length + 1)) + 'x' + word.slice(random(word.length + 1))
const queries = [
  ...Array.from({ length: 150 }, () => words(1 + random(8)).join('|')),
  ...Array.from({ length: 50 }, () =>
    words(1 + random(4))
      .map(typo)
      .join('|')
  ),
  // AND, quotes, empty alternatives, upper case, non-Latin, repeats, and longer than one 32 character Bitap chunk.
  ...['old barn|oak', '"old barn"|oak', '"old barn', '|oak||', '|', ' ', 'OAK|Wood', '苔むした岩|moss', 'oak|oak|oak'],
  'woodenfloorplankspaintedmetalrustysunset|oak',
]

describe('KeywordRanker', () => {
  it("gives Fuse's results, in Fuse's order, with Fuse's scores", () => {
    const ranker = new KeywordRanker(docs)
    let matched = 0
    // Twice: the second time every word is remembered.
    for (const query of [...queries, ...queries]) {
      const results = ranker.rank(query)
      assert.deepEqual(results, expected(query), query)
      matched += results.length
    }
    assert.ok(matched > 1000, 'the queries matched too little to prove anything')
    assert.ok(ranker.stats().hits > ranker.stats().misses)
  })

  it('stays within its limits, and is still right once it has dropped words', () => {
    for (const limits of [{ maxWords: 3 }, { maxBytes: 3000 }, { maxBytes: 0 }]) {
      const ranker = new KeywordRanker(docs, limits)
      for (const query of queries) {
        assert.deepEqual(ranker.rank(query), expected(query), query)
        const { words: count, bytes } = ranker.stats()
        assert.ok(count <= (limits.maxWords ?? Infinity), `${count} words`)
        assert.ok(bytes <= (limits.maxBytes ?? Infinity), `${bytes} bytes`)
      }
      if (limits.maxBytes === 0) assert.equal(ranker.stats().bytes, 0)
    }
  })

  it('answers an empty library', () => {
    assert.deepEqual(new KeywordRanker([]).rank('oak'), [])
  })
})
