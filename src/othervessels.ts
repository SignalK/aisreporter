/*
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

// The AIS reports of the other vessels and aids to navigation in the
// Signal K data model, encoded from that model the same way as the own
// vessel's reports.

export type TargetKind = 'A' | 'B' | 'ATON'

export interface Target {
  mmsi: string
  kind: TargetKind
  latitude: number
  longitude: number
  timestamp: number | undefined
  source: string | undefined
  node: SkNode
}

export type SkNode = { [key: string]: unknown }

const AIS_SOG_NOT_AVAILABLE_KN = 102.3
// 102.2 kn means "102.2 kn or more"; a larger value would overflow the
// 10-bit field into the not-available sentinel or beyond.
const AIS_SOG_MAX_KN = 102.2
// Dimension fields: A and B 9 bits, C and D 6 bits; 511 and 63 mean "this
// many metres or more".
const AIS_DIM_BOW_STERN_MAX = 511
const AIS_DIM_SIDE_MAX = 63
// Draught: 8 bits of 0.1 m; 25.5 m means "25.5 m or more".
const AIS_DRAUGHT_MAX_M = 25.5
// ggencoder ends a type 21 at its last field, bit 271, one short of the
// type's 272 bits (the last one spare); decoders such as gpsd reject the
// shorter message.
const AIS_TYPE21_BITS = 272
const AIS_COG_NOT_AVAILABLE_DEG = 360
const AIS_HEADING_NOT_AVAILABLE = 511
// ROT field: signed 8 bit, -128 is "no turn information available".
const AIS_ROT_NOT_AVAILABLE = -128
const AIS_ROT_MAX = 126
// Navigational status 15: "undefined (default)".
const AIS_NAVSTATUS_DEFAULT = 15
// ETA "not available": month 0, day 0, hour 24, minute 60.
const AIS_ETA_NOT_AVAILABLE = { etaMo: 0, etaDay: 0, etaHr: 24, etaMin: 60 }
// An NMEA sentence may be at most 82 characters long; 60 payload
// characters per fragment keeps every AIVDM sentence inside that limit.
const MAX_FRAGMENT_PAYLOAD = 60

// Signal K navigation.state values, numbered as AIS navigational status.
const NAV_STATUS: Readonly<Record<string, number>> = {
  motoring: 0,
  anchored: 1,
  'not under command': 2,
  'restricted manouverability': 3,
  'constrained by draft': 4,
  moored: 5,
  aground: 6,
  fishing: 7,
  sailing: 8,
  'hazardous material high speed': 9,
  'hazardous material wing in ground': 10,
  'power-driven vessel towing astern': 11,
  'power-driven vessel pushing ahead or towing alongside': 12,
  'ais-sart': 14,
  default: 15
}

const MMSI_PATTERN = /^\d{9}$/

// The NMEA 2000 PGNs that carry another station's position as heard over
// the air: the class A, class B and class B extended position reports and
// the aid to navigation report.
const AIS_POSITION_PGNS: ReadonlySet<number> = new Set([
  129038, 129039, 129040, 129041
])
// The NMEA 0183 sentence of an AIS message heard from another station; VDO
// is the own vessel's.
const AIS_RECEIVED_SENTENCE = 'VDM'

// See NULL_ISLAND_EPSILON_DEG in index.ts: (0, 0) is a GPS without fix.
const NULL_ISLAND_EPSILON_DEG = 1e-6

// Read a leaf of the full data model, which holds either a bare value
// (name, mmsi, communication.callsignVhf) or a `{ value, $source,
// timestamp }` object, whose value may itself be an object the path
// continues into (design.length.overall). Null is the server's "stopped
// updating".
export function leaf(node: unknown, path: string): unknown {
  let current: unknown = node
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    const object = current as SkNode
    current =
      key in object
        ? object[key]
        : (object.value as SkNode | null | undefined)?.[key]
  }
  if (current !== null && typeof current === 'object' && 'value' in current) {
    current = (current as SkNode).value
  }
  return current === null ? undefined : current
}

function num(node: unknown, path: string): number | undefined {
  const value = leaf(node, path)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function str(node: unknown, path: string): string | undefined {
  const value = leaf(node, path)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

// Whether a Signal K $source ("n2k.43", "ttyUSB0.AI") comes from the
// connection with the given id.
export function fromConnection(
  source: string | undefined,
  connection: string
): boolean {
  return (
    source !== undefined &&
    (source === connection || source.startsWith(connection + '.'))
  )
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// Whether a data model value came in as an AIS message: one the own
// receiver heard. Signal K records the PGN or sentence each value came
// from; a value that a plugin set has neither, so the AIS targets that a
// plugin brings from the internet (signalk-p2p, an AIS sharing service)
// are never passed on as received.
function receivedOverAis(entry: SkNode): boolean {
  return (
    (typeof entry.pgn === 'number' && AIS_POSITION_PGNS.has(entry.pgn)) ||
    entry.sentence === AIS_RECEIVED_SENTENCE
  )
}

interface ReceivedPosition {
  value: unknown
  source: string | undefined
  timestamp: number | undefined
}

// The newest position the own receiver heard, from a source not excluded.
// Once a second source sets the position, `values` holds each source's
// own value and message, and only those are read: the leaf then holds
// the latest value of any source, but keeps the PGN or sentence of an
// earlier one when the latest came without either, so a plugin's position
// would pass as received.
function receivedPosition(
  position: unknown,
  excluded: (source: string) => boolean
): ReceivedPosition | undefined {
  if (position === null || typeof position !== 'object') return undefined
  const latest = position as SkNode
  const values = latest.values
  const candidates: Array<[string | undefined, SkNode]> = []
  if (values !== null && typeof values === 'object') {
    for (const [source, entry] of Object.entries(values)) {
      if (entry !== null && typeof entry === 'object') {
        candidates.push([source, entry as SkNode])
      }
    }
  } else {
    candidates.push([
      typeof latest.$source === 'string' ? latest.$source : undefined,
      latest
    ])
  }
  let newest: ReceivedPosition | undefined
  for (const [source, entry] of candidates) {
    if (!receivedOverAis(entry)) continue
    if (source !== undefined && excluded(source)) continue
    const parsed =
      typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
    const timestamp = Number.isNaN(parsed) ? undefined : parsed
    if (
      newest === undefined ||
      (timestamp ?? -Infinity) > (newest.timestamp ?? -Infinity)
    ) {
      newest = { value: entry.value, source, timestamp }
    }
  }
  return newest
}

// A target is read with the position its newest permitted report gave;
// `excluded` names the $source values never to take it from.
export function readTarget(
  node: unknown,
  kind: TargetKind | undefined,
  excluded: (source: string) => boolean = () => false
): Target | undefined {
  if (node === null || typeof node !== 'object') return undefined
  const mmsi = leaf(node, 'mmsi')
  if (typeof mmsi !== 'string' || !MMSI_PATTERN.test(mmsi)) return undefined
  const resolvedKind = targetKind(node, kind)
  if (resolvedKind === undefined) return undefined
  const navigation = (node as SkNode).navigation as SkNode | undefined
  const received = receivedPosition(navigation?.position, excluded)
  if (received === undefined) return undefined
  const value = received.value as
    { latitude?: unknown; longitude?: unknown } | null | undefined
  if (
    value === null ||
    value === undefined ||
    typeof value.latitude !== 'number' ||
    typeof value.longitude !== 'number' ||
    !Number.isFinite(value.latitude) ||
    !Number.isFinite(value.longitude) ||
    Math.abs(value.latitude) > 90 ||
    Math.abs(value.longitude) > 180 ||
    (Math.abs(value.latitude) < NULL_ISLAND_EPSILON_DEG &&
      Math.abs(value.longitude) < NULL_ISLAND_EPSILON_DEG)
  ) {
    return undefined
  }
  return {
    mmsi,
    kind: resolvedKind,
    latitude: value.latitude,
    longitude: value.longitude,
    timestamp: received.timestamp,
    source: received.source,
    node: node as SkNode
  }
}

// Class A and B come from the transponder class the AIS decoder recorded.
// A vessel without one (or a SAR aircraft) is not re-sent: guessing the
// class would pick the wrong report type. Under atons an AIS decoder also
// files base stations (NMEA 0183 message type 4, class BASE), which are
// not aids to navigation, so an aid needs the class ATON.
function targetKind(
  node: unknown,
  kind: TargetKind | undefined
): TargetKind | undefined {
  const aisClass = str(node, 'sensors.ais.class')
  if (kind === 'ATON') return aisClass === 'ATON' ? 'ATON' : undefined
  if (aisClass === 'A' || aisClass === 'B') return aisClass
  return undefined
}

// The value a path holds from one source: that source's own entry when
// several set the path, else the leaf when that source set it last. A
// value only another source gave (signalk-p2p also sets speed and course
// of vessels the receiver hears) reads as not available.
function fromSource(
  node: unknown,
  path: string,
  source: string | undefined
): unknown {
  let current: unknown = node
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as SkNode)[key]
  }
  if (current === null || typeof current !== 'object') return undefined
  const entry = current as SkNode
  const values = entry.values
  let value: unknown
  if (source !== undefined && values !== null && typeof values === 'object') {
    const own = (values as SkNode)[source]
    value =
      own !== null && typeof own === 'object'
        ? (own as SkNode).value
        : undefined
  } else if (
    source === undefined ||
    entry.$source === undefined ||
    entry.$source === source
  ) {
    value = entry.value
  }
  return value === null ? undefined : value
}

function sourcedNum(target: Target, path: string): number | undefined {
  const value = fromSource(target.node, path, target.source)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sogKn(target: Target): number {
  const sog = sourcedNum(target, 'navigation.speedOverGround')
  if (sog === undefined) return AIS_SOG_NOT_AVAILABLE_KN
  return clamp(sog * 1.9438444924574, 0, AIS_SOG_MAX_KN)
}

function normalizedDeg(rad: number): number {
  return ((((rad * 180) / Math.PI) % 360) + 360) % 360
}

function cogDeg(target: Target): number {
  const cog = sourcedNum(target, 'navigation.courseOverGroundTrue')
  return cog === undefined ? AIS_COG_NOT_AVAILABLE_DEG : normalizedDeg(cog)
}

function headingDeg(target: Target): number {
  const heading = sourcedNum(target, 'navigation.headingTrue')
  return heading === undefined
    ? AIS_HEADING_NOT_AVAILABLE
    : normalizedDeg(heading)
}

// AIS encodes rate of turn as 4.733 * sqrt(degrees per minute), signed.
export function rotField(rateOfTurnRadPerSec: number | undefined): number {
  if (rateOfTurnRadPerSec === undefined) return AIS_ROT_NOT_AVAILABLE
  const degPerMin = (rateOfTurnRadPerSec * 180 * 60) / Math.PI
  const magnitude = Math.min(
    AIS_ROT_MAX,
    Math.round(4.733 * Math.sqrt(Math.abs(degPerMin)))
  )
  return degPerMin < 0 ? -magnitude : magnitude
}

function navStatus(target: Target): number {
  const value = fromSource(target.node, 'navigation.state', target.source)
  const state = typeof value === 'string' && value !== '' ? value : undefined
  return state === undefined
    ? AIS_NAVSTATUS_DEFAULT
    : (NAV_STATUS[state] ?? AIS_NAVSTATUS_DEFAULT)
}

export function positionReport(target: Target): string[] {
  if (target.kind === 'ATON') return atonReport(target)
  const common = {
    repeat: 0,
    mmsi: target.mmsi,
    lat: target.latitude,
    lon: target.longitude,
    sog: sogKn(target),
    cog: cogDeg(target),
    hdg: headingDeg(target),
    accuracy: 0
  }
  const encoded =
    target.kind === 'A'
      ? new AisEncode({
          ...common,
          aistype: 1,
          navstatus: navStatus(target),
          rot: rotField(sourcedNum(target, 'navigation.rateOfTurn'))
        })
      : new AisEncode({ ...common, aistype: 18 })
  return [encoded.nmea]
}

function atonReport(target: Target): string[] {
  const { node } = target
  const encoded = new AisEncode({
    aistype: 21,
    repeat: 0,
    mmsi: target.mmsi,
    lat: target.latitude,
    lon: target.longitude,
    accuracy: 0,
    aid_type: num(node, 'atonType.id') ?? 0,
    atonname: aisText(str(node, 'name')),
    virtual_aid: leaf(node, 'virtual') === true ? 1 : 0,
    off_position: leaf(node, 'offPosition') === true ? 1 : 0,
    raim: 0,
    assigned: 0,
    ...dimensions(node)
  })
  return [withPayloadBits(encoded.nmea, AIS_TYPE21_BITS)]
}

// Re-state how many bits of the last payload character are fill, for a
// message whose trailing bits ggencoder left out (they are zero already).
function withPayloadBits(nmea: string, bits: number): string {
  const fields = nmea.slice(0, nmea.indexOf('*')).split(',')
  const payload = fields[5] ?? ''
  const padding = payload.length * 6 - bits
  if (padding < 0 || padding > 5) return nmea
  fields[6] = String(padding)
  const body = fields.join(',')
  return body + '*' + checksum(body)
}

// The static report of a vessel: type 5 for class A, type 24 parts A and B
// for class B. Empty when the model holds nothing to report.
export function staticReport(target: Target): string[] {
  const { node } = target
  const name = aisText(str(node, 'name'))
  const callsign = aisText(str(node, 'communication.callsignVhf'))
  const shipType = num(node, 'design.aisShipType.id')
  const dims = dimensions(node)
  // Any dimension known: a target may report its antenna position from
  // the bow (A) without the length that would give B.
  const hasDims =
    dims.dimA !== 0 || dims.dimB !== 0 || dims.dimC !== 0 || dims.dimD !== 0
  if (target.kind === 'ATON') return []
  if (target.kind === 'A') {
    const imo = str(node, 'registrations.imo')?.replace(/\D/g, '')
    const draft =
      num(node, 'design.draft.current') ?? num(node, 'design.draft.maximum')
    const destination = aisText(str(node, 'navigation.destination.commonName'))
    if (
      name === undefined &&
      callsign === undefined &&
      !imo &&
      shipType === undefined &&
      !hasDims
    ) {
      return []
    }
    const encoded = new AisEncode({
      aistype: 5,
      repeat: 0,
      mmsi: target.mmsi,
      imo: imo ? Number(imo) : 0,
      callsign,
      shipname: name,
      cargo: shipType ?? 0,
      ...dims,
      ...eta(str(node, 'navigation.destination.eta')),
      draught: draft === undefined ? 0 : clamp(draft, 0, AIS_DRAUGHT_MAX_M),
      destination
    })
    return fragment(encoded.nmea)
  }
  const messages: string[] = []
  if (name !== undefined) {
    messages.push(
      new AisEncode({
        aistype: 24,
        repeat: 0,
        part: 0,
        mmsi: target.mmsi,
        shipname: name
      }).nmea
    )
  }
  if (shipType !== undefined || callsign !== undefined || hasDims) {
    messages.push(
      new AisEncode({
        aistype: 24,
        repeat: 0,
        part: 1,
        mmsi: target.mmsi,
        cargo: shipType ?? 0,
        callsign,
        ...dims
      }).nmea
    )
  }
  return messages
}

// AIS 6-bit text has no lower case and only a subset of ASCII; anything
// else would encode as a different character.
function aisText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  return text.toUpperCase().replace(/[^ -_]/g, ' ')
}

// A to D as the target reported them: the AIS decoder stores its antenna
// offsets as sensors.ais.fromBow and fromCenter, which reproduce them.
function dimensions(node: unknown): {
  dimA: number
  dimB: number
  dimC: number
  dimD: number
} {
  const length = num(node, 'design.length.overall') ?? 0
  const beam = num(node, 'design.beam') ?? 0
  const fromBow = num(node, 'sensors.ais.fromBow')
  const fromCenter = num(node, 'sensors.ais.fromCenter')
  const bowStern = (m: number) => clamp(Math.round(m), 0, AIS_DIM_BOW_STERN_MAX)
  const side = (m: number) => clamp(Math.round(m), 0, AIS_DIM_SIDE_MAX)
  if (fromBow === undefined || fromCenter === undefined) {
    return { dimA: 0, dimB: bowStern(length), dimC: 0, dimD: side(beam) }
  }
  return {
    dimA: bowStern(fromBow),
    dimB: bowStern(length - fromBow),
    dimC: side(beam / 2 + fromCenter),
    dimD: side(beam / 2 - fromCenter)
  }
}

function eta(iso: string | undefined): {
  etaMo: number
  etaDay: number
  etaHr: number
  etaMin: number
} {
  const time = iso === undefined ? NaN : Date.parse(iso)
  if (Number.isNaN(time)) return AIS_ETA_NOT_AVAILABLE
  const date = new Date(time)
  return {
    etaMo: date.getUTCMonth() + 1,
    etaDay: date.getUTCDate(),
    etaHr: date.getUTCHours(),
    etaMin: date.getUTCMinutes()
  }
}

let sequentialId = 0

// ggencoder always writes a single sentence, which for type 5 is longer
// than NMEA allows. Split the payload into fragments that share a
// sequential message id, the padding bits staying on the last one.
export function fragment(nmea: string): string[] {
  const fields = nmea.slice(0, nmea.indexOf('*')).split(',')
  const payload = fields[5] ?? ''
  const padding = fields[6] ?? '0'
  if (payload.length <= MAX_FRAGMENT_PAYLOAD) return [nmea]
  const count = Math.ceil(payload.length / MAX_FRAGMENT_PAYLOAD)
  const id = sequentialId
  sequentialId = (sequentialId + 1) % 10
  const sentences: string[] = []
  for (let i = 0; i < count; i++) {
    const part = payload.slice(
      i * MAX_FRAGMENT_PAYLOAD,
      (i + 1) * MAX_FRAGMENT_PAYLOAD
    )
    const body = [
      fields[0],
      String(count),
      String(i + 1),
      String(id),
      fields[4],
      part,
      i === count - 1 ? padding : '0'
    ].join(',')
    sentences.push(body + '*' + checksum(body))
  }
  return sentences
}

function checksum(body: string): string {
  let sum = 0
  for (let i = 1; i < body.length; i++) sum ^= body.charCodeAt(i)
  return sum.toString(16).toUpperCase().padStart(2, '0')
}
