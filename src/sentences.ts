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

// The NMEA 0183 AIS sentences the own receiver hears, passed on as they
// are: every message type, with all its fields.

// Message types that report a position: class A (1 to 3), class B (18 and
// 19), aids to navigation (21) and long range (27).
const POSITION_TYPES: ReadonlySet<number> = new Set([1, 2, 3, 18, 19, 21, 27])

const RECEIVED = /^![A-Z]{2}VDM,/

// Message type (6 bits), repeat indicator (2) and MMSI (30) open every
// message: 38 bits, in the first 7 characters of 6 bits each.
const HEADER_CHARS = 7
const SPARE_BITS = HEADER_CHARS * 6 - 38

// A tag block's time holds seconds since the epoch up to this many digits,
// milliseconds beyond, as the server's parser reads it.
const TAG_TIME_SECONDS_DIGITS = 12

export interface ReceivedSentence {
  // The sentence, without a tag block.
  nmea: string
  // When its tag block says it was received, in ms since the epoch.
  receivedAt?: number
  // Of a message in several sentences: which one this is, of how many,
  // and the talker, sequential message id and channel that tie them
  // together.
  fragment?: { number: number; count: number; group: string }
  // Read from a message's first sentence.
  mmsi?: string
  position?: boolean
}

export function receivedSentence(line: string): ReceivedSentence | undefined {
  const start = line.indexOf('!')
  if (start < 0) return undefined
  const raw = line.slice(start)
  if (!RECEIVED.test(raw) || !validChecksum(raw)) return undefined
  // Only the part the checksum covers goes on.
  const nmea = raw.slice(0, raw.lastIndexOf('*') + 3)
  const sentence: ReceivedSentence = { nmea }
  const receivedAt = tagTime(line.slice(0, start))
  if (receivedAt !== undefined) sentence.receivedAt = receivedAt
  const fields = nmea.split(',')
  const count = Number(fields[1])
  const number = Number(fields[2])
  if (count > 1) {
    sentence.fragment = {
      number,
      count,
      group: `${fields[0]},${fields[3]},${fields[4]}`
    }
  }
  if (number !== 1) return sentence
  const header = headerBits(fields[5] ?? '')
  if (header === undefined) return sentence
  const type = Math.floor(header / 2 ** 32)
  sentence.mmsi = String(header % 2 ** 30).padStart(9, '0')
  sentence.position = POSITION_TYPES.has(type)
  return sentence
}

// The checksum is the XOR of every character between '!' and '*'.
function validChecksum(nmea: string): boolean {
  const star = nmea.lastIndexOf('*')
  const checksum = nmea.slice(star + 1, star + 3)
  if (star < 0 || !/^[0-9A-Fa-f]{2}$/.test(checksum)) return false
  let sum = 0
  for (let i = 1; i < star; i++) sum ^= nmea.charCodeAt(i)
  return parseInt(checksum, 16) === sum
}

function tagTime(tagBlock: string): number | undefined {
  const digits = /(?:^|[\\,])c:(\d+)/.exec(tagBlock)?.[1]
  if (digits === undefined) return undefined
  const value = Number(digits)
  return digits.length <= TAG_TIME_SECONDS_DIGITS ? value * 1000 : value
}

function headerBits(payload: string): number | undefined {
  if (payload.length < HEADER_CHARS) return undefined
  let bits = 0
  for (let i = 0; i < HEADER_CHARS; i++) {
    const value = sixBits(payload.charCodeAt(i))
    if (value === undefined) return undefined
    bits = bits * 64 + value
  }
  return Math.floor(bits / 2 ** SPARE_BITS)
}

// AIS payload armoring: '0' to 'W' are 0 to 39, '`' to 'w' are 40 to 63.
function sixBits(code: number): number | undefined {
  if (code >= 48 && code <= 87) return code - 48
  if (code >= 96 && code <= 119) return code - 56
  return undefined
}
