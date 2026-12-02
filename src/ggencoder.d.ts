declare module 'ggencoder' {
  export interface AisEncodeOptions {
    mmsi: string
    aistype?: number
    repeat?: number
    part?: number
    sog?: number | undefined
    accuracy?: number
    lon?: number | undefined
    lat?: number | undefined
    cog?: number | undefined
    hdg?: number | undefined
    cargo?: string | number | undefined
    shipname?: string | undefined
    navstatus?: number
    rot?: number
    imo?: number
    callsign?: string | undefined
    dimA?: number | string
    dimB?: number | string
    dimC?: number | string
    dimD?: number | string
    etaMo?: number
    etaDay?: number
    etaHr?: number
    etaMin?: number
    draught?: number
    destination?: string | undefined
    aid_type?: number
    atonname?: string | undefined
    virtual_aid?: number
    off_position?: number
    raim?: number
    assigned?: number
  }

  export class AisEncode {
    constructor(options: AisEncodeOptions)
    nmea: string
  }
}
