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
import { lookup as dnsLookup } from 'dns'
import { isIP } from 'net'

// How long an address is used before it is looked up again, and how soon a
// failed lookup is repeated.
const REFRESH_MS = 5 * 60 * 1000
const RETRY_MS = 30 * 1000

type Callback = (err: Error | null, address: string) => void
export type Lookup = (host: string, callback: Callback) => void

const lookupIPv4: Lookup = (host, callback) =>
  dnsLookup(host, { family: 4 }, callback)

// The addresses of the endpoints' hosts. A UDP send to a host name looks the
// name up itself and holds the report until then. On a boat without internet
// those reports pile up, and once the connection is back all of them go out,
// hours old and with nothing in them that says so. So names are looked up
// here, and a report goes to a known address or nowhere.
export class AddressBook {
  private readonly addresses = new Map<string, string>()
  private readonly failing = new Set<string>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private closed = false

  constructor(
    hosts: Iterable<string>,
    private readonly warn: (msg: string) => void,
    // Called when a name gets its first address.
    private readonly onFound: () => void,
    private readonly lookup: Lookup = lookupIPv4
  ) {
    for (const host of new Set(hosts)) {
      if (isIP(host)) this.addresses.set(host, host)
      else this.refresh(host)
    }
  }

  // The last address known, also while the name cannot be looked up now.
  addressOf(host: string): string | undefined {
    return this.addresses.get(host)
  }

  close(): void {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private refresh(host: string): void {
    this.lookup(host, (err, address) => {
      if (this.closed) return
      if (err) {
        // Once per outage, not every 30 seconds of it.
        if (!this.failing.has(host)) {
          this.warn(`aisreporter: cannot look up ${host}: ${err.message}`)
        }
        this.failing.add(host)
      } else {
        this.failing.delete(host)
        const first = !this.addresses.has(host)
        this.addresses.set(host, address)
        if (first) this.onFound()
      }
      this.timers.set(
        host,
        setTimeout(() => this.refresh(host), err ? RETRY_MS : REFRESH_MS)
      )
    })
  }
}
