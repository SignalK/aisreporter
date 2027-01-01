/*
 * End-to-end tests for the aisreporter plugin.
 *
 * Each test wires the plugin against a stub Signal K app whose only
 * surface is `getSelfPath`, plus a real UDP socket bound to 127.0.0.1.
 * Position and static reports that the plugin emits are captured from
 * the UDP socket so the whole round-trip — polling tick → AIS encode →
 * UDP send — is exercised in each assertion.
 *
 * Rates are set to 10 ms in most tests so that `setInterval`-driven
 * behaviour (dynamic polling, static rebroadcast, last-known-position
 * resend) fires within a mocha test tick without needing a fake-timers
 * dep.
 */

import { expect } from 'chai'
import * as dgram from 'dgram'
import { EventEmitter } from 'events'
import { withChecksum } from './helpers/nmea'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const createPlugin = require('../src/index')

interface Subscription {
  context: string
  paths: string[]
  sourcePolicy: unknown
  callback: (delta: unknown) => void
  active: boolean
}

interface Harness {
  app: any
  selfPathValues: Record<string, unknown>
  pathValues: Record<string, unknown>
  subscriptions: Subscription[]
  savedOptions: Array<Record<string, unknown>>
  received: Buffer[]
  port: number
  // app.signalk, where the server emits the NMEA 0183 sentences it receives.
  bus: EventEmitter
  // The enabled plugins feature discovery lists.
  enabledPlugins: Array<{ id: string; name: string }>
  close: () => Promise<void>
}

async function createHarness(): Promise<Harness> {
  const received: Buffer[] = []
  const server = dgram.createSocket('udp4')
  server.on('message', (msg) => received.push(msg))
  const port: number = await new Promise((resolve, reject) => {
    server.once('listening', () => {
      const addr = server.address()
      if (typeof addr === 'string' || !addr) {
        reject(new Error('no udp address'))
        return
      }
      resolve(addr.port)
    })
    server.bind(0, '127.0.0.1')
  })

  const selfPathValues: Record<string, unknown> = { mmsi: '123456789' }
  const savedOptions: Array<Record<string, unknown>> = []
  const pathValues: Record<string, unknown> = {}
  const subscriptions: Subscription[] = []
  const bus = new EventEmitter()
  const enabledPlugins: Array<{ id: string; name: string }> = []

  const app = {
    selfId: 'urn:mrn:imo:mmsi:123456789',
    signalk: bus,
    getFeatures: async () => ({
      apis: [],
      plugins: enabledPlugins.map((p) => ({
        ...p,
        version: '1.0.0',
        enabled: true
      }))
    }),
    subscriptionmanager: {
      subscribe(
        command: {
          context: string
          subscribe: Array<{ path: string }>
          sourcePolicy?: unknown
        },
        unsubscribes: Array<() => void>,
        _error: unknown,
        callback: (delta: unknown) => void
      ) {
        const subscription = {
          context: command.context,
          paths: command.subscribe.map((row) => row.path),
          sourcePolicy: command.sourcePolicy,
          callback,
          active: true
        }
        subscriptions.push(subscription)
        unsubscribes.push(() => {
          subscription.active = false
        })
      }
    },
    getSelfPath(key: string) {
      return selfPathValues[key]
    },
    getPath(key: string) {
      return pathValues[key]
    },
    savePluginOptions(
      opts: Record<string, unknown>,
      cb?: (err?: Error) => void
    ) {
      savedOptions.push(opts)
      if (cb) cb()
    },
    error: () => undefined,
    debug: () => undefined
  }

  return {
    app,
    selfPathValues,
    pathValues,
    subscriptions,
    savedOptions,
    received,
    port,
    bus,
    enabledPlugins,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

// Small helper so tests can `await wait(20)` instead of juggling
// setTimeout promises inline.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Mirrors how signalk-server exposes a vessel path: getSelfPath traverses
// `<key>.value` to reach the leaf scalar/object that the plugin consumes.
function setNav(h: Harness, key: string, value: unknown): void {
  h.selfPathValues[`${key}.value`] = value
}

async function pushPositionInputs(
  h: Harness,
  {
    position = { latitude: 10, longitude: 20 },
    sog = 5,
    cog = 0.5,
    head = 0.7
  }: Partial<{
    position: { latitude: number; longitude: number } | undefined
    sog: number | undefined
    cog: number | undefined
    head: number | undefined
  }> = {}
) {
  setNav(h, 'navigation.speedOverGround', sog)
  setNav(h, 'navigation.courseOverGroundTrue', cog)
  setNav(h, 'navigation.headingTrue', head)
  setNav(h, 'navigation.position', position)
}

describe('aisreporter start/stop lifecycle', () => {
  it('emits a class-B position report after position + sog + cog + head arrive', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: false
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()

    const payloads = h.received.map((b) => b.toString().trim())
    const posReport = payloads.find((p) => p.startsWith('!AIVDM'))
    expect(posReport, 'expected an AIVDM UDP frame').to.exist
  })

  it('sends both static parts on first dynamic when the app has the full design profile', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Test Vessel'
    h.selfPathValues['design.length.value.overall'] = 12
    h.selfPathValues['design.beam.value'] = 4
    h.selfPathValues['design.aisShipType.value.id'] = 36
    h.selfPathValues['communication.callsignVhf'] = 'TEST1'
    h.selfPathValues['sensors.gps.fromBow.value'] = 3
    h.selfPathValues['sensors.gps.fromCenter.value'] = 0

    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()

    const payloads = h.received.map((b) => b.toString().trim())
    // Position (type-18) + static part 0 + static part 1 = at least three.
    expect(payloads.length).to.be.at.least(3)
    expect(payloads.every((p) => p.startsWith('!AIVDM'))).to.equal(true)
  })

  it('sends only part 0 when only vessel name is available', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Only Name'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    const payloads = h.received.map((b) => b.toString().trim())
    // Position + part 0. No part 1 because no shipType / no callsign / no
    // full dims.
    expect(payloads.length).to.equal(2)
  })

  it('sends no static when neither name, callsign, nor dims are set', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    // Only the position frame — no static content to send.
    expect(h.received.length).to.equal(1)
  })

  // Cover every arm of the sendStaticPartOne gate:
  // shipType, dims-only, callsign-only.

  it('sends part 1 when only dims (no shipType, no callsign) are set', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Dims Only'
    h.selfPathValues['design.length.value.overall'] = 10
    h.selfPathValues['design.beam.value'] = 3
    h.selfPathValues['sensors.gps.fromBow.value'] = 2
    h.selfPathValues['sensors.gps.fromCenter.value'] = 0
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    // Position + static part 0 + static part 1.
    expect(h.received.length).to.equal(3)
  })

  it('sends part 1 when only callsign (no shipType, no full dims) is set', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Callsign Only'
    h.selfPathValues['communication.callsignVhf'] = 'KSIGN'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    // Position + static part 0 + static part 1.
    expect(h.received.length).to.equal(3)
  })

  it('static rebroadcast fires on staticupdaterate after the first dynamic', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Repeater'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 0.02
    })
    await pushPositionInputs(h)
    await wait(80)
    plugin.stop()
    await h.close()
    // Position + initial static part 0 (fires on first dynamic) + at
    // least one interval rebroadcast of part 0 = 3+ frames.
    expect(h.received.length).to.be.at.least(3)
  })

  it('resends last known position on lastpositionupdate interval', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: true,
      lastpositionupdaterate: 0.015
    })
    await pushPositionInputs(h)
    await wait(80)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.be.at.least(2)
  })

  it('broadcasts to every configured endpoint', async () => {
    const h1 = await createHarness()
    const h2 = await createHarness()
    const plugin = createPlugin(h1.app)
    plugin.start({
      endpoints: [
        { ipaddress: '127.0.0.1', port: h1.port },
        { ipaddress: '127.0.0.1', port: h2.port }
      ],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h1)
    await wait(40)
    plugin.stop()
    await Promise.all([h1.close(), h2.close()])
    expect(h1.received.length).to.be.at.least(1)
    expect(h2.received.length).to.be.at.least(1)
  })

  it('sends to an endpoint given by its host name', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: 'localhost', port: h.port }],
      updaterate: 0.02,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(80)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.be.at.least(1)
  })

  it('reports a boat lying still once the host name of its endpoint is found', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    const dns = require('dns')
    const lookup = dns.lookup
    let answer: ((err: null, address: string) => void) | undefined
    // Sockets look their addresses up here, too, so only this name waits.
    dns.lookup = (host: string, ...rest: any[]) => {
      if (host !== 'feed.test') return lookup(host, ...rest)
      answer = rest[rest.length - 1]
    }
    try {
      plugin.start({
        endpoints: [{ ipaddress: 'feed.test', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999
      })
      await pushPositionInputs(h)
      await wait(40)
      expect(h.received.length).to.equal(0)
      answer!(null, '127.0.0.1')
      await wait(40)
    } finally {
      dns.lookup = lookup
      plugin.stop()
      await h.close()
    }
    expect(h.received.length).to.equal(1)
  })

  it('restarts cleanly after stop() on the same instance: per-run state (firstDynamicSeen, lastMessages) is reset', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Reboot'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    // First run: position + first-dynamic static part 0 = >= 2 frames.
    const firstRunCount = h.received.length
    expect(firstRunCount).to.be.at.least(2)
    plugin.stop()

    // statusMessage slots cleared on stop().
    expect(plugin.statusMessage()).to.equal(
      'Last sent messages: position  Static part 0:  Static part 1: '
    )
    h.received.length = 0

    // Second start() on the SAME instance. If firstDynamicSeen isn't
    // reset, the first-dynamic static would be skipped on this run.
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()

    // Same >= 2 frames on the second run, proving firstDynamicSeen was reset.
    expect(h.received.length).to.be.at.least(2)
  })

  it('statusMessage reflects last sent frames', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Statusable'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()

    const msg = plugin.statusMessage()
    expect(msg).to.include('Last sent messages: position')
    expect(msg).to.include('Static part 0:')
    expect(msg).to.include('Static part 1:')
  })

  it('reports the own vessel only to the endpoints that take it', async () => {
    const all = await createHarness()
    const received = await createHarness()
    all.selfPathValues['name'] = 'Partly'
    const plugin = createPlugin(all.app)
    plugin.start({
      endpoints: [
        { ipaddress: '127.0.0.1', port: all.port },
        { ipaddress: '127.0.0.1', port: received.port, ownvessel: false }
      ],
      updaterate: 0.01,
      staticupdaterate: 0.02,
      lastpositionupdate: true,
      lastpositionupdaterate: 0.02,
      othervessels: true
    })
    await pushPositionInputs(all)
    await wait(80)
    expect(received.received.length).to.equal(0)
    const sentence = withChecksum('AIVDM,1,1,,A,13u?etPv2;0n:dDPwUM1U1Cb069D,0')
    all.bus.emit('nmea0183', sentence)
    await wait(30)
    plugin.stop()
    await Promise.all([all.close(), received.close()])
    // Position, both static parts and the last known position again.
    expect(all.received.length).to.be.at.least(4)
    expect(received.received.map((m) => m.toString().trim())).to.deep.equal([
      sentence
    ])
  })

  it('says so in the status when no endpoint takes the own vessel', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port, ownvessel: false }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    expect(plugin.statusMessage()).to.equal('Own vessel: not reported.')
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
  })
})

describe('aisreporter AIS field encoding', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AisEncode } = require('ggencoder')
  const MMSI = '123456789'

  it('encodes position report with correct field mapping (1 m/s → 1.9438 kn, rad → deg)', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h, {
      position: { latitude: 10, longitude: 20 },
      sog: 1,
      cog: 0.5,
      head: 0.7
    })
    await wait(30)
    plugin.stop()
    await h.close()

    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 1.9438444924574,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: (0.5 * 180) / Math.PI,
      hdg: (0.7 * 180) / Math.PI
    }).nmea

    const actual = h.received.map((b) => b.toString().trim())
    expect(
      actual,
      `expected a frame equal to ${expected}, got ${JSON.stringify(actual)}`
    ).to.include(expected)
  })

  it('encodes position with sog / cog / hdg unset using the AIS not-available sentinels', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    // Push position only — leave sog / cog / head undefined.
    // Bypasses pushPositionInputs's numeric defaults.
    setNav(h, 'navigation.position', { latitude: 10, longitude: 20 })
    await wait(30)
    plugin.stop()
    await h.close()

    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      // Missing dynamics must carry the AIS "not available" sentinels, not
      // faked zeros: SOG 102.3 kn → 1023, COG 360° → 3600, heading 511.
      sog: 102.3,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: 360,
      hdg: 511
    }).nmea

    const actual = h.received.map((b) => b.toString().trim())
    expect(
      actual,
      `expected a frame equal to ${expected}, got ${JSON.stringify(actual)}`
    ).to.include(expected)
  })

  it('static part 0 encodes shipname bit-for-bit', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    h.selfPathValues['name'] = 'Aisreporter Test'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()

    const expected: string = new AisEncode({
      aistype: 24,
      repeat: 0,
      part: 0,
      mmsi: MMSI,
      shipname: 'Aisreporter Test'
    }).nmea

    expect(h.received.map((b) => b.toString().trim())).to.include(expected)
  })

  it('static part 1 encodes dims exactly via putDimensions math', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    h.selfPathValues['name'] = 'Dims'
    h.selfPathValues['design.length.value.overall'] = 10
    h.selfPathValues['design.beam.value'] = 4
    h.selfPathValues['sensors.gps.fromBow.value'] = 3
    h.selfPathValues['sensors.gps.fromCenter.value'] = 1
    h.selfPathValues['design.aisShipType.value.id'] = 36
    h.selfPathValues['communication.callsignVhf'] = 'CALL1'

    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()

    const expected: string = new AisEncode({
      aistype: 24,
      repeat: 0,
      part: 1,
      mmsi: MMSI,
      cargo: 36,
      callsign: 'CALL1',
      dimA: '3',
      dimB: '7',
      dimC: '3',
      dimD: '1'
    }).nmea

    expect(h.received.map((b) => b.toString().trim())).to.include(expected)
  })

  // Without both GPS offsets the reference point is unknown, so A = C = 0
  // and B and D carry the length and beam (IMO SN.1/Circ.227, 5.3). Signal K
  // server's staleness enforcement replaces a value that stopped updating
  // with null, which counts as unknown too.
  const unknownOffsets: [
    string,
    number | null | undefined,
    number | null | undefined
  ][] = [
    ['never set', undefined, undefined],
    ['null (timed out)', null, null],
    ['only partly set', 3, undefined]
  ]
  for (const [label, fromBow, fromCenter] of unknownOffsets) {
    it(`sends static part 1 without a reference point when the GPS offsets are ${label}`, async () => {
      const h = await createHarness()
      h.selfPathValues['mmsi'] = MMSI
      h.selfPathValues['name'] = 'Dims'
      h.selfPathValues['design.length.value.overall'] = 10
      h.selfPathValues['design.beam.value'] = 4
      if (fromBow !== undefined)
        h.selfPathValues['sensors.gps.fromBow.value'] = fromBow
      if (fromCenter !== undefined)
        h.selfPathValues['sensors.gps.fromCenter.value'] = fromCenter
      h.selfPathValues['design.aisShipType.value.id'] = 36
      h.selfPathValues['communication.callsignVhf'] = 'CALL1'

      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999
      })
      await pushPositionInputs(h)
      await wait(30)
      plugin.stop()
      await h.close()

      const expected: string = new AisEncode({
        aistype: 24,
        repeat: 0,
        part: 1,
        mmsi: MMSI,
        cargo: 36,
        callsign: 'CALL1',
        dimA: '0',
        dimB: '10',
        dimC: '0',
        dimD: '4'
      }).nmea

      expect(h.received.map((b) => b.toString().trim())).to.include(expected)
    })
  }

  it('encodes timed-out (null) sog / cog as the AIS not-available sentinels', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    setNav(h, 'navigation.speedOverGround', null)
    setNav(h, 'navigation.courseOverGroundTrue', null)
    setNav(h, 'navigation.position', { latitude: 10, longitude: 20 })
    await wait(30)
    plugin.stop()
    await h.close()

    // A null must not be encoded as a faked 0 kn / 0 degrees.
    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 102.3,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: 360,
      hdg: 511
    }).nmea

    expect(h.received.map((b) => b.toString().trim())).to.include(expected)
  })

  it('sends nothing while position reads as null (timed out)', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h, { position: undefined })
    setNav(h, 'navigation.position', null)
    await wait(30)
    plugin.stop()
    await h.close()

    expect(h.received).to.have.lengthOf(0)
  })

  it('different positions each encode to the expected per-position NMEA frame', async () => {
    async function frameFor(lat: number, lon: number): Promise<string> {
      const h = await createHarness()
      h.selfPathValues['mmsi'] = MMSI
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999
      })
      await pushPositionInputs(h, {
        position: { latitude: lat, longitude: lon }
      })
      await wait(30)
      plugin.stop()
      await h.close()
      return h.received[h.received.length - 1]!.toString().trim()
    }
    const expectedFor = (lat: number, lon: number): string =>
      new AisEncode({
        aistype: 18,
        repeat: 0,
        mmsi: MMSI,
        sog: 5 * 1.9438444924574,
        accuracy: 0,
        lon,
        lat,
        cog: (0.5 * 180) / Math.PI,
        hdg: (0.7 * 180) / Math.PI
      }).nmea
    expect(await frameFor(10, 20)).to.equal(expectedFor(10, 20))
    expect(await frameFor(-30, 50)).to.equal(expectedFor(-30, 50))
  })

  it('encodes negative fromCenter (starboard-offset GPS) with correct dimC/dimD', async () => {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    h.selfPathValues['name'] = 'Starboard'
    h.selfPathValues['design.length.value.overall'] = 10
    h.selfPathValues['design.beam.value'] = 4
    h.selfPathValues['sensors.gps.fromBow.value'] = 3
    h.selfPathValues['sensors.gps.fromCenter.value'] = -1
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()

    const expected: string = new AisEncode({
      aistype: 24,
      repeat: 0,
      part: 1,
      mmsi: MMSI,
      dimA: '3',
      // length - fromBow = 10 - 3 = 7
      dimB: '7',
      // beam / 2 + fromCenter = 2 + (-1) = 1
      dimC: '1',
      // beam / 2 - fromCenter = 2 - (-1) = 3
      dimD: '3'
    }).nmea
    expect(h.received.map((b) => b.toString().trim())).to.include(expected)
  })
})

describe('aisreporter heading resolution', () => {
  // Regression cover for the "vessel outline 180 degrees wrong" report:
  // when Signal K has no navigation.headingTrue, the plugin must not let
  // a heading equal to COG be emitted. It should derive a true heading
  // from magnetic + variation, or send the 511 "not available" sentinel.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AisEncode, AisDecode } = require('ggencoder')
  const MMSI = '123456789'

  // Drive one polling tick with the given self-path values and return the
  // first emitted class-B position frame.
  async function emitFrame(nav: Record<string, unknown>): Promise<string> {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    for (const [key, value] of Object.entries(nav)) setNav(h, key, value)
    await wait(30)
    plugin.stop()
    await h.close()
    return (
      h.received
        .map((b) => b.toString().trim())
        .find((p) => p.startsWith('!AIVDM')) ?? ''
    )
  }

  const baseNav = {
    'navigation.position': { latitude: 10, longitude: 20 },
    'navigation.speedOverGround': 5,
    'navigation.courseOverGroundTrue': 0.5
  }

  it('sends hdg = 511 (not COG) when no heading source exists', async () => {
    // Under the original bug a missing heading encoded as COG (28 here),
    // so asserting the not-available sentinel pins the regression directly.
    const decoded = new AisDecode(await emitFrame({ ...baseNav }))
    expect(decoded.hdg).to.equal(511)
  })

  it('uses navigation.headingTrue when present, ignoring magnetic + variation', async () => {
    const nmea = await emitFrame({
      ...baseNav,
      'navigation.headingTrue': 2.0,
      'navigation.headingMagnetic': 1.0,
      'navigation.magneticVariation': 0.1
    })
    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 5 * 1.9438444924574,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: (0.5 * 180) / Math.PI,
      hdg: (2.0 * 180) / Math.PI
    }).nmea
    expect(nmea).to.equal(expected)
  })

  it('derives true heading from magnetic + east variation when headingTrue is absent', async () => {
    const nmea = await emitFrame({
      ...baseNav,
      'navigation.headingMagnetic': 2.0,
      'navigation.magneticVariation': 0.3
    })
    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 5 * 1.9438444924574,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: (0.5 * 180) / Math.PI,
      // true = magnetic + variation (east positive)
      hdg: ((2.0 + 0.3) * 180) / Math.PI
    }).nmea
    expect(nmea).to.equal(expected)
  })

  it('subtracts west (negative) variation when deriving true heading', async () => {
    const nmea = await emitFrame({
      ...baseNav,
      'navigation.headingMagnetic': 2.0,
      'navigation.magneticVariation': -0.3
    })
    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 5 * 1.9438444924574,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: (0.5 * 180) / Math.PI,
      hdg: ((2.0 - 0.3) * 180) / Math.PI
    }).nmea
    expect(nmea).to.equal(expected)
  })

  it('normalizes a derived heading that exceeds one full turn into [0, 360)', async () => {
    // 6.0 rad (≈344°) + 0.5 rad (≈29°) wraps past 360° to ≈12°.
    const nmea = await emitFrame({
      ...baseNav,
      'navigation.headingMagnetic': 6.0,
      'navigation.magneticVariation': 0.5
    })
    const expected: string = new AisEncode({
      aistype: 18,
      repeat: 0,
      mmsi: MMSI,
      sog: 5 * 1.9438444924574,
      accuracy: 0,
      lon: 20,
      lat: 10,
      cog: (0.5 * 180) / Math.PI,
      hdg: (((((6.0 + 0.5) * 180) / Math.PI) % 360) + 360) % 360
    }).nmea
    expect(nmea).to.equal(expected)
  })

  it('sends hdg = 511 when only magnetic heading is known (no variation to true)', async () => {
    const decoded = new AisDecode(
      await emitFrame({
        ...baseNav,
        'navigation.headingMagnetic': 2.0
      })
    )
    expect(decoded.hdg).to.equal(511)
  })

  it('encodes a due-north (0°) heading as 0, not COG', async () => {
    // A 0° heading must encode as a faithful 0 (north), never fall through
    // to COG (28 here).
    const decoded = new AisDecode(
      await emitFrame({ ...baseNav, 'navigation.headingTrue': 0 })
    )
    expect(decoded.hdg).to.equal(0)
  })

  it('encodes a sub-1° heading (truncates toward north) as 0, not COG', async () => {
    // 0.4° → ~0.00698 rad, truncates to 0; must still be a faithful 0.
    const decoded = new AisDecode(
      await emitFrame({
        ...baseNav,
        'navigation.headingTrue': (0.4 * Math.PI) / 180
      })
    )
    expect(decoded.hdg).to.equal(0)
  })
})

describe('aisreporter not-available dynamics (SOG / COG)', () => {
  // Missing speed / course must encode as the AIS "not available" sentinels,
  // never a real-looking 0 that tells aggregators the vessel is stopped and
  // heading due north.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AisDecode } = require('ggencoder')
  const MMSI = '123456789'

  async function emitFrame(nav: Record<string, unknown>): Promise<string> {
    const h = await createHarness()
    h.selfPathValues['mmsi'] = MMSI
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    for (const [key, value] of Object.entries(nav)) setNav(h, key, value)
    await wait(30)
    plugin.stop()
    await h.close()
    return (
      h.received
        .map((b) => b.toString().trim())
        .find((p) => p.startsWith('!AIVDM')) ?? ''
    )
  }

  // Position + heading present so only SOG / COG are exercised per test.
  const position = { latitude: 10, longitude: 20 }

  it('sends SOG = 102.3 (not available) when speed is missing, not 0', async () => {
    const decoded = new AisDecode(
      await emitFrame({
        'navigation.position': position,
        'navigation.courseOverGroundTrue': 0.5,
        'navigation.headingTrue': 0.7
      })
    )
    expect(decoded.sog).to.equal(102.3)
  })

  it('sends COG = 360 (not available) when course is missing, not 0', async () => {
    const decoded = new AisDecode(
      await emitFrame({
        'navigation.position': position,
        'navigation.speedOverGround': 5,
        'navigation.headingTrue': 0.7
      })
    )
    expect(decoded.cog).to.equal(360)
  })

  it('encodes real SOG / COG normally when present (not the sentinels)', async () => {
    // 5 m/s → 9.7 kn; 0.5 rad → 28.6°. Guards against the helpers ever
    // returning the not-available value for real data.
    const decoded = new AisDecode(
      await emitFrame({
        'navigation.position': position,
        'navigation.speedOverGround': 5,
        'navigation.courseOverGroundTrue': 0.5,
        'navigation.headingTrue': 0.7
      })
    )
    expect(decoded.sog).to.equal(9.7)
    expect(decoded.cog).to.equal(28.6)
  })
})

describe('aisreporter — change detection (lat/lon dedup)', () => {
  // The polling tick fires every updaterate ms but emits only when the
  // current lat/lon differs from the last emitted pair. These tests pin
  // each side of the && separately so a future loosening of the guard
  // (e.g. && to ||, or one side hard-wired) is caught.

  it('emits a second frame when only longitude changes', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: false
    })
    await pushPositionInputs(h, { position: { latitude: 10, longitude: 20 } })
    await wait(30)
    await pushPositionInputs(h, { position: { latitude: 10, longitude: 21 } })
    await wait(30)
    plugin.stop()
    await h.close()
    const positionFrames = h.received
      .map((b) => b.toString().trim())
      .filter((p) => p.startsWith('!AIVDM'))
    expect(positionFrames.length).to.equal(2)
  })

  it('emits a second frame when only latitude changes', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: false
    })
    await pushPositionInputs(h, { position: { latitude: 10, longitude: 20 } })
    await wait(30)
    await pushPositionInputs(h, { position: { latitude: 11, longitude: 20 } })
    await wait(30)
    plugin.stop()
    await h.close()
    const positionFrames = h.received
      .map((b) => b.toString().trim())
      .filter((p) => p.startsWith('!AIVDM'))
    expect(positionFrames.length).to.equal(2)
  })

  it('does not emit a second frame when lat and lon are identical', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: false
    })
    await pushPositionInputs(h, { position: { latitude: 10, longitude: 20 } })
    // Let several polling ticks fire while data stays identical.
    await wait(80)
    plugin.stop()
    await h.close()
    const positionFrames = h.received
      .map((b) => b.toString().trim())
      .filter((p) => p.startsWith('!AIVDM'))
    expect(positionFrames.length).to.equal(1)
  })
})

describe('aisreporter — ignores Null-Island and undefined positions', () => {
  it('drops reports with position (0, 0) entirely', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h, {
      position: { latitude: 0, longitude: 0 }
    })
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
  })

  it('drops reports with near-zero position (GPS noise)', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h, {
      position: { latitude: 1e-9, longitude: -1e-9 }
    })
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
  })

  it('drops reports with undefined position', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    setNav(h, 'navigation.speedOverGround', 1)
    setNav(h, 'navigation.courseOverGroundTrue', 0.5)
    setNav(h, 'navigation.headingTrue', 0.7)
    await wait(15)
    setNav(h, 'navigation.position', undefined)
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
  })

  it('still emits reports for valid positions just outside the Null-Island window', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h, {
      position: { latitude: 0.01, longitude: 0.01 }
    })
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.be.at.least(1)
  })
})

describe('aisreporter — gates static on recent dynamic', () => {
  it('does not send any static report before the first dynamic arrives', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Idle'
    h.selfPathValues['communication.callsignVhf'] = 'IDLE'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 0.01
    })
    // Deliberately do NOT push a position. Give the static-interval a
    // generous window to fire repeatedly and confirm it stays silent.
    await wait(60)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
  })

  it('fires static once the first dynamic arrives, then keeps rebroadcasting', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Waking Up'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 0.02
    })
    // Wait through a static-interval cycle with no dynamic → no frames.
    await wait(30)
    expect(h.received.length).to.equal(0)

    // Push a position. Expect: position frame + initial static part 0 +
    // at least one interval rebroadcast.
    await pushPositionInputs(h)
    await wait(80)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.be.at.least(3)
  })
})

describe('aisreporter — legacy config-key migration', () => {
  it('reads the legacy lastpositonupdate key when the corrected one is absent', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      // Old, typo'd key. Expect the plugin to honour it.
      lastpositonupdate: true,
      lastpositonupdaterate: 0.015
    })
    await pushPositionInputs(h)
    await wait(80)
    plugin.stop()
    await h.close()
    // Original position + at least one last-known resend.
    expect(h.received.length).to.be.at.least(2)
  })

  it('prefers the corrected key when both are set', async () => {
    // Sanity: if the corrected key disables the resend, no resends fire
    // even though the legacy key says to enable them.
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999,
      lastpositionupdate: false,
      lastpositonupdate: true,
      lastpositionupdaterate: 0.015,
      lastpositonupdaterate: 0.015
    })
    await pushPositionInputs(h)
    await wait(50)
    plugin.stop()
    await h.close()
    // Only the original position — no resend timer because
    // lastpositionupdate: false wins.
    expect(h.received.length).to.equal(1)
  })

  it('persists the migration via app.savePluginOptions when legacy keys are present', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 999,
      lastpositonupdate: true,
      lastpositonupdaterate: 180
    })
    plugin.stop()
    await h.close()

    expect(h.savedOptions.length).to.equal(1)
    const persisted = h.savedOptions[0]!
    expect(persisted.lastpositionupdate).to.equal(true)
    expect(persisted.lastpositionupdaterate).to.equal(180)
    expect(persisted.othervessels).to.equal(false)
    // Legacy keys stripped from the persisted payload.
    expect(persisted).to.not.have.property('lastpositonupdate')
    expect(persisted).to.not.have.property('lastpositonupdaterate')
  })

  it('does not call savePluginOptions when only the corrected keys are present', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 999,
      lastpositionupdate: true,
      lastpositionupdaterate: 180,
      othervessels: false
    })
    plugin.stop()
    await h.close()
    expect(h.savedOptions.length).to.equal(0)
  })

  it('does not crash when savePluginOptions is absent on older servers', async () => {
    const h = await createHarness()
    delete (h.app as any).savePluginOptions
    const plugin = createPlugin(h.app)
    expect(() =>
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 999,
        staticupdaterate: 999,
        lastpositonupdate: true
      })
    ).to.not.throw()
    plugin.stop()
    await h.close()
  })

  it('surfaces savePluginOptions callback errors through debug (does not throw)', async () => {
    const debugMsgs: string[] = []
    const h = await createHarness()
    h.app.debug = (m: string) => debugMsgs.push(m)
    h.app.savePluginOptions = (_opts: unknown, cb?: (err?: Error) => void) => {
      if (cb) cb(new Error('disk full'))
    }
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 999,
      lastpositonupdate: true
    })
    plugin.stop()
    await h.close()
    expect(debugMsgs.some((m) => m.includes('migration save failed'))).to.equal(
      true
    )
  })
})

describe('aisreporter initial + schema state', () => {
  it('statusMessage returns three empty slots before any frame fires', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 999
    })
    const msg = plugin.statusMessage()
    plugin.stop()
    await h.close()
    expect(msg).to.equal(
      'Last sent messages: position  Static part 0:  Static part 1: '
    )
  })

  it('schema advertises the corrected lastpositionupdate keys', () => {
    const plugin = createPlugin({
      getSelfPath: () => undefined,
      error: () => undefined,
      debug: () => undefined
    })
    const schema = plugin.schema
    expect(schema.type).to.equal('object')

    const eps = schema.properties.endpoints
    expect(eps.type).to.equal('array')
    expect(eps.title).to.equal('UDP endpoints to send updates')
    expect(eps.items.required).to.deep.equal(['ipaddress', 'port'])
    expect(eps.items.properties.ipaddress.default).to.equal('0.0.0.0')
    expect(eps.items.properties.port.default).to.equal(12345)
    expect(eps.items.properties.port.title).to.equal('Port')

    expect(schema.properties.updaterate).to.deep.include({
      type: 'number',
      title: 'Position Update Rate (s)',
      default: 60
    })
    expect(schema.properties.staticupdaterate).to.deep.include({
      type: 'number',
      title: 'Static Update Rate (s)',
      default: 360
    })
    expect(schema.properties.lastpositionupdaterate).to.deep.include({
      type: 'number',
      default: 180
    })
    expect(schema.properties.lastpositionupdate).to.deep.include({
      type: 'boolean',
      default: false
    })
    // Typo'd keys are no longer advertised in the schema; they're still
    // accepted at runtime via the migration path but the UI should only
    // show the corrected names.
    expect(schema.properties).to.not.have.property('lastpositonupdate')
    expect(schema.properties).to.not.have.property('lastpositonupdaterate')
  })
})

describe('aisreporter lastpositionupdate timer lifecycle', () => {
  it('clears the prior last-position timer before arming a new one on each fresh position', async () => {
    // Spy on setInterval/clearInterval to prove the clearInterval on a
    // prior timer id is actually invoked before the second setInterval.
    const origSetInterval = global.setInterval
    const origClearInterval = global.clearInterval
    const armedIds: NodeJS.Timeout[] = []
    const clearedIds: NodeJS.Timeout[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      const id = origSetInterval(fn, ms)
      armedIds.push(id)
      return id
    }) as typeof global.setInterval
    global.clearInterval = ((id: NodeJS.Timeout) => {
      clearedIds.push(id)
      return origClearInterval(id)
    }) as typeof global.clearInterval

    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999,
        lastpositionupdate: true,
        lastpositionupdaterate: 0.02
      })
      const armedBefore = armedIds.length
      await pushPositionInputs(h, {
        position: { latitude: 10, longitude: 20 }
      })
      await wait(30)
      const firstLastPosTimer = armedIds[armedIds.length - 1]!
      await pushPositionInputs(h, {
        position: { latitude: 40, longitude: 50 }
      })
      await wait(30)
      plugin.stop()
      await h.close()

      // Two setInterval calls for last-position (one per onValue), plus
      // the static-interval armed at start. Confirm the first
      // last-position timer id was cleared by the second onValue.
      expect(armedIds.length).to.be.greaterThan(armedBefore + 1)
      expect(clearedIds).to.include(firstLastPosTimer)
    } finally {
      global.setInterval = origSetInterval
      global.clearInterval = origClearInterval
    }
  })
})

describe('aisreporter — STATIC_MAX_STALE_MS inactivity gate', () => {
  it('stops rebroadcasting static reports once the last dynamic is older than 10 minutes', async () => {
    const origNow = Date.now
    try {
      const t0 = origNow()
      let clock = t0
      // Freeze Date.now while the first dynamic is captured so
      // lastDynamicAt lands on our controlled epoch.
      Date.now = () => clock

      const h = await createHarness()
      h.selfPathValues['name'] = 'Stale'
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 0.02,
        lastpositionupdate: false
      })
      await pushPositionInputs(h)
      await wait(30)
      // Frames so far: position + first-dynamic static part 0 plus
      // at least one interval rebroadcast.
      const beforeStale = h.received.length
      expect(beforeStale).to.be.at.least(2)

      // Jump the clock past STATIC_MAX_STALE_MS (10 min). The static
      // interval keeps ticking every 20 ms but the gate should refuse
      // to send any further frame.
      clock = t0 + 10 * 60 * 1000 + 1
      // Drain any UDP packet that was already in flight at the moment
      // the clock flipped — socket.send is async and the receiver may
      // not have seen it yet.
      await wait(40)
      const frozen = h.received.length
      // Second window: every interval tick here sees the stale clock
      // and must bail. Frame count should not change.
      await wait(80)
      plugin.stop()
      await h.close()

      expect(h.received.length).to.equal(frozen)
    } finally {
      Date.now = origNow
    }
  })
})

describe('aisreporter — default rate fallbacks', () => {
  it('applies staticupdaterate default of 360s when the prop is omitted', async () => {
    const origSetInterval = global.setInterval
    const delays: number[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }]
      })
      plugin.stop()
      await h.close()
      // Static interval is the only one armed at start() time.
      expect(delays).to.include(360 * 1000)
    } finally {
      global.setInterval = origSetInterval
    }
  })

  it('applies lastpositionupdaterate default of 180s when the prop is omitted', async () => {
    const origSetInterval = global.setInterval
    const delays: number[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999,
        lastpositionupdate: true
      })
      await pushPositionInputs(h)
      await wait(30)
      plugin.stop()
      await h.close()
      expect(delays).to.include(180 * 1000)
    } finally {
      global.setInterval = origSetInterval
    }
  })
})

describe('aisreporter — start() failure surfaces through statusMessage', () => {
  it('statusMessage reports the misconfiguration when mmsi is missing', () => {
    const plugin = createPlugin({
      getSelfPath: () => undefined,
      error: () => undefined,
      debug: () => undefined
    })
    plugin.start({})
    expect(plugin.statusMessage()).to.include('mmsi missing')
    expect(plugin.started).to.equal(false)
  })

  it('statusMessage reports the failure when getSelfPath is unavailable', () => {
    const plugin = createPlugin({
      error: () => undefined,
      debug: () => undefined
    })
    plugin.start({})
    expect(plugin.statusMessage()).to.include('app.getSelfPath')
    expect(plugin.started).to.equal(false)
  })

  it('clears the start-error message after a successful restart', async () => {
    const h = await createHarness()
    delete h.selfPathValues['mmsi']
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }]
    })
    expect(plugin.statusMessage()).to.include('mmsi missing')

    h.selfPathValues['mmsi'] = '123456789'
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    expect(plugin.statusMessage()).to.not.include('mmsi missing')
  })
})

describe('aisreporter — endpoint sanitization', () => {
  it('drops endpoints whose port is out of the 1..65535 range', async () => {
    const h = await createHarness()
    const errors: string[] = []
    h.app.error = (m: string) => errors.push(m)
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [
        { ipaddress: '127.0.0.1', port: h.port },
        { ipaddress: '127.0.0.1', port: 0 },
        { ipaddress: '127.0.0.1', port: 99999 },
        { ipaddress: '127.0.0.1', port: -1 }
      ],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()
    // Only the valid endpoint received the AIS frame.
    expect(h.received.length).to.be.at.least(1)
    // Three invalid ports each logged once at start time.
    expect(
      errors.filter((m) => m.includes('invalid port')).length
    ).to.be.at.least(3)
  })

  it('drops endpoints with an invalid ipaddress (wrong type, empty, CR/LF)', async () => {
    const h = await createHarness()
    const errors: string[] = []
    h.app.error = (m: string) => errors.push(m)
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [
        { ipaddress: 12345, port: 12345 },
        { ipaddress: '', port: 12345 },
        { ipaddress: '127.0.0.1\r\n.evil', port: 12345 }
      ],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.equal(0)
    expect(
      errors.filter((m) => m.includes('invalid ipaddress')).length
    ).to.equal(3)
  })

  it('drops non-object endpoint entries', async () => {
    const h = await createHarness()
    const errors: string[] = []
    h.app.error = (m: string) => errors.push(m)
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [null, 'oops', 42, { ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(40)
    plugin.stop()
    await h.close()
    expect(h.received.length).to.be.at.least(1)
    expect(errors.filter((m) => m.includes('not an object')).length).to.equal(3)
  })
})

describe('aisreporter — rate sanitization', () => {
  it('falls back to default when updaterate is NaN', async () => {
    const origSetInterval = global.setInterval
    const delays: number[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: NaN,
        staticupdaterate: 999
      })
      plugin.stop()
      await h.close()
      // Two intervals armed at start: dynamic (default 60s) and static (999s).
      expect(delays).to.include(60 * 1000)
    } finally {
      global.setInterval = origSetInterval
    }
  })

  it('falls back to default when staticupdaterate is negative', async () => {
    const origSetInterval = global.setInterval
    const delays: number[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: -42
      })
      plugin.stop()
      await h.close()
      expect(delays).to.include(360 * 1000)
    } finally {
      global.setInterval = origSetInterval
    }
  })

  it('falls back to default when lastpositionupdaterate is a string', async () => {
    const origSetInterval = global.setInterval
    const delays: number[] = []
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    try {
      const h = await createHarness()
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999,
        lastpositionupdate: true,
        lastpositionupdaterate: '180' as unknown as number
      })
      await pushPositionInputs(h)
      await wait(30)
      plugin.stop()
      await h.close()
      expect(delays).to.include(180 * 1000)
    } finally {
      global.setInterval = origSetInterval
    }
  })
})

describe('aisreporter plugin falls through its defensive branches', () => {
  it('uses console.error when app.error is missing and mmsi is absent', () => {
    const origErr = console.error
    const errors: string[] = []
    console.error = (m: string) => errors.push(m)
    try {
      const plugin = createPlugin({
        getSelfPath: () => undefined
      })
      plugin.start({})
    } finally {
      console.error = origErr
    }
    expect(errors[0]).to.include('mmsi missing')
  })

  it('uses console.error / console.log for error + debug when the app omits them', async () => {
    const origErr = console.error
    const origLog = console.log
    console.error = () => undefined
    console.log = () => undefined
    try {
      const h = await createHarness()
      delete (h.app as any).error
      delete (h.app as any).debug
      const plugin = createPlugin(h.app)
      plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
        updaterate: 0.01,
        staticupdaterate: 999
      })
      await pushPositionInputs(h)
      await wait(30)
      plugin.stop()
      await h.close()
    } finally {
      console.error = origErr
      console.log = origLog
    }
  })

  it('stop() is safe to call even when start() was never called', () => {
    const plugin = createPlugin({
      getSelfPath: () => '123456789',
      error: () => undefined,
      debug: () => undefined
    })
    expect(() => plugin.stop()).to.not.throw()
  })

  it('start() with no endpoints key in props does not throw on subsequent position', async () => {
    const h = await createHarness()
    const plugin = createPlugin(h.app)
    // Deliberately omit `endpoints` — simulates a user saving config
    // through the web UI without populating the endpoints array.
    plugin.start({
      updaterate: 0.01,
      staticupdaterate: 999
    })
    // Pushing a position exercises the onValue handler that calls
    // cfg.endpoints.forEach; also exercises sendStaticPart0/1 paths.
    h.selfPathValues['name'] = 'NoEndpoints'
    await pushPositionInputs(h)
    await wait(30)
    plugin.stop()
    await h.close()
    // Nothing was configured to receive, so nothing was sent.
    expect(h.received.length).to.equal(0)
  })

  it('logs the destination ip:port when a UDP send fails', async () => {
    const h = await createHarness()
    const errors: string[] = []
    h.app.error = (m: string) => errors.push(m)
    // A socket without SO_BROADCAST may not send to the broadcast address:
    // a failure on the send callback that doesn't depend on the network.
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '255.255.255.255', port: 12345 }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(150)
    plugin.stop()
    await h.close()
    expect(
      errors.some((m) => m.includes('send to 255.255.255.255:12345 failed:'))
    ).to.equal(true)
  })

  it('stop() clears the lastMessages status slots so a subsequent start() starts fresh', async () => {
    const h = await createHarness()
    h.selfPathValues['name'] = 'Clearable'
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 0.01,
      staticupdaterate: 999
    })
    await pushPositionInputs(h)
    await wait(30)
    // After a run, statusMessage has content in every slot.
    expect(plugin.statusMessage()).to.not.equal(
      'Last sent messages: position  Static part 0:  Static part 1: '
    )
    plugin.stop()
    await h.close()
    // After stop(), slots are blank again — no stale frames carried
    // over into the next run.
    expect(plugin.statusMessage()).to.equal(
      'Last sent messages: position  Static part 0:  Static part 1: '
    )
  })
})

describe('aisreporter other vessels', () => {
  const NMEA2000 = (pgn: number) => ({
    label: 'n2k',
    type: 'NMEA2000',
    pgn,
    src: '43'
  })
  const VDM = { label: 'ttyUSB0', type: 'NMEA0183', sentence: 'VDM' }

  // A target's node as the server holds it: the class and static data
  // stamped as received over NMEA 2000.
  const node = (
    mmsi: string,
    aisClass: string,
    timestamp: string,
    extra: Record<string, unknown> = {}
  ) => ({
    mmsi,
    sensors: {
      ais: {
        class: {
          value: aisClass,
          $source: 'n2k.43',
          pgn: aisClass === 'A' ? 129038 : 129039,
          timestamp
        }
      }
    },
    ...extra
  })

  interface Message {
    context: string
    source: unknown
    $source?: string
    timestamp: string
    values: Record<string, unknown>
  }

  const message = (
    context: string,
    source: unknown,
    timestamp: string,
    values: Record<string, unknown> = {},
    $source = 'n2k.43'
  ): Message => ({
    context,
    source,
    $source,
    timestamp,
    values: {
      'navigation.position': { latitude: -22.3, longitude: 166.4 },
      'navigation.speedOverGround': 5,
      ...values
    }
  })

  async function harness(
    options: Record<string, unknown> = {},
    setup: (h: Harness) => void = () => undefined
  ) {
    const h = await createHarness()
    setup(h)
    const plugin = createPlugin(h.app)
    plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: h.port }],
      updaterate: 999,
      staticupdaterate: 999,
      othervessels: true,
      othervesselsstaticupdaterate: 999,
      ...options
    })
    // As the server does: one callback per path value, to the
    // subscriptions of that context and path, then the model is stored.
    const deliver = (m: Message, stored: unknown) => {
      for (const [path, value] of Object.entries(m.values)) {
        for (const subscription of h.subscriptions) {
          const prefix = subscription.context.replace('.*', '.')
          if (
            subscription.active &&
            m.context.startsWith(prefix) &&
            subscription.paths.includes(path)
          ) {
            subscription.callback({
              context: m.context,
              updates: [
                {
                  source: m.source,
                  $source: m.$source,
                  timestamp: m.timestamp,
                  values: [{ path, value }]
                }
              ]
            })
          }
        }
      }
      h.pathValues[m.context] = stored
    }
    const decoded = () => {
      const { AisDecode } = require('ggencoder')
      const session = {}
      return h.received
        .map((b) => new AisDecode(b.toString().trim(), session))
        .filter((d: any) => d.valid)
    }
    // Wait for the datagrams, bounded, instead of a fixed snapshot.
    const sent = async (until: (d: any[]) => boolean = () => false) => {
      const deadline = Date.now() + 500
      await wait(20)
      while (!until(decoded()) && Date.now() < deadline) await wait(10)
      return decoded()
    }
    const done = async () => {
      plugin.stop()
      await h.close()
    }
    return { h, plugin, deliver, sent, done }
  }

  const A = 'vessels.urn:mrn:imo:mmsi:227006760'
  const B = 'vessels.urn:mrn:imo:mmsi:503123456'
  const now = () => new Date().toISOString()

  it('subscribes to every source of positions and their messages, for vessels and atons', async () => {
    const t = await harness()
    await t.done()
    expect(
      t.h.subscriptions.map((s) => [s.context, s.sourcePolicy, s.paths[0]])
    ).to.deep.equal([
      ['vessels.*', 'all', 'navigation.position'],
      ['atons.*', 'all', 'navigation.position']
    ])
    expect(t.h.subscriptions[0]!.paths).to.include('navigation.speedOverGround')
    expect(t.h.subscriptions[1]!.paths).to.include('offPosition')
  })

  // The received sentences come from app.signalk, which is not part of the
  // plugin API. A server without it must still get the own vessel's reports
  // and the targets encoded from the data model.
  it('still reports encoded targets when the server emits no NMEA 0183 sentences', async () => {
    const errors: string[] = []
    const t = await harness({}, (h) => {
      delete (h.app as { signalk?: unknown }).signalk
      h.app.error = (msg: string) => errors.push(msg)
    })
    const ts = now()
    t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
    const decoded = await t.sent((d) => d.length >= 1)
    await t.done()
    expect(decoded.map((d: any) => `${d.aistype}:${d.mmsi}`)).to.include(
      '1:227006760'
    )
    expect(errors.some((msg) => msg.includes('NMEA 0183'))).to.equal(true)
  })

  it('forwards each class A and B report as it comes in, with the speed of its own message', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
    t.deliver(
      message(B, NMEA2000(129039), ts, { 'navigation.speedOverGround': 2 }),
      node('503123456', 'B', ts)
    )
    const decoded = await t.sent((d) => d.length >= 2)
    await t.done()
    const positions = decoded.filter((d: any) => [1, 18].includes(d.aistype))
    expect(positions.map((d: any) => `${d.aistype}:${d.mmsi}`)).to.deep.equal([
      '1:227006760',
      '18:503123456'
    ])
    expect(positions.map((d: any) => d.sog)).to.deep.equal([9.7, 3.9])
  })

  it('sends the first of two reports of a target in one turn, with its own speed', async () => {
    const t = await harness()
    const first = now()
    const second = new Date(Date.now() + 1).toISOString()
    t.deliver(
      message(A, NMEA2000(129038), first),
      node('227006760', 'A', first)
    )
    t.deliver(
      message(A, NMEA2000(129038), second, {
        'navigation.position': { latitude: -22.31, longitude: 166.4 },
        'navigation.speedOverGround': 2
      }),
      node('227006760', 'A', second)
    )
    const decoded = await t.sent()
    await t.done()
    const speeds = decoded
      .filter((d: any) => d.aistype === 1)
      .map((d: any) => Math.round(d.sog * 10) / 10)
    expect(speeds).to.deep.equal([9.7])
  })

  it('sends the same message once when it came over both NMEA 2000 and NMEA 0183', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(
      message(A, NMEA2000(129038), ts, {
        'navigation.position': { latitude: 48.3816333, longitude: 166.4 }
      }),
      node('227006760', 'A', ts)
    )
    t.deliver(
      message(
        A,
        VDM,
        ts,
        {
          'navigation.position': {
            latitude: 48.38163333333333,
            longitude: 166.4
          },
          'navigation.speedOverGround': 9.7 / 1.9438444924574
        },
        'ttyUSB0.AI'
      ),
      node('227006760', 'A', ts)
    )
    const decoded = await t.sent()
    await t.done()
    expect(decoded.filter((d: any) => d.aistype === 1)).to.have.length(1)
  })

  it('sends the first of two sources reporting a target at once, with its own speed', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
    t.deliver(
      message(
        A,
        VDM,
        ts,
        {
          'navigation.position': { latitude: -22.31, longitude: 166.4 },
          'navigation.speedOverGround': 2
        },
        'ttyUSB0.AI'
      ),
      node('227006760', 'A', ts)
    )
    const decoded = await t.sent()
    await t.done()
    const speeds = decoded
      .filter((d: any) => d.aistype === 1)
      .map((d: any) => Math.round(d.sog * 10) / 10)
    expect(speeds).to.deep.equal([9.7])
  })

  it('sends static data again for a target heard after more than ten minutes', async () => {
    const t = await harness()
    const realNow = Date.now
    try {
      const first = now()
      t.deliver(
        message(B, NMEA2000(129039), first),
        node('503123456', 'B', first, { name: 'Moin' })
      )
      await t.sent((d) => d.some((x: any) => x.aistype === 24))
      const offset = 11 * 60 * 1000
      Date.now = () => realNow() + offset
      const later = new Date(Date.now()).toISOString()
      t.deliver(
        message(B, NMEA2000(129039), later),
        node('503123456', 'B', later, { name: 'Moin' })
      )
      const decoded = await t.sent(
        (d) => d.filter((x: any) => x.aistype === 24).length >= 2
      )
      expect(decoded.filter((d: any) => d.aistype === 24)).to.have.length(2)
    } finally {
      Date.now = realNow
      await t.done()
    }
  })

  it('sends one report of a target within a second, whatever it says', async () => {
    const t = await harness()
    const ts = (ms: number) => new Date(Date.now() + ms).toISOString()
    const moored = { 'navigation.state': 'moored' }
    const motoring = { 'navigation.state': 'motoring' }
    t.deliver(
      message(A, NMEA2000(129038), ts(0), moored),
      node('227006760', 'A', ts(0))
    )
    t.deliver(
      message(A, NMEA2000(129038), ts(1), motoring),
      node('227006760', 'A', ts(1))
    )
    t.deliver(
      message(A, NMEA2000(129038), ts(2), moored),
      node('227006760', 'A', ts(2))
    )
    const decoded = await t.sent()
    await t.done()
    expect(
      decoded.filter((d: any) => d.aistype === 1).map((d: any) => d.navstatus)
    ).to.deep.equal([5])
  })

  it('sends static data for a target silent for ten minutes, whenever it was pruned', async () => {
    const t = await harness()
    const realNow = Date.now
    const at = (ms: number) => {
      Date.now = () => realNow() + ms
      return new Date(Date.now()).toISOString()
    }
    try {
      const t0 = at(0)
      t.deliver(
        message(B, NMEA2000(129039), t0),
        node('503123456', 'B', t0, { name: 'Moin' })
      )
      await t.sent((d) => d.some((x: any) => x.aistype === 24))
      // Another target's report prunes just before B's record expires.
      const t1 = at(9 * 60 * 1000 + 50 * 1000)
      t.deliver(message(A, NMEA2000(129038), t1), node('227006760', 'A', t1))
      await t.sent((d) => d.some((x: any) => x.aistype === 1))
      // B heard again 20 s later: no prune runs before it.
      const t2 = at(10 * 60 * 1000 + 10 * 1000)
      t.deliver(
        message(B, NMEA2000(129039), t2),
        node('503123456', 'B', t2, { name: 'Moin' })
      )
      const decoded = await t.sent(
        (d) => d.filter((x: any) => x.aistype === 24).length >= 2
      )
      expect(decoded.filter((d: any) => d.aistype === 24)).to.have.length(2)
    } finally {
      Date.now = realNow
      await t.done()
    }
  })

  it('sends a report again after the clock was set back', async () => {
    const t = await harness()
    const realNow = Date.now
    try {
      const ts = now()
      t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
      await t.sent((d) => d.some((x: any) => x.aistype === 1))
      Date.now = () => realNow() - 60 * 60 * 1000
      const earlier = new Date(Date.now()).toISOString()
      t.deliver(
        message(A, NMEA2000(129038), earlier),
        node('227006760', 'A', earlier)
      )
      const decoded = await t.sent(
        (d) => d.filter((x: any) => x.aistype === 1).length >= 2
      )
      expect(decoded.filter((d: any) => d.aistype === 1)).to.have.length(2)
    } finally {
      Date.now = realNow
      await t.done()
    }
  })

  it('sends the next report of a target, also at the same position', async () => {
    const t = await harness()
    const realNow = Date.now
    try {
      const ts = now()
      t.deliver(
        message(A, NMEA2000(129038), ts, { 'navigation.state': 'moored' }),
        node('227006760', 'A', ts)
      )
      await t.sent((d) => d.some((x: any) => x.aistype === 1))
      Date.now = () => realNow() + 2000
      const later = new Date(Date.now()).toISOString()
      t.deliver(
        message(A, NMEA2000(129038), later, {
          'navigation.state': 'motoring'
        }),
        node('227006760', 'A', later)
      )
      const decoded = await t.sent(
        (d) => d.filter((x: any) => x.aistype === 1).length >= 2
      )
      expect(
        decoded.filter((d: any) => d.aistype === 1).map((d: any) => d.navstatus)
      ).to.deep.equal([5, 0])
    } finally {
      Date.now = realNow
      await t.done()
    }
  })

  it('never reports the own vessel, nor the own MMSI under another context', async () => {
    const t = await harness()
    const ts = now()
    const self = 'vessels.urn:mrn:imo:mmsi:123456789'
    t.deliver(message(self, NMEA2000(129039), ts), node('123456789', 'B', ts))
    const copy = 'vessels.urn:mrn:imo:mmsi:123456789-copy'
    t.deliver(message(copy, NMEA2000(129039), ts), node('123456789', 'B', ts))
    await t.sent()
    await t.done()
    expect(t.h.received).to.deep.equal([])
  })

  it('passes on no report older than three minutes, as a replay on subscribe', async () => {
    const t = await harness()
    const old = new Date(Date.now() - 4 * 60 * 1000).toISOString()
    t.deliver(message(A, NMEA2000(129038), old), node('227006760', 'A', old))
    await t.sent()
    await t.done()
    expect(t.h.received).to.deep.equal([])
  })

  it('leaves out, without any setting, a vessel a plugin brought from the internet', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(
      message(
        B,
        { label: 'signalk-p2p', type: 'p2p' },
        ts,
        {},
        'signalk-p2p.XX'
      ),
      node('503123456', 'B', ts)
    )
    await t.sent()
    await t.done()
    expect(t.h.received).to.deep.equal([])
  })

  it('reports nothing of other vessels when switched off or with no endpoint', async () => {
    const off = await harness({ othervessels: false })
    expect(off.h.bus.listenerCount('nmea0183')).to.equal(0)
    await off.done()
    expect(off.h.subscriptions).to.deep.equal([])
    const nowhere = await harness({ endpoints: [] })
    expect(nowhere.h.bus.listenerCount('nmea0183')).to.equal(0)
    await nowhere.done()
    expect(nowhere.h.subscriptions).to.deep.equal([])
  })

  it('drops a report still waiting when the plugin stops', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
    t.plugin.stop()
    await wait(40)
    await t.h.close()
    expect(t.h.received).to.deep.equal([])
    expect(t.h.subscriptions.every((s) => !s.active)).to.equal(true)
  })

  it('drops a report deferred before a stop, also when the plugin starts again', async () => {
    const t = await harness()
    const ts = now()
    t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
    t.plugin.stop()
    t.plugin.start({
      endpoints: [{ ipaddress: '127.0.0.1', port: t.h.port }],
      updaterate: 999,
      staticupdaterate: 999,
      othervessels: true,
      othervesselsstaticupdaterate: 999
    })
    await t.sent()
    await t.done()
    expect(t.h.received).to.deep.equal([])
  })

  it('sends static data with the first report and on the static timer, and counts the target', async () => {
    const t = await harness({ othervesselsstaticupdaterate: 0.03 })
    const ts = now()
    t.deliver(
      message(B, NMEA2000(129039), ts),
      node('503123456', 'B', ts, { name: 'Moin' })
    )
    const decoded = await t.sent(
      (d) => d.filter((x: any) => x.aistype === 24).length >= 2
    )
    const status = t.plugin.statusMessage()
    await t.done()
    const statics = decoded.filter((d: any) => d.aistype === 24)
    expect(statics.length).to.be.at.least(2)
    expect(statics[0].shipname).to.equal('MOIN')
    expect(status).to.contain(
      'Other vessels: 1 reported in the last 10 minutes'
    )
  })

  it('falls back to the default for an interval longer than setInterval takes', async () => {
    const delays: number[] = []
    const origSetInterval = global.setInterval
    global.setInterval = ((fn: () => void, ms: number) => {
      delays.push(ms)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    let t: Awaited<ReturnType<typeof harness>>
    try {
      t = await harness({ othervesselsstaticupdaterate: 1e10 })
    } finally {
      global.setInterval = origSetInterval
    }
    try {
      // The other vessels' static timer runs at its default of 360 s.
      expect(delays).to.include(360 * 1000)
      expect(delays.every((ms) => ms <= 2147483647)).to.equal(true)
      const ts = now()
      t.deliver(
        message(B, NMEA2000(129039), ts),
        node('503123456', 'B', ts, { name: 'Moin' })
      )
      const decoded = await t.sent()
      // Only the first report's static data, no timer firing every 1 ms.
      expect(decoded.filter((d: any) => d.aistype === 24)).to.have.length(1)
    } finally {
      await t.done()
    }
  })

  it('is off, and written down as off, for a setup saved before the option existed', async () => {
    const saved = await harness({ othervessels: undefined })
    expect(saved.h.bus.listenerCount('nmea0183')).to.equal(0)
    await saved.done()
    expect(saved.h.subscriptions).to.deep.equal([])
    expect(saved.h.savedOptions.map((o) => o.othervessels)).to.deep.equal([
      false
    ])
    // Without endpoints it reports nowhere: the form keeps its default.
    const unset = await harness({ othervessels: undefined, endpoints: [] })
    await unset.done()
    expect(unset.h.savedOptions).to.deep.equal([])
  })

  describe('NMEA 0183 AIS sentences', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AisEncode } = require('ggencoder')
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
    const staticVoyage = [
      '!AIVDM,2,1,3,B,55P5TL01VIaAL@7WKO@mBplU@<PDhh000000001S;AJ::4A80?4i@E53,0*3E',
      '!AIVDM,2,2,3,B,1@0000000000000,2*55'
    ]
    const lines = (t: Awaited<ReturnType<typeof harness>>) =>
      t.h.received.map((b) => b.toString().trim())

    it('forwards each received sentence as it is, every fragment, without its tag block', async () => {
      const t = await harness()
      t.h.bus.emit('nmea0183', `\\s:rcv1*5A\\${classA}`)
      for (const line of staticVoyage) t.h.bus.emit('nmea0183', line)
      await t.sent((d) => d.length >= 2)
      await t.done()
      expect(lines(t)).to.deep.equal([classA, ...staticVoyage])
    })

    it('forwards no own vessel, no own MMSI and no other sentence', async () => {
      const t = await harness()
      const own = new AisEncode({
        aistype: 1,
        repeat: 0,
        mmsi: '123456789',
        lat: 1,
        lon: 2,
        sog: 0,
        cog: 0,
        hdg: 511,
        navstatus: 0
      }).nmea as string
      t.h.bus.emit('nmea0183', own)
      t.h.bus.emit('nmea0183', classA.replace('VDM', 'VDO'))
      t.h.bus.emit(
        'nmea0183',
        '$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A'
      )
      await t.sent()
      await t.done()
      expect(t.h.received).to.deep.equal([])
    })

    it('forwards no message of the own MMSI in several sentences, and the next one again', async () => {
      const t = await harness()
      const own = new AisEncode({
        aistype: 5,
        repeat: 0,
        mmsi: '123456789',
        shipname: 'OWN SHIP',
        callsign: 'OWN'
      }).nmea as string
      const payload = own.split(',')[5]!
      const own1 = withChecksum(`AIVDM,2,1,7,A,${payload.slice(0, 40)},0`)
      const own2 = withChecksum(`AIVDM,2,2,7,A,${payload.slice(40)},2`)
      // Another receiver's report comes in between.
      for (const line of [own1, classA, own2, ...staticVoyage, own1, own2]) {
        t.h.bus.emit('nmea0183', line)
      }
      await t.sent((d) => d.length >= 2)
      await t.done()
      expect(lines(t)).to.deep.equal([classA, ...staticVoyage])
    })

    it('forwards no message in several sentences with one lost, damaged or late', async () => {
      const t = await harness()
      const [first, second] = staticVoyage as [string, string]
      const realNow = Date.now
      try {
        // The first sentence lost.
        t.h.bus.emit('nmea0183', second)
        // The last sentence damaged.
        t.h.bus.emit('nmea0183', first)
        t.h.bus.emit('nmea0183', second.replace(/\*..$/, '*00'))
        // The last sentence too late.
        t.h.bus.emit('nmea0183', first)
        Date.now = () => realNow() + 3000
        t.h.bus.emit('nmea0183', second)
      } finally {
        Date.now = realNow
      }
      await t.sent()
      await t.done()
      expect(t.h.received).to.deep.equal([])
    })

    // A type 5 message of an MMSI split into sentences, on one id.
    const split = (mmsi: string, name: string, sizes: number[]) => {
      const nmea = new AisEncode({
        aistype: 5,
        repeat: 0,
        mmsi,
        shipname: name,
        callsign: 'CALL'
      }).nmea as string
      const fields = nmea.split(',')
      const payload = fields[5]!
      const fill = fields[6]!.split('*')[0]
      let start = 0
      return sizes.map((size, i) => {
        const part = payload.slice(start, start + size)
        start += size
        const last = i === sizes.length - 1
        return withChecksum(
          `AIVDM,${sizes.length},${i + 1},4,A,${part},${last ? fill : 0}`
        )
      })
    }

    it('joins no sentences of two messages on one id', async () => {
      const t = await harness()
      const [x1, x2] = split('227006760', 'XRAY', [40, 31])
      const [y1, y2] = split('503123456', 'YANKEE', [40, 31])
      const [, z2, z3] = split('244000000', 'ZULU', [25, 25, 21])
      // Interleaved on one id; then a first sentence whose second was lost,
      // followed by the rest of a message in three.
      for (const line of [x1, y1, x2, y2, x1, z2, z3]) {
        t.h.bus.emit('nmea0183', line!)
      }
      await t.sent()
      await t.done()
      expect(t.h.received).to.deep.equal([])
    })

    it('forwards a message in three sentences once when it came over two connections', async () => {
      const t = await harness()
      const parts = split('244000000', 'ZULU', [25, 25, 21])
      for (const line of parts.flatMap((part) => [part, part])) {
        t.h.bus.emit('nmea0183', line)
      }
      await t.sent((d) => d.length >= 1)
      await t.done()
      expect(lines(t)).to.deep.equal(parts)
    })

    it('lets a held sentence expire when the clock is set back', async () => {
      const t = await harness()
      const [x1, x2] = split('227006760', 'XRAY', [40, 31])
      const realNow = Date.now
      try {
        t.h.bus.emit('nmea0183', x1!)
        Date.now = () => realNow() - 60 * 60 * 1000
        t.h.bus.emit('nmea0183', x2!)
      } finally {
        Date.now = realNow
      }
      await t.sent()
      await t.done()
      expect(t.h.received).to.deep.equal([])
    })

    it('forwards a message in several sentences once when it came over two connections', async () => {
      const t = await harness()
      const [first, second] = staticVoyage as [string, string]
      for (const line of [first, first, second, second]) {
        t.h.bus.emit('nmea0183', line)
      }
      await t.sent((d) => d.length >= 1)
      await t.done()
      expect(lines(t)).to.deep.equal(staticVoyage)
    })

    it('forwards no sentence older than three minutes by its tag block', async () => {
      const t = await harness()
      const seconds = (ms: number) => Math.floor(ms / 1000)
      const classB = new AisEncode({
        aistype: 18,
        repeat: 0,
        mmsi: '503123456',
        lat: -22.2,
        lon: 166.3,
        sog: 3,
        cog: 90,
        hdg: 511
      }).nmea as string
      const old = seconds(Date.now() - 4 * 60 * 1000)
      t.h.bus.emit('nmea0183', `\\c:${old}*00\\${classA}`)
      t.h.bus.emit('nmea0183', `\\c:${seconds(Date.now())}*00\\${classB}`)
      await t.sent((d) => d.length >= 1)
      await t.done()
      expect(lines(t)).to.deep.equal([classB])
    })

    it('sends a report that came as a sentence once, not encoded again from the data model', async () => {
      const t = await harness()
      const ts = now()
      // The server emits the sentence before it parses it.
      t.h.bus.emit('nmea0183', classA)
      t.deliver(
        message(A, VDM, ts, {}, 'ttyUSB0.AI'),
        node('227006760', 'A', ts)
      )
      await t.sent()
      await t.done()
      expect(lines(t)).to.deep.equal([classA])
    })

    it('sends a transmission once that came over NMEA 2000 first', async () => {
      const t = await harness()
      const ts = now()
      t.deliver(message(A, NMEA2000(129038), ts), node('227006760', 'A', ts))
      await t.sent((d) => d.some((x: any) => x.aistype === 1))
      t.h.bus.emit('nmea0183', classA)
      const decoded = await t.sent()
      await t.done()
      expect(decoded.filter((d: any) => d.aistype === 1)).to.have.length(1)
      expect(lines(t)).to.not.include(classA)
    })

    it('counts a target forwarded as a sentence among the reported ones', async () => {
      const t = await harness()
      t.h.bus.emit('nmea0183', classA)
      await t.sent((d) => d.length >= 1)
      const status = t.plugin.statusMessage()
      await t.done()
      expect(status).to.contain(
        'Other vessels: 1 reported in the last 10 minutes'
      )
    })

    it('sends nothing after a stop, even if the listener stays', async () => {
      const t = await harness({}, (h) => {
        h.bus.removeListener = () => h.bus
      })
      t.plugin.stop()
      t.plugin.start({
        endpoints: [{ ipaddress: '127.0.0.1', port: t.h.port }],
        updaterate: 999,
        staticupdaterate: 999,
        othervessels: false
      })
      t.h.bus.emit('nmea0183', classA)
      await t.sent()
      await t.done()
      expect(t.h.received).to.deep.equal([])
    })

    it('takes a second report of an MMSI as new from one second on', async () => {
      const t = await harness()
      const realNow = Date.now
      const start = realNow()
      try {
        Date.now = () => start
        t.h.bus.emit('nmea0183', classA)
        Date.now = () => start + 999
        t.h.bus.emit('nmea0183', classA)
        Date.now = () => start + 1000
        t.h.bus.emit('nmea0183', classA)
        Date.now = realNow
        await t.sent((d) => d.length >= 2)
        expect(lines(t)).to.deep.equal([classA, classA])
      } finally {
        Date.now = realNow
        await t.done()
      }
    })

    it('listens no more once stopped', async () => {
      const t = await harness()
      await t.done()
      expect(t.h.bus.listenerCount('nmea0183')).to.equal(0)
    })
  })

  it('asks to switch off an AIS forwarder that runs alongside', async () => {
    const t = await harness({}, (h) => {
      h.enabledPlugins.push(
        { id: 'ais-forwarder', name: 'AIS Forwarder' },
        { id: 'anchoralarm', name: 'Anchor Alarm' }
      )
    })
    await wait(10)
    const status = t.plugin.statusMessage()
    await t.done()
    expect(status).to.match(
      /^Switch off AIS Forwarder, which also forwards the received AIS/
    )
    expect(t.plugin.statusMessage()).to.not.contain('Switch off')
  })

  it('looks for AIS forwarders again, as they start or stop', async () => {
    const timers = new Map<number, () => void>()
    const origSetInterval = global.setInterval
    const origSetTimeout = global.setTimeout
    global.setInterval = ((fn: () => void, ms: number) => {
      timers.set(ms, fn)
      return origSetInterval(fn, ms)
    }) as typeof global.setInterval
    global.setTimeout = ((fn: () => void, ms: number) => {
      if (ms === 60 * 1000) timers.set(ms, fn)
      return origSetTimeout(fn, ms)
    }) as typeof global.setTimeout
    let t: Awaited<ReturnType<typeof harness>>
    try {
      t = await harness()
    } finally {
      global.setInterval = origSetInterval
      global.setTimeout = origSetTimeout
    }
    try {
      await wait(10)
      expect(t.plugin.statusMessage()).to.not.contain('Switch off')
      t.h.enabledPlugins.push({
        id: 'ais-n2k-to-0183-forwarder',
        name: 'AIS N2K to 0183'
      })
      timers.get(60 * 1000)!()
      await wait(10)
      expect(t.plugin.statusMessage()).to.match(/^Switch off AIS N2K to 0183/)
      t.h.enabledPlugins.length = 0
      timers.get(10 * 60 * 1000)!()
      await wait(10)
      expect(t.plugin.statusMessage()).to.not.contain('Switch off')
    } finally {
      await t.done()
    }
  })

  it('names no forwarder on a server without feature discovery', async () => {
    const t = await harness({}, (h) => {
      delete h.app.getFeatures
    })
    await wait(10)
    const status = t.plugin.statusMessage()
    await t.done()
    expect(status).to.not.contain('Switch off')
  })
})
