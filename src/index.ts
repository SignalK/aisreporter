/*
 * Copyright 2016 Teppo Kurki <teppo.kurki@iki.fi>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { AisEncode } from 'ggencoder'
import * as dgram from 'dgram'
import type {
  Context,
  Delta,
  Path,
  Plugin,
  Position,
  ServerAPI
} from '@signalk/server-api'
import {
  ATON_MESSAGE_PATHS,
  VESSEL_MESSAGE_PATHS,
  isReceivedReport,
  messageKey,
  positionReport,
  positionReportOf,
  readTarget,
  staticReport,
  type Report,
  type TargetKind
} from './othervessels'
import { AddressBook } from './addresses'
import { receivedSentence, type ReceivedSentence } from './sentences'

// Some GPS / chartplotter sources emit (0, 0) as a sentinel when they
// have no fix (e.g. while powering down), and Signal K has no explicit
// validity flag. Treat a near-zero pair as "no position" so aggregators
// don't see the vessel parked at Null Island. 1e-6 degrees is ~11 cm
// at the equator — anything below that is GPS-noise around zero, not a
// real fix.
const NULL_ISLAND_EPSILON_DEG = 1e-6
function isNullIsland(position: Position): boolean {
  return (
    Math.abs(position.latitude) < NULL_ISLAND_EPSILON_DEG &&
    Math.abs(position.longitude) < NULL_ISLAND_EPSILON_DEG
  )
}

// Maximum age of the last dynamic (position) reading before static
// reports stop firing. An idle server without a GPS feed must not keep
// pinging aggregators with ghost static data.
const STATIC_MAX_STALE_MS = 10 * 60 * 1000

// A position report older than this is not passed on: a replay of cached
// values on subscribe, or a log played back, is not what the receiver
// hears now.
const MAX_REPORT_AGE_MS = 3 * 60 * 1000
// A station sends a position report at most every two seconds: a second
// report of an MMSI within this time is one transmission heard twice, as
// by two receivers, or one transponder over both NMEA 2000 and NMEA 0183.
// It goes out once.
const SAME_TRANSMISSION_MS = 1000
// Plugins that forward the received AIS too: running alongside the other
// vessels' reports, they would send every report a second time.
const AIS_FORWARDERS: ReadonlySet<string> = new Set([
  'ais-forwarder',
  'ais-forwarder-peafy',
  'ais-n2k-to-0183-forwarder',
  'signalk-ais-forwarder'
])
// When to look for them again: at the server's start, the plugins that start
// later are not listed yet, and the user may switch one off at any time.
const FORWARDER_RECHECK_MS = 60 * 1000
const FORWARDER_CHECK_MS = 10 * 60 * 1000
// The sentences of one message come in back to back: a message not whole
// within this time lost one.
const FRAGMENT_WAIT_MS = 2 * 1000
// The server emits each NMEA 0183 sentence it receives under this event,
// before parsing it, on app.signalk as on app. The plugin's copy of app
// does not bind removeListener, so a listener there would outlive a stop.
const SENTENCE_EVENT = 'nmea0183'
interface SentenceEvents {
  on(event: typeof SENTENCE_EVENT, listener: (line: unknown) => void): unknown
  removeListener(
    event: typeof SENTENCE_EVENT,
    listener: (line: unknown) => void
  ): unknown
}
// How often the record of reported targets is pruned, apart from the
// static timer, which may run seldom.
const PRUNE_INTERVAL_MS = 60 * 1000
// setInterval takes at most a signed 32-bit delay in milliseconds; Node
// runs a longer one after 1 ms.
const MAX_TIMER_SECONDS = Math.floor(2147483647 / 1000)

// AIS "not available" sentinels for a type-18 report's SOG and COG fields.
// When Signal K lacks a value the plugin must send the spec sentinel:
// ggencoder otherwise leaves the field at zero (SOG 0 kn = "stopped",
// COG 0° = "due north"), which lies to aggregators. The values below are
// the decoded forms; ggencoder scales them to the on-the-wire sentinels
// (SOG raw 1023, COG raw 3600).

// SOG field: 10-bit, 0.1 kn units. Signal K speed is m/s; 102.3 kn → 1023.
const AIS_SOG_NOT_AVAILABLE_KN = 102.3

// COG field: 12-bit, 0.1 deg units. 360 deg → raw 3600.
const AIS_COG_NOT_AVAILABLE_DEG = 360

// True-heading field: 9-bit integer degrees with 511 reserved for "not
// available". A Class B target with no heading sensor is expected to report
// 511; we send it explicitly when Signal K has no true heading so
// aggregators orient the vessel by a real heading or not at all, never by a
// fabricated course.
const AIS_HEADING_NOT_AVAILABLE = 511

// Earlier schema versions persisted these typo'd keys, so existing
// users have them baked into their `plugin-config-data/aisreporter.json`.
// We publish the corrected keys, read either spelling (new wins), and —
// on servers that support app.savePluginOptions — rewrite the config
// in-place so persisted settings migrate without user input.
const LEGACY_KEYS: Readonly<Record<string, string>> = {
  lastpositonupdate: 'lastpositionupdate',
  lastpositonupdaterate: 'lastpositionupdaterate'
}

// Keep operator-typo configs (NaN, negatives, strings) from arming a
// pathologically tight setInterval that hammers aggregators. A 0 from
// the schema is treated as "use default" rather than "send constantly".
function sanitizeRateSeconds(value: unknown, defaultSeconds: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMER_SECONDS
  ) {
    return defaultSeconds
  }
  return value
}

// Drop endpoints whose ipaddress or port can't be safely passed to
// dgram.send. The schema only types these loosely (string + number); a
// hand-edited config file or future schema relaxation could let through
// objects, empty strings, fractional ports, or values containing
// CR/LF that would smear the log lines we emit alongside each send.
function sanitizeEndpoints(
  endpoints: unknown,
  warn: (msg: string) => void
): Endpoint[] {
  if (!Array.isArray(endpoints)) return []
  const result: Endpoint[] = []
  for (const ep of endpoints) {
    if (!ep || typeof ep !== 'object') {
      warn(
        `aisreporter: ignoring endpoint, not an object: ${JSON.stringify(ep)}`
      )
      continue
    }
    const candidate = ep as {
      ipaddress?: unknown
      port?: unknown
      ownvessel?: unknown
    }
    if (
      typeof candidate.ipaddress !== 'string' ||
      candidate.ipaddress.length === 0 ||
      /[\r\n]/.test(candidate.ipaddress)
    ) {
      warn(
        `aisreporter: ignoring endpoint with invalid ipaddress: ${JSON.stringify(candidate.ipaddress)}`
      )
      continue
    }
    if (
      typeof candidate.port !== 'number' ||
      !Number.isInteger(candidate.port) ||
      candidate.port < 1 ||
      candidate.port > 65535
    ) {
      warn(
        `aisreporter: ignoring endpoint with invalid port: ${JSON.stringify(candidate.port)}`
      )
      continue
    }
    result.push({
      ipaddress: candidate.ipaddress,
      port: candidate.port,
      // On for a setup saved before the option existed.
      ownvessel: candidate.ownvessel !== false
    })
  }
  return result
}

const createPlugin = function (app: ServerAPI) {
  const error =
    app.error ||
    ((msg: string) => {
      console.error(msg)
    })
  const debug =
    app.debug ||
    ((msg: string) => {
      console.log(msg)
    })

  let udpSocket: dgram.Socket | undefined
  let addresses: AddressBook | undefined
  let dynamicTimer: NodeJS.Timeout | undefined
  let staticTimer: NodeJS.Timeout | undefined
  let lastPositionTimer: NodeJS.Timeout | undefined
  const lastMessages: [string, string, string] = ['', '', '']
  let lastMsgNmea: string
  let lastDynamicAt: number | undefined
  let firstDynamicSeen = false
  // No endpoint takes the own vessel.
  let ownVesselOff = false
  // Surfaces a misconfigured/disabled state through statusMessage() so
  // the SignalK admin UI doesn't silently show "Last sent messages: ..."
  // with empty slots while the plugin is in fact disabled because of a
  // missing mmsi or an outdated server.
  let lastStartError: string | undefined
  let otherStaticTimer: NodeJS.Timeout | undefined
  let forwarderTimer: NodeJS.Timeout | undefined
  let forwarderRecheck: NodeJS.Timeout | undefined
  let otherUnsubscribes: Array<() => void> = []
  // Bumped on every stop, so a report deferred before it is dropped.
  let otherRun = 0
  // Per MMSI: when its position last went out, either way.
  const positionSentAt = new Map<string, number>()
  // Per MMSI encoded from the data model: the report last sent and when,
  // so only recently reported targets get static reports.
  const otherSent = new Map<
    string,
    { report: Report; kind: TargetKind; at: number }
  >()
  // The names of the enabled plugins that forward the received AIS too.
  let parallelForwarders: string[] = []

  const plugin: Plugin & { started: boolean } = {
    start: function (props: any) {
      lastStartError = undefined
      if (!app.getSelfPath) {
        const msg =
          'aisreporter not started: server too old (no app.getSelfPath)'
        error(msg)
        lastStartError = msg
        plugin.started = false
        return
      }
      const mmsi = app.getSelfPath('mmsi') as string | undefined

      if (!mmsi) {
        const msg = 'aisreporter not started: mmsi missing in settings'
        error(msg)
        lastStartError = msg
        plugin.started = false
        return
      }

      const cfg = migrateLegacyKeys(props, app, debug)
      cfg.endpoints = sanitizeEndpoints(cfg.endpoints, error)
      const ownEndpoints = (cfg.endpoints as Endpoint[]).filter(
        (endpoint) => endpoint.ownvessel
      )
      ownVesselOff = cfg.endpoints.length > 0 && ownEndpoints.length === 0
      const updateRateSec = sanitizeRateSeconds(cfg.updaterate, 60)
      const staticRateSec = sanitizeRateSeconds(cfg.staticupdaterate, 360)
      const lastPositionRateSec = sanitizeRateSeconds(
        cfg.lastpositionupdaterate,
        180
      )

      udpSocket = dgram.createSocket('udp4')
      // Poll vessel state through the public ServerAPI rather than
      // subscribing to streambundle Bacon streams. The stream-based
      // path silently stalls on hosts that ship a different baconjs
      // version than the plugin's transitive copy: combine-pipelines
      // wire up without error but never emit. Polling sidesteps the
      // dual-Bacon problem entirely and matches the plugin's actual
      // semantics, which are timer-driven (one report per updaterate).
      let lastEmittedLat: number | undefined
      let lastEmittedLon: number | undefined
      addresses = new AddressBook(
        (cfg.endpoints as Endpoint[]).map((endpoint) => endpoint.ipaddress),
        error,
        () => {
          // That endpoint got none of the reports so far. Without this, a
          // boat lying still would stay unreported there.
          lastEmittedLat = lastEmittedLon = undefined
          firstDynamicSeen = false
        }
      )
      const tick = () => {
        if (ownVesselOff) return
        const position = selfValue<Position>(app, 'navigation.position.value')
        if (position === undefined || isNullIsland(position)) return
        // Skip when lat/lon haven't moved since the previous emission.
        // Without this, a host whose tree is updated by deltas of the
        // same value (anchored vessel, stuck GPS) would keep firing
        // identical AIS frames at aggregators every tick.
        if (
          position.latitude === lastEmittedLat &&
          position.longitude === lastEmittedLon
        ) {
          return
        }
        const sog = selfValue<number>(app, 'navigation.speedOverGround.value')
        const cog = selfValue<number>(
          app,
          'navigation.courseOverGroundTrue.value'
        )
        const head = resolveTrueHeadingRad(app)

        const nmea = createPositionReportMessage(
          mmsi,
          position,
          sog,
          cog,
          head
        ).nmea
        lastMessages[0] = new Date().toISOString() + ':' + nmea
        ownEndpoints.forEach((endpoint) => {
          sendReportMsg(nmea, endpoint.ipaddress, endpoint.port)
        })
        lastMsgNmea = nmea
        lastDynamicAt = Date.now()
        lastEmittedLat = position.latitude
        lastEmittedLon = position.longitude

        // Announce a fresh vessel to aggregators immediately on its
        // first real dynamic reading; subsequent static reports fall
        // to the interval below.
        if (!firstDynamicSeen) {
          firstDynamicSeen = true
          sendStaticReport()
        }

        // Reset the staleness clock on every fresh dynamic — the
        // last-known-position interval represents "time since last
        // real position", not a fixed cadence, so it must restart
        // whenever a new position arrives.
        if (lastPositionTimer) {
          clearInterval(lastPositionTimer)
          lastPositionTimer = undefined
        }
        if (cfg.lastpositionupdate) {
          lastPositionTimer = setInterval(
            sendLastPositionReport,
            lastPositionRateSec * 1000
          )
        }
      }
      dynamicTimer = setInterval(tick, updateRateSec * 1000)

      const sendLastPositionReport = function () {
        lastMessages[0] =
          'last known ' + new Date().toISOString() + ':' + lastMsgNmea
        ownEndpoints.forEach((endpoint) => {
          sendReportMsg(lastMsgNmea, endpoint.ipaddress, endpoint.port)
        })
      }

      const sendStaticReport = function () {
        if (
          lastDynamicAt === undefined ||
          Date.now() - lastDynamicAt > STATIC_MAX_STALE_MS
        ) {
          return
        }
        const info = getStaticInfo()
        if (Object.keys(info).length) {
          sendStaticPartZero(info, mmsi, ownEndpoints)
          sendStaticPartOne(info, mmsi, ownEndpoints)
        }
      }

      staticTimer = setInterval(sendStaticReport, staticRateSec * 1000)

      // On in the schema for a new setup; off for one saved before the
      // option existed, which may forward the received AIS another way.
      if (cfg.othervessels === true) {
        startOtherVessels(mmsi, cfg)
      }
    },

    stop: function () {
      if (dynamicTimer) {
        clearInterval(dynamicTimer)
        dynamicTimer = undefined
      }
      if (staticTimer) {
        clearInterval(staticTimer)
        staticTimer = undefined
      }
      if (lastPositionTimer) {
        clearInterval(lastPositionTimer)
        lastPositionTimer = undefined
      }
      otherUnsubscribes.forEach((unsubscribe) => unsubscribe())
      otherUnsubscribes = []
      otherRun++
      if (otherStaticTimer) {
        clearInterval(otherStaticTimer)
        otherStaticTimer = undefined
      }
      if (forwarderTimer) {
        clearInterval(forwarderTimer)
        forwarderTimer = undefined
      }
      if (forwarderRecheck) {
        clearTimeout(forwarderRecheck)
        forwarderRecheck = undefined
      }
      positionSentAt.clear()
      otherSent.clear()
      parallelForwarders = []
      // Without closing the UDP socket, the event loop stays alive after
      // the plugin stops. Matters for tests (mocha won't exit) and for any
      // host that may stop + restart the plugin many times.
      if (udpSocket) {
        udpSocket.close()
        udpSocket = undefined
      }
      addresses?.close()
      addresses = undefined
      // Reset per-run state so a subsequent start() on the same factory
      // instance starts from a clean slate.
      lastDynamicAt = undefined
      firstDynamicSeen = false
      lastMessages[0] = ''
      lastMessages[1] = ''
      lastMessages[2] = ''
      lastStartError = undefined
      ownVesselOff = false
    },

    statusMessage: function () {
      if (lastStartError !== undefined) return lastStartError
      const own = ownVesselOff
        ? 'Own vessel: not reported.'
        : `Last sent messages: position ${lastMessages[0]} Static part 0: ${lastMessages[1]} Static part 1: ${lastMessages[2]}`
      const now = Date.now()
      let reported = 0
      for (const at of positionSentAt.values()) {
        if (now - at <= STATIC_MAX_STALE_MS) reported++
      }
      const status =
        reported > 0
          ? `${own} Other vessels: ${reported} reported in the last 10 minutes`
          : own
      if (parallelForwarders.length === 0) return status
      const names = parallelForwarders.join(' and ')
      const verb = parallelForwarders.length > 1 ? 'forward' : 'forwards'
      return `Switch off ${names}, which also ${verb} the received AIS, or the aggregators get every report twice. ${status}`
    },
    started: false,
    id: 'aisreporter',
    name: 'Ais Reporter',
    description:
      "Plugin that reports self's position, and the AIS targets it receives, periodically to Marine Traffic and/or AISHub via UDP AIS messages",
    schema: {
      type: 'object',
      properties: {
        endpoints: {
          type: 'array',
          title: 'UDP endpoints to send updates',
          items: {
            type: 'object',
            required: ['ipaddress', 'port'],
            properties: {
              ipaddress: {
                type: 'string',
                title: 'UDP endpoint IP address or host name',
                default: '0.0.0.0'
              },
              port: {
                type: 'number',
                title: 'Port',
                default: 12345
              },
              ownvessel: {
                type: 'boolean',
                title:
                  'Report my own vessel here (off for AISHub and Open Waters AIS, which take only what an AIS received)',
                default: true
              }
            }
          }
        },
        updaterate: {
          type: 'number',
          title: 'Position Update Rate (s)',
          default: 60
        },
        staticupdaterate: {
          type: 'number',
          title: 'Static Update Rate (s)',
          default: 360
        },
        lastpositionupdaterate: {
          type: 'number',
          title: 'Last Known Position Update Rate (s)',
          default: 180
        },
        lastpositionupdate: {
          type: 'boolean',
          title:
            'Keep sending last known position when position data is not updated',
          default: false
        },
        othervessels: {
          type: 'boolean',
          title:
            'Also report the other vessels and aids to navigation received by your own AIS',
          default: true
        },
        othervesselsstaticupdaterate: {
          type: 'number',
          title: 'Other vessels: Static Update Rate (s)',
          default: 360
        }
      }
    }
  }

  return plugin

  function startOtherVessels(ownMmsi: string, cfg: Record<string, any>) {
    const endpoints: Endpoint[] = cfg.endpoints
    // Nowhere to send to: nothing to subscribe to or to count as reported.
    if (endpoints.length === 0) return
    const staticRateSec = sanitizeRateSeconds(
      cfg.othervesselsstaticupdaterate,
      360
    )
    const selfContext = 'vessels.' + app.selfId
    const run = otherRun
    let prunedAt = Date.now()

    const send = (messages: string[]) => {
      for (const nmea of messages) {
        endpoints.forEach((endpoint) => {
          sendReportMsg(nmea, endpoint.ipaddress, endpoint.port)
        })
      }
    }

    const kindOf = (context: string): TargetKind | undefined =>
      context.startsWith('atons.') ? 'ATON' : undefined

    const prune = (now: number) => {
      for (const [mmsi, sent] of otherSent) {
        if (now - sent.at > STATIC_MAX_STALE_MS) otherSent.delete(mmsi)
      }
      for (const [mmsi, at] of positionSentAt) {
        if (now - at > STATIC_MAX_STALE_MS) positionSentAt.delete(mmsi)
      }
      prunedAt = now
    }

    const heardTwice = (mmsi: string, now: number) => {
      const at = positionSentAt.get(mmsi)
      if (at === undefined) return false
      // A clock set back (a time sync at boot) makes the age negative: that
      // report is not the same transmission.
      const age = now - at
      return age >= 0 && age < SAME_TRANSMISSION_MS
    }

    const forward = (
      report: Report,
      message: Readonly<Record<string, unknown>>
    ) => {
      const now = Date.now()
      const age = now - Date.parse(report.timestamp)
      if (!(age <= MAX_REPORT_AGE_MS)) return
      const target = readTarget(
        app.getPath(report.context),
        kindOf(report.context),
        report,
        message
      )
      if (target === undefined || target.mmsi === ownMmsi) return
      if (heardTwice(target.mmsi, now)) return
      const last = otherSent.get(target.mmsi)
      // A target whose last report is older than the stale window counts
      // as new, whenever the record was last pruned.
      const known = last !== undefined && now - last.at <= STATIC_MAX_STALE_MS
      send(positionReport(target))
      positionSentAt.set(target.mmsi, now)
      otherSent.set(target.mmsi, { report, kind: target.kind, at: now })
      if (!known) send(staticReport(target))
    }

    // A sentence comes before the server parses it into the data model, so
    // a report forwarded as it is never goes out encoded as well. Encoding
    // remains for what a connection does not emit as a sentence.
    const passOn = (sentence: ReceivedSentence) => {
      const now = Date.now()
      if (
        sentence.receivedAt !== undefined &&
        !(now - sentence.receivedAt <= MAX_REPORT_AGE_MS)
      ) {
        return false
      }
      if (sentence.mmsi === undefined) return true
      if (sentence.mmsi === ownMmsi) return false
      if (!sentence.position) return true
      if (heardTwice(sentence.mmsi, now)) return false
      positionSentAt.set(sentence.mmsi, now)
      return true
    }
    // A message in several sentences is held until all of them came in
    // order, then goes out whole or not at all, as its first one decides. A
    // message with a sentence lost or damaged never goes out in part, nor
    // joined with another's.
    const groups = new Map<
      string,
      { sentences: ReceivedSentence[]; count: number; at: number }
    >()
    const collect = (sentence: ReceivedSentence) => {
      const fragment = sentence.fragment
      if (fragment === undefined) return [sentence]
      const now = Date.now()
      for (const [group, held] of groups) {
        // A clock set back makes the age negative.
        const age = now - held.at
        if (age < 0 || age > FRAGMENT_WAIT_MS) groups.delete(group)
      }
      const held = groups.get(fragment.group)
      const index = fragment.number - 1
      // The same sentence again, over a second connection.
      if (held?.sentences[index]?.nmea === sentence.nmea) return undefined
      if (fragment.number === 1 && held === undefined) {
        groups.set(fragment.group, {
          sentences: [sentence],
          count: fragment.count,
          at: now
        })
        return undefined
      }
      // Two messages on one id, a gap, or another count: neither goes out.
      if (
        held === undefined ||
        held.sentences.length !== index ||
        held.count !== fragment.count
      ) {
        groups.delete(fragment.group)
        return undefined
      }
      held.sentences.push(sentence)
      if (held.sentences.length < held.count) return undefined
      groups.delete(fragment.group)
      return held.sentences
    }
    const onSentence = (line: unknown) => {
      if (run !== otherRun || typeof line !== 'string') return
      try {
        const sentence = receivedSentence(line)
        if (sentence === undefined) return
        const message = collect(sentence)
        if (message !== undefined && passOn(message[0]!)) {
          send(message.map((part) => part.nmea))
        }
      } catch (err) {
        // Thrown into the server's NMEA 0183 stream, it would keep the
        // sentence from being parsed.
        error(`other vessels: ${String(err)}`)
      }
    }
    // app.signalk is not part of the plugin API. Without it, sentences are
    // not passed on as they are, and every target is encoded from the data
    // model instead.
    const events = (app as unknown as { signalk?: SentenceEvents }).signalk
    if (events && typeof events.on === 'function') {
      events.on(SENTENCE_EVENT, onSentence)
      otherUnsubscribes.push(() =>
        events.removeListener(SENTENCE_EVENT, onSentence)
      )
    } else {
      error(
        'other vessels: this server does not emit the NMEA 0183 sentences it receives; reporting targets encoded from the data model only'
      )
    }

    // Older servers have no feature discovery.
    if (typeof app.getFeatures === 'function') {
      const checkForwarders = () => {
        app
          .getFeatures(true)
          .then((features) => {
            if (run !== otherRun) return
            parallelForwarders = features.plugins
              .filter((p) => AIS_FORWARDERS.has(p.id))
              .map((p) => p.name)
          })
          .catch((err: unknown) => {
            error(`other vessels: feature discovery failed: ${String(err)}`)
          })
      }
      checkForwarders()
      forwarderRecheck = setTimeout(checkForwarders, FORWARDER_RECHECK_MS)
      forwarderTimer = setInterval(checkForwarders, FORWARDER_CHECK_MS)
    }

    // A message's values reach the subscription one path at a time, all
    // within one turn of the event loop, before the server stores them:
    // collect them by message, then send each position report with the
    // other values its own message carried.
    const pending = new Map<
      string,
      { report?: Report; message: Record<string, unknown> }
    >()
    let flushScheduled = false
    const flush = () => {
      flushScheduled = false
      const messages = [...pending.values()]
      pending.clear()
      if (run !== otherRun) return
      try {
        // Pruned first, so a target heard again after a long silence gets
        // its static data with its first report, as a new one.
        const now = Date.now()
        if (now - prunedAt > PRUNE_INTERVAL_MS) prune(now)
        for (const { report, message } of messages) {
          if (report !== undefined) forward(report, message)
        }
      } catch (err) {
        // Deferred out of the server's guarded callback: an exception here
        // would otherwise go uncaught.
        error(`other vessels: ${String(err)}`)
      }
    }
    const onDelta = (delta: Delta) => {
      const context = delta.context
      if (typeof context !== 'string' || context === selfContext) return
      for (const update of delta.updates ?? []) {
        if (!('values' in update)) continue
        if (!isReceivedReport(update)) continue
        const key = messageKey(context, update)
        if (key === undefined) continue
        for (const pathValue of update.values) {
          const entry = pending.get(key) ?? { message: {} }
          if (pathValue.path === 'navigation.position') {
            entry.report = positionReportOf(context, update, pathValue.value)
          } else {
            entry.message[pathValue.path] = pathValue.value
          }
          pending.set(key, entry)
        }
      }
      if (!flushScheduled && pending.size > 0) {
        flushScheduled = true
        setImmediate(flush)
      }
    }
    for (const [context, paths] of [
      ['vessels.*', VESSEL_MESSAGE_PATHS],
      ['atons.*', ATON_MESSAGE_PATHS]
    ] as const) {
      app.subscriptionmanager.subscribe(
        {
          context: context as Context,
          subscribe: ['navigation.position', ...paths].map((path) => ({
            path: path as Path,
            policy: 'instant' as const
          })),
          // Every receiver's report, not only the preferred source's.
          sourcePolicy: 'all'
        },
        otherUnsubscribes,
        (err) => error(`other vessels subscription: ${String(err)}`),
        onDelta
      )
    }

    // Static reports only for targets whose position went out recently, as
    // for the own vessel.
    otherStaticTimer = setInterval(() => {
      const now = Date.now()
      prune(now)
      for (const [mmsi, sent] of otherSent) {
        const target = readTarget(
          app.getPath(sent.report.context),
          sent.kind === 'ATON' ? 'ATON' : undefined,
          sent.report
        )
        if (target !== undefined && target.mmsi === mmsi) {
          send(staticReport(target))
        }
      }
    }, staticRateSec * 1000)
  }

  function sendReportMsg(msg: string, ip: string, port: number): void {
    debug(ip + ':' + port + ' ' + msg)
    const address = addresses?.addressOf(ip)
    if (udpSocket && address !== undefined) {
      udpSocket.send(msg + '\n', 0, msg.length + 1, port, address, (err) => {
        if (err) {
          error(
            `aisreporter: send to ${ip}:${port} failed: ${
              (err as Error).message
            }`
          )
        }
      })
    }
  }

  function sendStaticPartZero(
    info: StaticInfo,
    mmsi: string,
    endpoints: Endpoint[]
  ) {
    if (info.name !== undefined) {
      const encoded = new AisEncode({
        aistype: 24, // class B static
        repeat: 0,
        part: 0,
        mmsi: mmsi,
        shipname: info.name
      })
      lastMessages[1] = new Date().toISOString() + ':' + encoded.nmea
      endpoints.forEach((endpoint) => {
        sendReportMsg(encoded.nmea, endpoint.ipaddress, endpoint.port)
      })
    }
  }

  function sendStaticPartOne(
    info: StaticInfo,
    mmsi: string,
    endpoints: Endpoint[]
  ) {
    if (
      info.shipType !== undefined ||
      (info.length !== undefined &&
        info.beam !== undefined &&
        info.fromCenter !== undefined &&
        info.fromBow !== undefined) ||
      info.callsign
    ) {
      const enc_msg: any = {
        aistype: 24, // class B static
        repeat: 0,
        part: 1,
        mmsi: mmsi,
        cargo: info.shipType,
        callsign: info.callsign
      }
      putDimensions(
        enc_msg,
        info.length,
        info.beam,
        info.fromBow,
        info.fromCenter
      )
      const encoded = new AisEncode(enc_msg)
      lastMessages[2] = new Date().toISOString() + ':' + encoded.nmea
      endpoints.forEach((endpoint) => {
        sendReportMsg(encoded.nmea, endpoint.ipaddress, endpoint.port)
      })
    }
  }

  function setKey(info: StaticInfo, dest_key: string, source_key: string) {
    const val = selfValue(app, source_key)
    if (val !== undefined) info[dest_key] = val
  }

  function getStaticInfo(): StaticInfo {
    const info: StaticInfo = {}
    setKey(info, 'name', 'name')
    setKey(info, 'length', 'design.length.value.overall')
    setKey(info, 'beam', 'design.beam.value')
    setKey(info, 'callsign', 'communication.callsignVhf')
    setKey(info, 'shipType', 'design.aisShipType.value.id')
    setKey(info, 'fromBow', 'sensors.gps.fromBow.value')
    setKey(info, 'fromCenter', 'sensors.gps.fromCenter.value')
    return info
  }
}

// Merge legacy typo'd keys into the corrected ones, and set the other
// vessels' option for a setup saved before it existed. New key always wins
// if both are set; legacy keys are kept on the returned object so a
// failed persistent-migration doesn't break the running start() call.
// When the server exposes app.savePluginOptions we also rewrite the
// on-disk config so the legacy form drops away on next restart.
function migrateLegacyKeys(
  props: Record<string, unknown>,
  app: ServerAPI,
  debug: (msg: string) => void
): Record<string, any> {
  const merged: Record<string, any> = { ...props }
  let migrated = false
  for (const [legacy, corrected] of Object.entries(LEGACY_KEYS)) {
    if (merged[corrected] === undefined && merged[legacy] !== undefined) {
      merged[corrected] = merged[legacy]
      migrated = true
    }
  }
  // A setup that reports to endpoints, saved before the other vessels'
  // option existed, keeps it off. Written down, the settings form shows it
  // off too, where it would fill in the schema's default.
  if (
    merged.othervessels === undefined &&
    Array.isArray(merged.endpoints) &&
    merged.endpoints.length > 0
  ) {
    merged.othervessels = false
    migrated = true
  }
  if (!Array.isArray(merged.endpoints)) {
    merged.endpoints = []
  }
  if (migrated && typeof app.savePluginOptions === 'function') {
    const toPersist = { ...merged }
    for (const legacy of Object.keys(LEGACY_KEYS)) {
      delete toPersist[legacy]
    }
    app.savePluginOptions(toPersist, (err) => {
      if (err) {
        debug(
          `aisreporter: legacy-key migration save failed (ignored): ${err.message}`
        )
      } else {
        debug('aisreporter: migrated the settings to the current keys')
      }
    })
  }
  return merged
}

interface Endpoint {
  ipaddress: string
  port: number
  ownvessel: boolean
}

interface StaticInfo {
  name?: string
  length?: number
  beam?: number
  callsign?: string
  shipType?: string
  fromBow?: number
  fromCenter?: number
  [key: string]: unknown
}

// Read a self path, treating null as unknown. Signal K server's staleness
// enforcement replaces a value that stopped updating with null, so null is
// "no current value" here just like a path that was never set. Without this
// a timed-out speed or course would be reported as 0 rather than as the AIS
// not-available sentinel, and a timed-out dimension would crash
// putDimensions.
function selfValue<T = unknown>(app: ServerAPI, path: string): T | undefined {
  const value = app.getSelfPath(path)
  return value === null ? undefined : (value as T | undefined)
}

function createPositionReportMessage(
  mmsi: string,
  position: Position,
  sog: number | undefined,
  cog: number | undefined,
  head: number | undefined
) {
  return new AisEncode({
    aistype: 18, // class B position report
    repeat: 0,
    mmsi: mmsi,
    sog: sogToAisField(sog),
    accuracy: 0, // 0 = regular GPS, 1 = DGPS
    lon: position.longitude,
    lat: position.latitude,
    cog: cogToAisField(cog),
    hdg: headingToAisField(head)
  })
}

// Map Signal K speed (m/s) to the AIS SOG field in knots, or the
// not-available sentinel when speed is unknown.
function sogToAisField(sogMps: number | undefined): number {
  if (sogMps === undefined) return AIS_SOG_NOT_AVAILABLE_KN
  return mpsToKn(sogMps)
}

// Map a course over ground (radians) to the AIS COG field in degrees, or
// the not-available sentinel when course is unknown.
function cogToAisField(cogRad: number | undefined): number {
  if (cogRad === undefined) return AIS_COG_NOT_AVAILABLE_DEG
  // Normalize into [0, 360) so a course at/over one full turn can't collide
  // with the 3600 "not available" sentinel.
  return ((radsToDeg(cogRad) % 360) + 360) % 360
}

// Resolve a true heading (radians) for the AIS report:
//   1. navigation.headingTrue when present;
//   2. else derive true from navigation.headingMagnetic + magneticVariation
//      (a compass emitting NMEA HDG rather than HDT leaves Signal K with
//      only a magnetic heading, so without this the plugin would report no
//      heading at all);
//   3. else undefined, signalling "no heading known".
function resolveTrueHeadingRad(app: ServerAPI): number | undefined {
  const headingTrue = app.getSelfPath('navigation.headingTrue.value') as
    number | undefined
  if (typeof headingTrue === 'number' && Number.isFinite(headingTrue)) {
    return headingTrue
  }
  const headingMagnetic = app.getSelfPath(
    'navigation.headingMagnetic.value'
  ) as number | undefined
  const variation = app.getSelfPath('navigation.magneticVariation.value') as
    number | undefined
  if (
    typeof headingMagnetic === 'number' &&
    Number.isFinite(headingMagnetic) &&
    typeof variation === 'number' &&
    Number.isFinite(variation)
  ) {
    // Signal K stores variation east-positive, so true = magnetic + variation.
    return headingMagnetic + variation
  }
  return undefined
}

// Map a true heading (radians) to the AIS heading field: integer degrees
// in [0, 360), or the 511 "not available" sentinel when no heading is
// known. ggencoder truncates the value to an integer degree.
function headingToAisField(headingRad: number | undefined): number {
  if (headingRad === undefined) return AIS_HEADING_NOT_AVAILABLE
  // A derived magnetic + variation sum can fall outside one turn; normalize
  // (including negatives) back into [0, 360).
  return ((radsToDeg(headingRad) % 360) + 360) % 360
}

function radsToDeg(radians: number): number {
  return (radians * 180) / Math.PI
}

function mpsToKn(mps: number): number {
  return 1.9438444924574 * mps
}

// A to D place the reported position on the hull: A to the bow, B to the
// stern, C to port, D to starboard. Without both GPS offsets that position
// is unknown, and A = C = 0 with B and D set says "reference point not
// available, dimensions available" (IMO SN.1/Circ.227, 5.3).
function putDimensions(
  enc_msg: { dimA?: string; dimB?: string; dimC?: string; dimD?: string },
  length: number | undefined = 0,
  beam: number | undefined = 0,
  fromBow: number | undefined,
  fromCenter: number | undefined
) {
  if (fromBow === undefined || fromCenter === undefined) {
    enc_msg.dimA = '0'
    enc_msg.dimB = length.toFixed(0)
    enc_msg.dimC = '0'
    enc_msg.dimD = beam.toFixed(0)
    return
  }
  enc_msg.dimA = fromBow.toFixed(0)
  enc_msg.dimB = (length - fromBow).toFixed(0)
  enc_msg.dimC = (beam / 2 + fromCenter).toFixed(0)
  enc_msg.dimD = (beam / 2 - fromCenter).toFixed(0)
}

export = createPlugin
