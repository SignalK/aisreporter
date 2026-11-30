import { expect } from 'chai'
import {
  ATON_MESSAGE_PATHS,
  VESSEL_MESSAGE_PATHS,
  aisCoordinate,
  fragment,
  positionReport,
  positionReportOf,
  readTarget,
  rotField,
  staticReport,
  type Report,
  type TargetKind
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
const EARLIER = '2026-11-29T05:59:30.000Z'

// Stamp every leaf of a fixture as the server stores the values of one
// message: with its source, PGN and timestamp. Bare values (name, mmsi)
// stay bare, as in the data model.
function stamped<T>(
  node: T,
  source = 'n2k.43',
  pgn = 129038,
  timestamp = NOW
): T {
  const visit = (value: unknown) => {
    if (value === null || typeof value !== 'object') return
    const object = value as Record<string, unknown>
    if ('value' in object) {
      object.$source ??= source
      object.pgn ??= pgn
      object.timestamp ??= timestamp
      return
    }
    Object.values(object).forEach(visit)
  }
  visit(node)
  return node
}

function reportOf(node: any): Report {
  const position = node.navigation.position
  return {
    context: 'vessels.urn:mrn:imo:mmsi:' + node.mmsi,
    latitude: position.value.latitude,
    longitude: position.value.longitude,
    source: position.$source,
    timestamp: position.timestamp
  }
}

// The values the report's message carried, as the server delivers them
// with the position: the leaves with its source and timestamp.
function messageOf(node: any): Record<string, unknown> {
  const { source, timestamp } = reportOf(node)
  const message: Record<string, unknown> = {}
  for (const path of [...VESSEL_MESSAGE_PATHS, ...ATON_MESSAGE_PATHS]) {
    const leaf = path
      .split('.')
      .reduce((n: any, key) => (n === undefined ? n : n[key]), node)
    if (leaf?.$source === source && leaf?.timestamp === timestamp) {
      message[path] = leaf.value
    }
  }
  return message
}

function targetOf(node: any, kind?: TargetKind) {
  return readTarget(node, kind, reportOf(node), messageOf(node))
}

function classA() {
  return stamped({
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
      position: { value: { latitude: -22.25, longitude: 166.45 } },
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
  })
}

const update = (source: unknown, $source = 'n2k.43', timestamp = NOW) => ({
  source,
  $source,
  timestamp
})
const POSITION = { latitude: -22.25, longitude: 166.45 }
const CONTEXT = 'vessels.urn:mrn:imo:mmsi:227006760'

describe('other vessels: reading targets', () => {
  it('reads a class A vessel with the position its report gave', () => {
    expect(targetOf(classA())).to.include({
      mmsi: '227006760',
      kind: 'A',
      latitude: -22.25,
      longitude: 166.45
    })
  })

  it('skips a vessel without AIS class or MMSI', () => {
    const noClass = classA() as any
    delete noClass.sensors
    expect(targetOf(noClass)).to.equal(undefined)
    const badMmsi = classA() as any
    badMmsi.mmsi = '1234'
    expect(targetOf(badMmsi)).to.equal(undefined)
  })

  it('takes a report only from an AIS position message', () => {
    for (const source of [
      { label: 'n2k', pgn: 129038 },
      { label: 'n2k', pgn: 129039 },
      { label: 'n2k', pgn: 129040 },
      { label: 'n2k', pgn: 129041 },
      { label: 'ttyUSB0', sentence: 'VDM' }
    ]) {
      expect(positionReportOf(CONTEXT, update(source), POSITION)).to.deep.equal(
        {
          context: CONTEXT,
          ...POSITION,
          source: 'n2k.43',
          timestamp: NOW
        }
      )
    }
    for (const source of [
      { label: 'n2k', pgn: 129025 },
      { label: 'n2k', pgn: 129794 },
      { label: 'ttyUSB0', sentence: 'VDO' },
      { label: 'ttyUSB0', sentence: 'RMC' },
      // A plugin, such as signalk-p2p bringing vessels from the internet.
      { label: 'signalk-p2p', type: 'p2p' },
      undefined
    ]) {
      expect(positionReportOf(CONTEXT, update(source), POSITION)).to.equal(
        undefined
      )
    }
  })

  it('skips a position at (0, 0) or outside the globe', () => {
    for (const value of [
      { latitude: 0, longitude: 0 },
      { latitude: 91, longitude: 10 },
      { latitude: 10, longitude: 181 },
      null
    ]) {
      expect(
        positionReportOf(CONTEXT, update({ pgn: 129038 }), value)
      ).to.equal(undefined)
    }
  })

  it('reads an aid to navigation with class ATON, never a base station', () => {
    const atonOf = (aisClass: string) =>
      stamped(
        {
          mmsi: '992271234',
          sensors: { ais: { class: { value: aisClass } } },
          navigation: {
            position: { value: { latitude: -22.48, longitude: 166.47 } }
          }
        },
        'n2k.43',
        129041
      )
    expect(targetOf(atonOf('ATON'), 'ATON')).to.include({ kind: 'ATON' })
    // NMEA 0183 files a type 4 base station under atons with class BASE.
    expect(targetOf(atonOf('BASE'), 'ATON')).to.equal(undefined)
    // An aid to navigation is never read as a vessel, nor a vessel as one.
    expect(targetOf(atonOf('ATON'))).to.equal(undefined)
    expect(targetOf(classA(), 'ATON')).to.equal(undefined)
  })

  it("encodes speed, course and status only from the report's own message", () => {
    const vessel = classA() as any
    // The message carried speed only; the model's course, heading, rate
    // of turn and status are an earlier message's or another source's.
    const target = readTarget(vessel, undefined, reportOf(vessel), {
      'navigation.speedOverGround': 5
    })!
    const decoded = decode(positionReport(target))
    expect(decoded.sog).to.be.closeTo(9.7, 0.1)
    expect(decoded.cog).to.equal(360)
    expect(decoded.hdg).to.equal(511)
    expect(decoded.rot).to.equal(-128)
    expect(decoded.navstatus).to.equal(15)
  })

  it('rounds every field to the nearest AIS unit, as ggencoder would truncate', () => {
    const vessel = classA() as any
    const knots = (kn: number) => kn / 1.9438444924574
    const encode = (message: Record<string, unknown>, latitude = -22.25) =>
      decode(
        positionReport(
          readTarget(
            vessel,
            undefined,
            { ...reportOf(vessel), latitude },
            message
          )!
        )
      )
    // 9.7 kn that went through m/s, a hair below.
    expect(
      encode({ 'navigation.speedOverGround': knots(9.7) - 1e-9 }).sog
    ).to.equal(9.7)
    // Course and heading a hair below a full turn are 0, not "not available".
    const nearlyNorth = 2 * Math.PI - 1e-6
    const north = encode({
      'navigation.courseOverGroundTrue': nearlyNorth,
      'navigation.headingTrue': nearlyNorth
    })
    expect([north.cog, north.hdg]).to.deep.equal([0, 0])
    expect(encode({}, 48.3816333).lat).to.equal(
      encode({}, 48.38163333333333).lat
    )
    expect(aisCoordinate(-22.25) * 600000).to.be.closeTo(-13350000.5, 1e-6)
  })

  it('reads static data only from AIS messages', () => {
    const vessel = classA() as any
    // A ship type and a draught only a plugin gave are not the receiver's.
    vessel.design.aisShipType = {
      value: { id: 70 },
      $source: 'signalk-p2p.XX',
      timestamp: NOW
    }
    vessel.design.draft = {
      value: { current: 9 },
      $source: 'signalk-p2p.XX',
      timestamp: NOW,
      values: {
        'signalk-p2p.XX': { value: { current: 9 }, timestamp: NOW },
        'n2k.43': { value: { current: 14.5 }, pgn: 129794, timestamp: EARLIER }
      }
    }
    const statics = decode(staticReport(targetOf(vessel)!))
    expect(statics.draught).to.equal(14.5)
    expect(statics.cargo).to.equal(0)
  })
})

describe('other vessels: encoding', () => {
  it('encodes a class A position as type 1 with status and rate of turn', () => {
    const target = targetOf(classA())!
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
    const sentences = staticReport(targetOf(classA())!)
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
    const target = targetOf(vessel)!
    expect(decode(positionReport(target)).aistype).to.equal(18)
    const statics = staticReport(target).map((s) => new AisDecode(s))
    expect(statics.map((d: any) => [d.aistype, d.part])).to.deep.equal([
      [24, 0],
      [24, 1]
    ])
    expect(statics[0].shipname).to.equal('EVER GIVEN')
  })

  it('encodes an aid to navigation as type 21', () => {
    const aton = stamped(
      {
        mmsi: '992271234',
        name: 'Amedee',
        atonType: { value: { id: 3, name: 'Fixed light' } },
        sensors: { ais: { class: { value: 'ATON' } } },
        virtual: { value: true },
        offPosition: { value: false },
        navigation: {
          position: { value: { latitude: -22.48, longitude: 166.47 } }
        }
      },
      'n2k.43',
      129041
    )
    const target = targetOf(aton, 'ATON')!
    const sentences = positionReport(target)
    for (const s of sentences) expect(s.length).to.be.at.most(82)
    const decoded = decode(sentences)
    expect(decoded.aistype).to.equal(21)
    expect(decoded.mmsi).to.equal('992271234')
    expect([decoded.aidtype, decoded.virtual, decoded.offpos]).to.deep.equal([
      3, 1, 0
    ])
    // The second of the report, which a receiver needs to read the
    // off-position flag; ggencoder alone writes 60.
    expect(decoded.utc).to.equal(new Date(NOW).getUTCSeconds())
    expect(decoded.lat).to.be.closeTo(-22.48, 1e-4)
    // 272 bits: what the type requires; gpsd rejects a shorter one.
    const fields = sentences[0]!.split('*')[0]!.split(',')
    expect(fields[5]!.length * 6 - Number(fields[6])).to.equal(272)
    expect(staticReport(target)).to.deep.equal([])
  })

  it('sends class B part B when only the antenna offset from the bow is known', () => {
    const vessel = classA() as any
    vessel.sensors.ais.class.value = 'B'
    delete vessel.sensors.ais.fromCenter
    delete vessel.communication
    delete vessel.design
    const statics = staticReport(targetOf(vessel)!).map((s) => new AisDecode(s))
    expect(statics.map((d: any) => [d.aistype, d.part])).to.deep.equal([
      [24, 0],
      [24, 1]
    ])
    expect([statics[1].dimA, statics[1].dimB]).to.deep.equal([50, 0])
  })

  it('keeps each axis of the antenna offset on its own', () => {
    const vessel = classA() as any
    vessel.design.length.value.overall = 100
    vessel.sensors.ais.fromBow.value = 25
    delete vessel.sensors.ais.fromCenter
    const statics = decode(staticReport(targetOf(vessel)!))
    expect([
      statics.dimA,
      statics.dimB,
      statics.dimC,
      statics.dimD
    ]).to.deep.equal([25, 75, 0, 58])
  })

  it('sends class A type 5 when only voyage data is known', () => {
    const vessel = classA() as any
    delete vessel.name
    delete vessel.communication
    delete vessel.registrations
    delete vessel.design
    delete vessel.sensors.ais.fromBow
    delete vessel.sensors.ais.fromCenter
    const statics = decode(staticReport(targetOf(vessel)!))
    expect(statics.aistype).to.equal(5)
    expect(statics.destination).to.equal('NOUMEA')
    vessel.navigation.destination = {}
    expect(staticReport(targetOf(vessel)!)).to.deep.equal([])
  })

  it('sends the off-position flag of an aid with the second it was heard', () => {
    const aton = stamped(
      {
        mmsi: '992271234',
        sensors: { ais: { class: { value: 'ATON' } } },
        offPosition: { value: true },
        navigation: {
          position: { value: { latitude: -22.48, longitude: 166.47 } }
        }
      },
      'n2k.43',
      129041,
      '2026-11-29T06:00:37.000Z'
    )
    const decoded = decode(positionReport(targetOf(aton, 'ATON')!))
    expect([decoded.utc, decoded.offpos]).to.deep.equal([37, 1])
  })

  it('reads the towing states as n2k-signalk writes them', () => {
    for (const [state, status] of [
      ['towing astern', 11],
      ['pushing ahead or towing alongside', 12],
      ['power-driven vessel towing astern', 11]
    ] as const) {
      const vessel = classA() as any
      vessel.navigation.state.value = state
      expect(decode(positionReport(targetOf(vessel)!)).navstatus).to.equal(
        status
      )
    }
  })

  it('leaves the mothership field of an auxiliary craft empty', () => {
    const craft = classA() as any
    craft.mmsi = '982271234'
    craft.sensors.ais.class.value = 'B'
    delete craft.communication
    delete craft.design.aisShipType
    // Dimensions alone send no part B for an auxiliary craft.
    expect(
      staticReport(targetOf(craft)!).map((s) => new AisDecode(s).part)
    ).to.deep.equal([0])
    craft.communication = { callsignVhf: 'TENDER' }
    const partB = staticReport(targetOf(craft)!)
      .map((s) => new AisDecode(s))
      .find((d: any) => d.part === 1)
    // Decoders read the field as the mothership's MMSI for a 98... craft.
    expect(partB.mothership).to.equal('000000000')
  })

  it('rounds the draught to the nearest tenth of a metre', () => {
    const vessel = classA()
    vessel.design.draft.value.current = 14.499999999999998
    expect(decode(staticReport(targetOf(vessel)!)).draught).to.equal(14.5)
  })

  it('caps speed, draught and dimensions at the largest value their fields hold', () => {
    const vessel = classA() as any
    vessel.navigation.speedOverGround.value = 200
    vessel.design.draft.value.current = 30
    vessel.design.length.value.overall = 600
    vessel.design.beam.value = 200
    vessel.sensors.ais.fromBow.value = 20
    vessel.sensors.ais.fromCenter.value = 0
    const target = targetOf(vessel)!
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
