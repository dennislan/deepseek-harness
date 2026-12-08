import { describe, expect, it } from 'vitest'
import { createReasoningSplitter } from '../src/reasoning.ts'

describe('createReasoningSplitter', () => {
  it('splits a single chunk at the terminator', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    expect(splitter.push('17 * 23 = 391</think>**391**')).toEqual([
      { kind: 'reasoning', text: '17 * 23 = 391' },
      { kind: 'text', text: '**391**' },
    ])
    expect(splitter.flush()).toEqual([])
  })

  it('classifies every chunk as text unless inline splitting is enabled', () => {
    const splitter = createReasoningSplitter()
    expect(splitter.push('plain answer')).toEqual([{ kind: 'text', text: 'plain answer' }])
    expect(splitter.push('</think>still text')).toEqual([{ kind: 'text', text: '</think>still text' }])
    expect(splitter.flush()).toEqual([])
  })

  it('holds back a partial terminator until it can be classified', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    // Everything that cannot still become a terminator is released at once;
    // only the trailing partial terminator is withheld.
    expect(splitter.push('thinking</')).toEqual([{ kind: 'reasoning', text: 'thinking' }])
    // The withheld `</` plus this chunk complete the terminator, which is
    // consumed; nothing precedes it that was not already released.
    expect(splitter.push('think>answer')).toEqual([{ kind: 'text', text: 'answer' }])
  })

  it('releases held-back text as reasoning when it never completes a terminator', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    expect(splitter.push('a <')).toEqual([{ kind: 'reasoning', text: 'a ' }])
    expect(splitter.push(' b')).toEqual([{ kind: 'reasoning', text: '< b' }])
  })

  it('treats everything after the terminator as text', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    splitter.push('r</think>a')
    expect(splitter.push('b')).toEqual([{ kind: 'text', text: 'b' }])
  })

  it('emits no empty span when the terminator is the whole chunk', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    expect(splitter.push('</think>')).toEqual([])
    expect(splitter.push('x')).toEqual([{ kind: 'text', text: 'x' }])
  })

  it('withholds only a trailing terminator prefix and flushes it at end of stream', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    expect(splitter.push('reasoning</')).toEqual([{ kind: 'reasoning', text: 'reasoning' }])
    expect(splitter.flush()).toEqual([{ kind: 'reasoning', text: '</' }])
    expect(splitter.flush()).toEqual([])
  })

  it('stops withholding once the answer has begun', () => {
    const splitter = createReasoningSplitter({ splitInline: true })
    // After the terminator the stream can never return to reasoning, so no
    // trailing text needs withholding and nothing is left to flush.
    expect(splitter.push('r</think>a</')).toEqual([
      { kind: 'reasoning', text: 'r' },
      { kind: 'text', text: 'a</' },
    ])
    expect(splitter.flush()).toEqual([])
  })
})
