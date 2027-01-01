# aisreporter

[![CI](https://github.com/SignalK/aisreporter/actions/workflows/ci.yml/badge.svg)](https://github.com/SignalK/aisreporter/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@signalk/aisreporter.svg)](https://www.npmjs.com/package/@signalk/aisreporter)
[![License](https://img.shields.io/npm/l/@signalk/aisreporter.svg)](https://github.com/SignalK/aisreporter/blob/master/LICENSE)

Signal K server plugin that reports the vessel's position, speed,
heading, and static info to
[MarineTraffic](https://www.marinetraffic.com/),
[AISHub](https://www.aishub.net/), and similar aggregators over UDP.

The plugin generates the raw NMEA AIS messages itself (class B
position-report type 18 + static-data type 24) from Signal K paths. It
does **not** require a real AIS receiver or transceiver.

If your boat has an AIS receiver, the plugin also reports the vessels
and aids to navigation it receives, so your boat contributes them to
the aggregators like a receiving station. NMEA 0183 AIS sentences go
out as they came in, every message type with all its fields. AIS that
comes over NMEA 2000 is encoded from the Signal K data model the same
way as the own vessel's: class A as types 1 and 5, class B as types 18
and 24, aids to navigation as type 21. This is what makes an AIS on
NMEA 2000 usable for that, as the aggregators take NMEA 0183 sentences.
Each report is passed on as it comes in, at the pace the target sends
it; encoded static data goes out with a target's first report and then
at the static rate. A position report heard twice, by two receivers or
by one transponder over both NMEA 2000 and NMEA 0183, goes out once.
Reports older than three minutes are left out: a sentence by the time
in its tag block, an encoded report by its timestamp. A recorded log
played back may carry neither, so switch _Also report the other
vessels_ off while you play one back.

This replaces `ais-forwarder`. While `ais-forwarder` or another plugin
that forwards the received AIS is enabled, the plugin's status asks you
to switch it off, or the aggregators get every report twice. When a
setup saved before _Also report the other vessels_ existed starts, the
plugin keeps the option off and writes that into its settings; a new
setup has it on.

Aggregators accept only data from your own receiver, so the plugin
reports only targets whose position came in as an AIS message: NMEA
2000 PGN 129038, 129039, 129040 or 129041, or an NMEA 0183 VDM
sentence. Targets that a plugin adds, such as the vessels
`signalk-p2p` brings from the internet, are left out without any
setting. If one of your connections itself brings AIS from the
internet, switch _Also report the other vessels_ off. An encoded
report takes speed, course and heading from the same message as the
position, and static data from AIS messages, except name, call sign and IMO number,
which Signal K keeps without their source.

## Installation

Through the Signal K server admin UI — App Store → search for
_aisreporter_ → install. Or from the command line in your `~/.signalk`
dir:

```sh
npm install @signalk/aisreporter
```

Requires [signalk-server](https://github.com/SignalK/signalk-server)
with Node `>=22`.

## Usage

1. Configure vessel MMSI and name in the server admin UI
   (_Server → Settings → Vessel_). Static AIS fields — length, beam,
   callsign, ship type, GPS offset from bow / centre — come from
   [`design.*`](https://signalk.org/specification/1.7.0/doc/vesselsBranch.html#designvessel-design-parameters)
   Signal K paths, usually populated via `defaults.json`.
2. Enable the plugin in _Server → Plugin Config → Ais Reporter_ and
   add one or more UDP endpoints (see
   [Creating stations](#creating-stations) for where to get them).
3. Save. The plugin sends position reports at the configured rate and
   static reports on a slower rate.

![Plugin configuration page](https://user-images.githubusercontent.com/1049678/121819974-c9f05c00-cc98-11eb-943e-814889a81947.png)

### Options

| Key                            | Default | Meaning                                                                                                              |
| ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `endpoints`                    | `[]`    | List of `{ipaddress, port}` UDP destinations.                                                                        |
| `endpoints[].ownvessel`        | `true`  | Report the own vessel to this endpoint. Off sends it only what the own AIS receives.                                 |
| `updaterate`                   | `60` s  | Position report interval (debounced).                                                                                |
| `staticupdaterate`             | `360` s | Static info (name, dimensions, callsign) report interval.                                                            |
| `lastpositonupdate`            | `false` | Keep resending the last known position while position data isn't changing (e.g. GPS off while docked).               |
| `lastpositonupdaterate`        | `180` s | Interval of the last-known-position resend.                                                                          |
| `othervessels`                 | `true`  | Also report the other vessels and aids to navigation your own AIS receives. Off for a setup saved before it existed. |
| `othervesselsstaticupdaterate` | `360` s | Static report interval for other vessels.                                                                            |

The static info written into AIS messages is read from these Signal K
paths, in addition to the vessel MMSI and name:

- `design.length.value.overall`
- `design.beam.value`
- `design.aisShipType.value.id`
- `communication.callsignVhf`
- `sensors.gps.fromBow.value`
- `sensors.gps.fromCenter.value`

## Creating stations

You need an IP address and a UDP port assigned by an aggregator before
the plugin can do anything useful. Request one from:

- [MarineTraffic — My Stations](https://www.marinetraffic.com/en/users/my_account/stations/index)
- [AISHub — Join Us](https://www.aishub.net/join-us)
- [AIS Trail — Add a station](https://app.aistrail.com/stations/new)

[Open Waters AIS](https://openwaters.io/ais/contribute/) needs no
registration: send to `udp.ais.openwaters.io`, port `10110`.

The plugin generates the own vessel's reports itself, from Signal K data.
AISHub takes only reports that an AIS receiver heard over the air, so
switch _Report my own vessel here_ off for it. Open Waters AIS welcomes
the own vessel, too, but no reports relayed from other feeds.

Other receivers that accept plain UDP AIS frames (e.g. a local
OpenCPN) also work.

## Troubleshooting

The repo ships a `udp_listen` shell helper that acts as a fake
receiver. Configure the plugin to send to `localhost:12345`, then run:

```sh
./udp_listen 12345
```

on the same machine to see exactly what the plugin is emitting.

## Contributing

Issues and pull requests welcome at
[SignalK/aisreporter](https://github.com/SignalK/aisreporter).
`npm test` runs the mocha suite; `npm run typecheck` +
`npm run build` guard the TypeScript surface; `npm run mutation` runs
Stryker.

## License

Apache-2.0. See [LICENSE](LICENSE).
