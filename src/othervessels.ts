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

// The AIS reports of the other vessels and aids to navigation the own
// receiver hears, encoded from the Signal K data model the same way as the
// own vessel's reports.

export type TargetKind = 'A' | 'B' | 'ATON'

// One position report as the server received it.
export interface Report {
  context: string
  latitude: number
  longitude: number
  // The $source and timestamp of the message, which tell its other values
  // in the data model apart from those of earlier messages.
  source: string
  timestamp: string
}

export interface Target {
  mmsi: string
  kind: TargetKind
  latitude: number
  longitude: number
  report: Report
  // The other values the report's message carried, by path: speed,
  // course, heading, rate of turn and status, or an aid's flags.
  message: Readonly<Record<string, unknown>>
  node: SkNode
}

// The paths whose values a position report's message also carries, which
// the report goes out with: a vessel's motion and status, an aid to
// navigation's flags.
export const VESSEL_MESSAGE_PATHS = [
  'navigation.speedOverGround',
  'navigation.courseOverGroundTrue',
  'navigation.headingTrue',
  'navigation.rateOfTurn',
  'navigation.state'
]
export const ATON_MESSAGE_PATHS = ['virtual', 'offPosition']

// One message's values arrive one path at a time, all under the same
// context, $source and timestamp, which make up its key.
export function messageKey(
  context: string,
  update: { $source?: unknown; timestamp?: unknown }
): string | undefined {
  return typeof update.$source === 'string' &&
    typeof update.timestamp === 'string'
    ? `${context}|${update.$source}|${update.timestamp}`
    : undefined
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
// The UTC second of a type 21 report, which ggencoder always writes as 60
// ("not available"); a receiver reads the off-position flag only with a
// second of 0 to 59.
const AIS_TYPE21_UTC_SECOND_BIT = 253
const AIS_TYPE21_UTC_SECOND_BITS = 6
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
  // n2k-signalk's short forms of 11 and 12.
  'towing astern': 11,
  'pushing ahead or towing alongside': 12,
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
// All the PGNs of AIS messages from other stations: the position reports
// and the class A and class B static reports.
const AIS_PGNS: ReadonlySet<number> = new Set([
  ...AIS_POSITION_PGNS,
  129794,
  129809,
  129810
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

function str(node: unknown, path: string): string | undefined {
  const value = leaf(node, path)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// Whether a delta or a data model value came in as one of the given AIS
// messages. Signal K records the PGN or sentence each value came from; a
// value that a plugin set has neither, so the AIS targets a plugin brings
// from the internet (signalk-p2p, an AIS sharing service) are never
// passed on as received.
function isAisMessage(
  message: { pgn?: unknown; sentence?: unknown },
  pgns: ReadonlySet<number>
): boolean {
  return (
    (typeof message.pgn === 'number' && pgns.has(message.pgn)) ||
    message.sentence === AIS_RECEIVED_SENTENCE
  )
}

function validPosition(
  value: unknown
): { latitude: number; longitude: number } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { latitude, longitude } = value as SkNode
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180 ||
    (Math.abs(latitude) < NULL_ISLAND_EPSILON_DEG &&
      Math.abs(longitude) < NULL_ISLAND_EPSILON_DEG)
  ) {
    return undefined
  }
  return { latitude, longitude }
}

// Whether a delta update came in as an AIS position message: one the own
// receiver heard.
export function isReceivedReport(update: {
  source?: unknown
  $source?: unknown
}): boolean {
  const source = update.source as
    { pgn?: unknown; sentence?: unknown } | undefined
  if (source === undefined || source === null) return false
  return (
    isAisMessage(source, AIS_POSITION_PGNS) &&
    typeof update.$source === 'string'
  )
}

// The position report a delta update carries, when it came in as an AIS
// message.
export function positionReportOf(
  context: string,
  update: { source?: unknown; $source?: unknown; timestamp?: unknown },
  value: unknown
): Report | undefined {
  if (!isReceivedReport(update)) return undefined
  if (typeof update.$source !== 'string') return undefined
  if (typeof update.timestamp !== 'string') return undefined
  const position = validPosition(value)
  if (position === undefined) return undefined
  return {
    context,
    ...position,
    source: update.$source,
    timestamp: update.timestamp
  }
}

// The target a position report belongs to, read from its node in the data
// model; undefined when it is not one to report.
export function readTarget(
  node: unknown,
  kind: TargetKind | undefined,
  report: Report,
  message: Readonly<Record<string, unknown>> = {}
): Target | undefined {
  if (node === null || typeof node !== 'object') return undefined
  const mmsi = leaf(node, 'mmsi')
  if (typeof mmsi !== 'string' || !MMSI_PATTERN.test(mmsi)) return undefined
  const target: Target = {
    mmsi,
    kind: 'A',
    latitude: report.latitude,
    longitude: report.longitude,
    report,
    message,
    node: node as SkNode
  }
  const resolvedKind = targetKind(target, kind)
  if (resolvedKind === undefined) return undefined
  target.kind = resolvedKind
  return target
}

// Class A and B come from the transponder class the AIS decoder recorded.
// A vessel without one (or a SAR aircraft) is not re-sent: guessing the
// class would pick the wrong report type. Under atons an AIS decoder also
// files base stations (NMEA 0183 message type 4, class BASE), which are
// not aids to navigation, so an aid needs the class ATON.
function targetKind(
  target: Target,
  kind: TargetKind | undefined
): TargetKind | undefined {
  const aisClass = receivedStr(target, 'sensors.ais.class')
  if (kind === 'ATON') return aisClass === 'ATON' ? 'ATON' : undefined
  if (aisClass === 'A' || aisClass === 'B') return aisClass
  return undefined
}

// The entries a data model path holds, each with its $source: the
// per-source `values` once more than one source sets the path, else the
// leaf. A path that continues into the leaf's value (design.length.overall)
// is followed into each entry's value.
function entriesAt(
  node: unknown,
  path: string
): Array<{ source: string | undefined; entry: SkNode; value: unknown }> {
  let current: unknown = node
  const keys = path.split('.')
  let i = 0
  for (; i < keys.length; i++) {
    if (current === null || typeof current !== 'object') return []
    const object = current as SkNode
    if ('value' in object || 'values' in object) break
    current = object[keys[i]!]
  }
  if (current === null || typeof current !== 'object') return []
  const leafNode = current as SkNode
  const rest = keys.slice(i)
  const follow = (value: unknown): unknown => {
    let v = value
    for (const key of rest) {
      if (v === null || typeof v !== 'object') return undefined
      v = (v as SkNode)[key]
    }
    return v === null ? undefined : v
  }
  const values = leafNode.values
  if (values !== null && typeof values === 'object') {
    return Object.entries(values as SkNode)
      .filter(([, entry]) => entry !== null && typeof entry === 'object')
      .map(([source, entry]) => ({
        source,
        entry: entry as SkNode,
        value: follow((entry as SkNode).value)
      }))
  }
  return [
    {
      source:
        typeof leafNode.$source === 'string' ? leafNode.$source : undefined,
      entry: leafNode,
      value: follow(leafNode.value)
    }
  ]
}

// A value the report's message carried. One it did not carry, such as a
// heading the target sent as not available, reads as not available, not
// as an earlier message's.
function fromReport(target: Target, path: string): unknown {
  const value = target.message[path]
  return value === null ? undefined : value
}

// The newest value that came in as an AIS message: static data, which a
// target sends less often than its position. Name, call sign and IMO number are kept without their source
// in the data model and are read as they are.
function fromReceiver(target: Target, path: string): unknown {
  let newest: { value: unknown; at: number } | undefined
  for (const candidate of entriesAt(target.node, path)) {
    if (candidate.value === undefined) continue
    if (!isAisMessage(candidate.entry, AIS_PGNS)) continue
    const at =
      typeof candidate.entry.timestamp === 'string'
        ? Date.parse(candidate.entry.timestamp)
        : NaN
    const time = Number.isNaN(at) ? -Infinity : at
    if (newest === undefined || time > newest.at) {
      newest = { value: candidate.value, at: time }
    }
  }
  return newest?.value
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function reportNum(target: Target, path: string): number | undefined {
  return asNum(fromReport(target, path))
}

function receivedNum(target: Target, path: string): number | undefined {
  return asNum(fromReceiver(target, path))
}

function receivedStr(target: Target, path: string): string | undefined {
  return asStr(fromReceiver(target, path))
}

function sogKn(target: Target): number {
  const sog = reportNum(target, 'navigation.speedOverGround')
  if (sog === undefined) return AIS_SOG_NOT_AVAILABLE_KN
  return forEncoder(clamp(sog * 1.9438444924574, 0, AIS_SOG_MAX_KN), 10)
}

function normalizedDeg(rad: number): number {
  return ((((rad * 180) / Math.PI) % 360) + 360) % 360
}

function cogDeg(target: Target): number {
  const cog = reportNum(target, 'navigation.courseOverGroundTrue')
  return cog === undefined
    ? AIS_COG_NOT_AVAILABLE_DEG
    : forEncoder(normalizedDeg(cog), 10, 3600)
}

function headingDeg(target: Target): number {
  const heading = reportNum(target, 'navigation.headingTrue')
  return heading === undefined
    ? AIS_HEADING_NOT_AVAILABLE
    : forEncoder(normalizedDeg(heading), 1, 360)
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
  const state = asStr(fromReport(target, 'navigation.state'))
  return state === undefined
    ? AIS_NAVSTATUS_DEFAULT
    : (NAV_STATUS[state] ?? AIS_NAVSTATUS_DEFAULT)
}

// ggencoder truncates every field to its unit (parseInt, toward zero):
// 9.7 kn that went through m/s as 9.6999 would go out as 9.6. Hand it the
// nearest unit plus half a unit away from zero, so it lands on the
// nearest one, and the same message decoded from NMEA 2000 and from NMEA
// 0183 encodes the same. A unit count reaching `wrap` (a full turn)
// starts again at zero.
function forEncoder(value: number, unitsPerValue: number, wrap?: number) {
  let units = Math.round(value * unitsPerValue)
  if (wrap !== undefined && units >= wrap) units -= wrap
  return (units + Math.sign(units) * 0.5) / unitsPerValue
}

// AIS gives a position in 1/10000 minute.
const AIS_POSITION_UNITS_PER_DEG = 600000
export function aisCoordinate(deg: number): number {
  return forEncoder(deg, AIS_POSITION_UNITS_PER_DEG)
}

export function positionReport(target: Target): string[] {
  if (target.kind === 'ATON') return atonReport(target)
  const common = {
    repeat: 0,
    mmsi: target.mmsi,
    lat: aisCoordinate(target.latitude),
    lon: aisCoordinate(target.longitude),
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
          rot: rotField(reportNum(target, 'navigation.rateOfTurn'))
        })
      : new AisEncode({ ...common, aistype: 18 })
  return [encoded.nmea]
}

function atonReport(target: Target): string[] {
  const { node } = target
  const heard = Date.parse(target.report.timestamp)
  const second = Number.isNaN(heard)
    ? undefined
    : new Date(heard).getUTCSeconds()
  const encoded = new AisEncode({
    aistype: 21,
    repeat: 0,
    mmsi: target.mmsi,
    lat: aisCoordinate(target.latitude),
    lon: aisCoordinate(target.longitude),
    accuracy: 0,
    aid_type: receivedNum(target, 'atonType.id') ?? 0,
    atonname: aisText(str(node, 'name')),
    virtual_aid: fromReport(target, 'virtual') === true ? 1 : 0,
    off_position:
      second !== undefined && fromReport(target, 'offPosition') === true
        ? 1
        : 0,
    raim: 0,
    assigned: 0,
    ...dimensions(target)
  })
  const sentence = withPayloadBits(encoded.nmea, AIS_TYPE21_BITS)
  return [
    second === undefined
      ? sentence
      : withPayloadField(
          sentence,
          AIS_TYPE21_UTC_SECOND_BIT,
          AIS_TYPE21_UTC_SECOND_BITS,
          second
        )
  ]
}

// Overwrite `length` bits from `start` of a one-sentence message's
// payload with `value`, in AIS 6-bit armoring, with a new checksum.
function withPayloadField(
  nmea: string,
  start: number,
  length: number,
  value: number
): string {
  const fields = nmea.slice(0, nmea.indexOf('*')).split(',')
  const payload = fields[5] ?? ''
  const bits = [...payload]
    .map((c) => {
      const v = c.charCodeAt(0) - 48
      return (v > 40 ? v - 8 : v).toString(2).padStart(6, '0')
    })
    .join('')
  if (start + length > bits.length) return nmea
  const patched =
    bits.slice(0, start) +
    value.toString(2).padStart(length, '0') +
    bits.slice(start + length)
  let armored = ''
  for (let i = 0; i < patched.length; i += 6) {
    const v = parseInt(patched.slice(i, i + 6), 2)
    armored += String.fromCharCode(v < 40 ? v + 48 : v + 56)
  }
  fields[5] = armored
  const body = fields.join(',')
  return body + '*' + checksum(body)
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
  const shipType = receivedNum(target, 'design.aisShipType.id')
  const dims = dimensions(target)
  // Any dimension known: a target may report its antenna position from
  // the bow (A) without the length that would give B.
  const hasDims =
    dims.dimA !== 0 || dims.dimB !== 0 || dims.dimC !== 0 || dims.dimD !== 0
  if (target.kind === 'ATON') return []
  if (target.kind === 'A') {
    const imo = str(node, 'registrations.imo')?.replace(/\D/g, '')
    const draft =
      receivedNum(target, 'design.draft.current') ??
      receivedNum(target, 'design.draft.maximum')
    const destination = aisText(
      receivedStr(target, 'navigation.destination.commonName')
    )
    const voyageEta = eta(receivedStr(target, 'navigation.destination.eta'))
    if (
      name === undefined &&
      callsign === undefined &&
      !imo &&
      shipType === undefined &&
      !hasDims &&
      draft === undefined &&
      destination === undefined &&
      voyageEta === AIS_ETA_NOT_AVAILABLE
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
      ...voyageEta,
      draught:
        draft === undefined
          ? 0
          : forEncoder(clamp(draft, 0, AIS_DRAUGHT_MAX_M), 10),
      destination
    })
    return fragment(encoded.nmea)
  }
  // An auxiliary craft (MMSI 98...) carries its mothership's MMSI where
  // other vessels carry their dimensions. The data model does not hold
  // that MMSI, so the field stays 0 and no part B goes out for it alone.
  const auxiliary = target.mmsi.startsWith('98')
  const partBDims = auxiliary ? { dimA: 0, dimB: 0, dimC: 0, dimD: 0 } : dims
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
  if (
    shipType !== undefined ||
    callsign !== undefined ||
    (hasDims && !auxiliary)
  ) {
    messages.push(
      new AisEncode({
        aistype: 24,
        repeat: 0,
        part: 1,
        mmsi: target.mmsi,
        cargo: shipType ?? 0,
        callsign,
        ...partBDims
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
// Each axis stands on its own: an offset known along one of them keeps
// its values when the other is missing.
function dimensions(target: Target): {
  dimA: number
  dimB: number
  dimC: number
  dimD: number
} {
  const length = receivedNum(target, 'design.length.overall') ?? 0
  const beam = receivedNum(target, 'design.beam') ?? 0
  const fromBow = receivedNum(target, 'sensors.ais.fromBow')
  const fromCenter = receivedNum(target, 'sensors.ais.fromCenter')
  const bowStern = (m: number) => clamp(Math.round(m), 0, AIS_DIM_BOW_STERN_MAX)
  const side = (m: number) => clamp(Math.round(m), 0, AIS_DIM_SIDE_MAX)
  return {
    ...(fromBow === undefined
      ? { dimA: 0, dimB: bowStern(length) }
      : { dimA: bowStern(fromBow), dimB: bowStern(length - fromBow) }),
    ...(fromCenter === undefined
      ? { dimC: 0, dimD: side(beam) }
      : {
          dimC: side(beam / 2 + fromCenter),
          dimD: side(beam / 2 - fromCenter)
        })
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
