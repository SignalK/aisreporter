import { expect } from 'chai'
import { AddressBook, type Lookup } from '../src/addresses'

// A lookup that is answered by hand.
function manualLookup() {
  const asked: string[] = []
  const waiting: Array<(err: Error | null, address: string) => void> = []
  const lookup: Lookup = (host, callback) => {
    asked.push(host)
    waiting.push(callback)
  }
  return { asked, waiting, lookup }
}

const ignore = () => undefined

describe('AddressBook', () => {
  it('uses an IP address as it is, without a lookup', () => {
    const { asked, lookup } = manualLookup()
    const book = new AddressBook(['127.0.0.1'], ignore, ignore, lookup)
    expect(book.addressOf('127.0.0.1')).to.equal('127.0.0.1')
    expect(asked).to.deep.equal([])
    book.close()
  })

  it('looks a host name up once, also for two endpoints, and knows no address until then', () => {
    const { asked, waiting, lookup } = manualLookup()
    const book = new AddressBook(
      ['feed.test', 'feed.test'],
      ignore,
      ignore,
      lookup
    )
    expect(asked).to.deep.equal(['feed.test'])
    expect(book.addressOf('feed.test')).to.equal(undefined)
    waiting[0]!(null, '192.0.2.7')
    expect(book.addressOf('feed.test')).to.equal('192.0.2.7')
    expect(asked).to.have.length(1)
    book.close()
  })

  it('warns about a name it cannot look up', () => {
    const warnings: string[] = []
    const { waiting, lookup } = manualLookup()
    const book = new AddressBook(
      ['feed.test'],
      (m) => warnings.push(m),
      ignore,
      lookup
    )
    waiting[0]!(new Error('EAI_AGAIN'), '')
    expect(book.addressOf('feed.test')).to.equal(undefined)
    expect(warnings).to.deep.equal([
      'aisreporter: cannot look up feed.test: EAI_AGAIN'
    ])
    book.close()
  })

  it('ignores an answer that comes after close()', () => {
    const { waiting, lookup } = manualLookup()
    const book = new AddressBook(['feed.test'], ignore, ignore, lookup)
    book.close()
    waiting[0]!(null, '192.0.2.7')
    expect(book.addressOf('feed.test')).to.equal(undefined)
  })
})
