import { expect } from 'chai'
import { receivedSentence } from '../src/sentences'
import { withChecksum } from './helpers/nmea'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AisEncode } = require('ggencoder')

describe('received NMEA 0183 AIS sentences', () => {
  const classA = new AisEncode({
    aistype: 1,
    repeat: 0,
    mmsi: '227006760',
    lat: -22.3,
    lon: 166.4,
    sog: 9.7,
    cog: 12,
    hdg: 511,
    navstatus: 0
  }).nmea as string
  // The two sentences of a type 5 message of MMSI 369190000.
  const staticVoyage = [
    '!AIVDM,2,1,3,B,55P5TL01VIaAL@7WKO@mBplU@<PDhh000000001S;AJ::4A80?4i@E53,0*3E',
    '!AIVDM,2,2,3,B,1@0000000000000,2*55'
  ]

  it('reads the MMSI of a position report and marks it as one', () => {
    expect(receivedSentence(classA)).to.deep.equal({
      nmea: classA,
      mmsi: '227006760',
      position: true
    })
  })

  it('reads a static report as no position', () => {
    const partA = new AisEncode({
      aistype: 24,
      repeat: 0,
      part: 0,
      mmsi: '503123456',
      shipname: 'MOIN'
    }).nmea as string
    expect(receivedSentence(partA)).to.deep.equal({
      nmea: partA,
      mmsi: '503123456',
      position: false
    })
  })

  it('keeps the leading zeros of an MMSI', () => {
    const base = new AisEncode({
      aistype: 1,
      repeat: 0,
      mmsi: '002275100',
      lat: 50,
      lon: 1,
      sog: 0,
      cog: 0,
      hdg: 511,
      navstatus: 0
    }).nmea as string
    expect(receivedSentence(base)?.mmsi).to.equal('002275100')
  })

  it('passes the sentence on without its tag block, with the time it gives', () => {
    expect(
      receivedSentence(`\\s:rcv1,c:1700000000*5A\\${classA}`)
    ).to.deep.equal({
      nmea: classA,
      receivedAt: 1700000000000,
      mmsi: '227006760',
      position: true
    })
    expect(
      receivedSentence(`\\c:1700000000123*5A\\${classA}`)?.receivedAt
    ).to.equal(1700000000123)
  })

  it('passes on only the sentence up to its checksum', () => {
    expect(receivedSentence(`${classA} trailing text`)?.nmea).to.equal(classA)
  })

  it('reads the MMSI of a message in several sentences from the first, and ties them together', () => {
    expect(receivedSentence(staticVoyage[0]!)).to.deep.equal({
      nmea: staticVoyage[0],
      fragment: { number: 1, count: 2, group: '!AIVDM,3,B' },
      mmsi: '369190000',
      position: false
    })
    expect(receivedSentence(staticVoyage[1]!)).to.deep.equal({
      nmea: staticVoyage[1],
      fragment: { number: 2, count: 2, group: '!AIVDM,3,B' }
    })
  })

  it('passes on a payload it cannot read without reading it', () => {
    const short = withChecksum('AIVDM,1,1,,A,13HOI,0')
    expect(receivedSentence(short)).to.deep.equal({ nmea: short })
    const odd = withChecksum('AIVDM,1,1,,A,13HOI:X01Q;qf01k?FH0N?wp0000,0')
    expect(receivedSentence(odd)).to.deep.equal({ nmea: odd })
  })

  it('marks the first sentence of a position report in several as a position', () => {
    // A type 21 aid to navigation with a name extension.
    const first =
      '!AIVDM,2,1,5,B,E1mg=5J1T4W0h97aRh6ba84<h2d;W:Te=eLvH50```q,0*46'
    expect(receivedSentence(first)).to.include({ position: true })
  })

  it('takes any talker, but leaves out a damaged sentence, the own vessel and other sentences', () => {
    const body = classA.slice(1, classA.indexOf('*'))
    const base = withChecksum(body.replace('AIVDM', 'BSVDM'))
    expect(receivedSentence(base)?.mmsi).to.equal('227006760')
    expect(receivedSentence(classA.replace(/\*..$/, '*00'))).to.equal(undefined)
    expect(receivedSentence(body.replace('AIVDM', '!AIVDM'))).to.equal(
      undefined
    )
    expect(receivedSentence(withChecksum(body.replace('VDM', 'VDO')))).to.equal(
      undefined
    )
    expect(
      receivedSentence(
        '$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A'
      )
    ).to.equal(undefined)
  })
})
