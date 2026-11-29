import { expect } from 'chai'
import {
  fromConnection,
  fragment,
  positionReport,
  readTarget,
  rotField,
  staticReport
} from '../src/othervessels'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AisDecode, AisEncode } = require('ggencoder')

function decode(sentences: string[]) {
  const session = {}
  let decoded: any
  for (const sentence of sentences) {
    decoded = new AisDecode(sentence, session)
  }
  return decoded
}

const NOW = '2026-11-29T06:00:00.000Z'

function classA() {
  return {
    mmsi: '227006760',
    name: 'Ever Given',
    communication: { callsignVhf: 'H3RC' },
    registrations: { imo: 'IMO 9811000' },
    sensors: {
      ais: {
        class: { value: 'A' },
        fromBow: { value: 50 },
        fromCenter: { value: 5 }
      }
    },
    design: {
      length: { value: { overall: 400 } },
      beam: { value: 58 },
      draft: { value: { current: 14.5 } },
      aisShipType: { value: { id: 70, name: 'Cargo' } }
    },
    navigation: {
      position: {
        value: { latitude: -22.25, longitude: 166.45 },
        $source: 'n2k.43',
        pgn: 129038,
        timestamp: NOW
      },
      speedOverGround: { value: 5 },
      courseOverGroundTrue: { value: Math.PI / 2 },
      headingTrue: { value: Math.PI },
      rateOfTurn: { value: -0.01 },
      state: { value: 'moored' },
      destination: {
        commonName: { value: 'Noumea' },
        eta: { value: '2026-12-01T08:30:00.000Z' }
      }
    }
  }
}

describe('other vessels: reading targets', () => {
  it('reads a class A vessel with its position, source and timestamp', () => {
    const target = readTarget(classA(), undefined)
    expect(target).to.include({
      mmsi: '227006760',
      kind: 'A',
      latitude: -22.25,
      longitude: 166.45,
      source: 'n2k.43',
      timestamp: Date.parse(NOW)
    })
  })

  it('skips a vessel without AIS class, MMSI or position', () => {
    const noClass = classA() as any
    delete noClass.sensors
    expect(readTarget(noClass, undefined)).to.equal(undefined)
    expect(readTarget({ ...classA(), mmsi: '1234' }, undefined)).to.equal(
      undefined
    )
    const noPosition = classA() as any
    noPosition.navigation.position.value = null
    expect(readTarget(noPosition, undefined)).to.equal(undefined)
  })

  it('reads only a position that came in as an AIS message', () => {
    for (const [pgn, sentence] of [
      [129039, undefined],
      [129040, undefined],
      [undefined, 'VDM']
    ] as const) {
      const vessel = classA() as any
      vessel.navigation.position.pgn = pgn
      vessel.navigation.position.sentence = sentence
      expect(readTarget(vessel, undefined)).to.not.equal(undefined)
    }
    for (const [pgn, sentence] of [
      [undefined, undefined],
      [129025, undefined],
      [undefined, 'VDO'],
      [undefined, 'RMC']
    ] as const) {
      const vessel = classA() as any
      vessel.navigation.position.pgn = pgn
      vessel.navigation.position.sentence = sentence
      expect(readTarget(vessel, undefined)).to.equal(undefined)
    }
  })

  it('skips a target a plugin brought from the internet', () => {
    const vessel = classA() as any
    vessel.navigation.position = {
      value: { latitude: -22.25, longitude: 166.45 },
      $source: 'signalk-p2p.XX',
      timestamp: NOW
    }
    expect(readTarget(vessel, undefined)).to.equal(undefined)
  })

  it('keeps the position the receiver heard when a plugin set a newer one', () => {
    const vessel = classA() as any
    const heard = '2026-11-29T05:59:30.000Z'
    // The leaf keeps the earlier source's PGN when the plugin's update
    // carries none, as Signal K stores it.
    vessel.navigation.position = {
      value: { latitude: -22.4, longitude: 166.6 },
      $source: 'signalk-p2p.XX',
      timestamp: NOW,
      pgn: 129038,
      values: {
        'signalk-p2p.XX': {
          value: { latitude: -22.4, longitude: 166.6 },
          timestamp: NOW
        },
        'n2k.43': {
          value: { latitude: -22.25, longitude: 166.45 },
          pgn: 129038,
          timestamp: heard
        }
      }
    }
    expect(readTarget(vessel, undefined)).to.include({
      latitude: -22.25,
      longitude: 166.45,
      source: 'n2k.43',
      timestamp: Date.parse(heard)
    })
  })

  it('takes the newest position from a source not excluded', () => {
    const vessel = classA() as any
    const heard = '2026-11-29T05:59:30.000Z'
    vessel.navigation.position = {
      value: { latitude: -22.4, longitude: 166.6 },
      $source: 'aisfeed.AI',
      timestamp: NOW,
      sentence: 'VDM',
      values: {
        'aisfeed.AI': {
          value: { latitude: -22.4, longitude: 166.6 },
          sentence: 'VDM',
          timestamp: NOW
        },
        'n2k.43': {
          value: { latitude: -22.25, longitude: 166.45 },
          pgn: 129038,
          timestamp: heard
        }
      }
    }
    const excludeFeed = (source: string) => fromConnection(source, 'aisfeed')
    expect(readTarget(vessel, undefined, excludeFeed)).to.include({
      latitude: -22.25,
      source: 'n2k.43',
      timestamp: Date.parse(heard)
    })
    expect(readTarget(vessel, undefined)).to.include({ source: 'aisfeed.AI' })
    const all = () => true
    expect(readTarget(vessel, undefined, all)).to.equal(undefined)
  })

  it('reads an aid to navigation from PGN 129041, never a base station', () => {
    const atonFrom = (aisClass: string, pgn?: number, sentence?: string) => ({
      mmsi: '992271234',
      sensors: { ais: { class: { value: aisClass } } },
      navigation: {
        position: {
          value: { latitude: -22.48, longitude: 166.47 },
          $source: 'n2k.43',
          timestamp: NOW,
          ...(pgn === undefined ? {} : { pgn }),
          ...(sentence === undefined ? {} : { sentence })
        }
      }
    })
    expect(readTarget(atonFrom('ATON', 129041), 'ATON')).to.include({
      kind: 'ATON'
    })
    // NMEA 0183 files a type 4 base station under atons with class BASE.
    expect(readTarget(atonFrom('BASE', undefined, 'VDM'), 'ATON')).to.equal(
      undefined
    )
    // An aid to navigation is never read as a vessel, nor a vessel as one.
    expect(readTarget(atonFrom('ATON', 129041), undefined)).to.equal(undefined)
    expect(readTarget(classA(), 'ATON')).to.equal(undefined)
  })

  it('takes speed, course and status only from the source of the position', () => {
    const vessel = classA() as any
    vessel.navigation.speedOverGround = {
      value: 10,
      $source: 'signalk-p2p.XX',
      values: {
        'signalk-p2p.XX': { value: 10 },
        'n2k.43': { value: 5, pgn: 129038 }
      }
    }
    for (const path of [
      'courseOverGroundTrue',
      'headingTrue',
      'rateOfTurn',
      'state'
    ]) {
      vessel.navigation[path].$source = 'signalk-p2p.XX'
    }
    const decoded = decode(positionReport(readTarget(vessel, undefined)!))
    expect(decoded.sog).to.be.closeTo(9.7, 0.1)
    expect(decoded.cog).to.equal(360)
    expect(decoded.hdg).to.equal(511)
    expect(decoded.rot).to.equal(-128)
    expect(decoded.navstatus).to.equal(15)
  })

  it('matches a $source to its connection id, dots in the id included', () => {
    expect(fromConnection('n2k.43', 'n2k')).to.equal(true)
    expect(fromConnection('aishub', 'aishub')).to.equal(true)
    expect(fromConnection('my.n2k.43', 'my.n2k')).to.equal(true)
    expect(fromConnection('n2k2.43', 'n2k')).to.equal(false)
    expect(fromConnection(undefined, 'n2k')).to.equal(false)
  })

  it('skips a position at (0, 0) or outside the globe', () => {
    for (const value of [
      { latitude: 0, longitude: 0 },
      { latitude: 91, longitude: 10 },
      { latitude: 10, longitude: 181 }
    ]) {
      const vessel = classA() as any
      vessel.navigation.position.value = value
      expect(readTarget(vessel, undefined)).to.equal(undefined)
    }
  })
})

describe('other vessels: encoding', () => {
  it('encodes a class A position as type 1 with status and rate of turn', () => {
    const target = readTarget(classA(), undefined)!
    const decoded = decode(positionReport(target))
    expect(decoded.aistype).to.equal(1)
    expect(decoded.mmsi).to.equal('227006760')
    expect(decoded.navstatus).to.equal(5)
    expect(decoded.lat).to.be.closeTo(-22.25, 1e-4)
    expect(decoded.lon).to.be.closeTo(166.45, 1e-4)
    expect(decoded.sog).to.be.closeTo(9.7, 0.1)
    expect(decoded.cog).to.be.closeTo(90, 0.1)
    expect(decoded.hdg).to.equal(180)
    expect(decoded.rot).to.be.lessThan(0)
  })

  it('encodes class A static data as type 5 in two NMEA-length fragments', () => {
    const sentences = staticReport(readTarget(classA(), undefined)!)
    expect(sentences).to.have.length(2)
    for (const s of sentences) expect(s.length).to.be.at.most(82)
    const decoded = decode(sentences)
    expect(decoded.valid).to.equal(true)
    expect(decoded.aistype).to.equal(5)
    expect(decoded.shipname).to.equal('EVER GIVEN')
    expect(decoded.callsign).to.equal('H3RC')
    expect(decoded.imo).to.equal(9811000)
    expect(decoded.destination).to.equal('NOUMEA')
    expect(decoded.draught).to.equal(14.5)
    expect(decoded.dimA).to.equal(50)
    expect(decoded.dimB).to.equal(350)
    expect(decoded.dimC).to.equal(34)
    expect(decoded.dimD).to.equal(24)
    expect(decoded.etaMo).to.equal(12)
    expect(decoded.etaDay).to.equal(1)
    expect(decoded.etaHr).to.equal(8)
    expect(decoded.etaMin).to.equal(30)
  })

  it('encodes class B as type 18 and type 24 parts A and B', () => {
    const vessel = classA() as any
    vessel.sensors.ais.class.value = 'B'
    const target = readTarget(vessel, undefined)!
    expect(decode(positionReport(target)).aistype).to.equal(18)
    const statics = staticReport(target).map((s) => new AisDecode(s))
    expect(statics.map((d: any) => [d.aistype, d.part])).to.deep.equal([
      [24, 0],
      [24, 1]
    ])
    expect(statics[0].shipname).to.equal('EVER GIVEN')
  })

  it('encodes an aid to navigation as type 21', () => {
    const aton = {
      mmsi: '992271234',
      name: 'Amedee',
      atonType: { value: { id: 3, name: 'Fixed light' } },
      sensors: { ais: { class: { value: 'ATON' } } },
      navigation: {
        position: {
          value: { latitude: -22.48, longitude: 166.47 },
          sentence: 'VDM',
          timestamp: NOW
        }
      }
    }
    const target = readTarget(aton, 'ATON')!
    const sentences = positionReport(target)
    for (const s of sentences) expect(s.length).to.be.at.most(82)
    const decoded = decode(sentences)
    expect(decoded.aistype).to.equal(21)
    expect(decoded.mmsi).to.equal('992271234')
    expect(decoded.lat).to.be.closeTo(-22.48, 1e-4)
    // 272 bits: what the type requires; gpsd rejects a shorter one.
    const fields = sentences[0]!.split('*')[0]!.split(',')
    expect(fields[5]!.length * 6 - Number(fields[6])).to.equal(272)
    expect(staticReport(target)).to.deep.equal([])
  })

  it('sends class B part B when only the antenna offset from the bow is known', () => {
    const vessel = classA() as any
    vessel.sensors.ais.class.value = 'B'
    delete vessel.communication
    delete vessel.design
    const statics = staticReport(readTarget(vessel, undefined)!).map(
      (s) => new AisDecode(s)
    )
    expect(statics.map((d: any) => [d.aistype, d.part])).to.deep.equal([
      [24, 0],
      [24, 1]
    ])
  })

  it('caps speed, draught and dimensions at the largest value their fields hold', () => {
    const vessel = classA() as any
    vessel.navigation.speedOverGround.value = 200
    vessel.design.draft.value.current = 30
    vessel.design.length.value.overall = 600
    vessel.design.beam.value = 200
    vessel.sensors.ais.fromBow.value = 20
    vessel.sensors.ais.fromCenter.value = 0
    const target = readTarget(vessel, undefined)!
    expect(decode(positionReport(target)).sog).to.equal(102.2)
    const statics = decode(staticReport(target))
    expect(statics.draught).to.equal(25.5)
    expect([
      statics.dimA,
      statics.dimB,
      statics.dimC,
      statics.dimD
    ]).to.deep.equal([20, 511, 63, 63])
  })

  it('sends "no rate of turn" when the model has none, and caps a fast turn', () => {
    expect(rotField(undefined)).to.equal(-128)
    expect(rotField(0)).to.equal(0)
    expect(rotField(10)).to.equal(126)
    expect(rotField(-10)).to.equal(-126)
  })

  it('leaves a sentence that fits NMEA as it is', () => {
    const nmea = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: '123456789',
      lat: 1,
      lon: 2
    }).nmea
    expect(fragment(nmea)).to.deep.equal([nmea])
  })
})
