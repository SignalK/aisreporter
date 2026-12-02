// A sentence with the checksum of its body.
export function withChecksum(body: string): string {
  let sum = 0
  for (const char of body) sum ^= char.charCodeAt(0)
  return `!${body}*${sum.toString(16).toUpperCase().padStart(2, '0')}`
}
