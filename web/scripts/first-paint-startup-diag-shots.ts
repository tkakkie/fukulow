import { crc32 } from 'node:zlib'

// tEXt keeps the diagnostic classification in the PNG without changing the pixels.
export function labelStartupPng(png: Buffer, label: string) {
  const typeAndText = Buffer.from(`tEXtClassification\0${label}`, 'latin1')
  const chunk = Buffer.alloc(typeAndText.length + 8)
  chunk.writeUInt32BE(typeAndText.length - 4)
  typeAndText.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(typeAndText), chunk.length - 4)
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)])
}

export function startupScreenshotSchedule<T>(capture: (label: string) => Promise<T>, label: string, enabled: boolean) {
  return enabled ? capture(label) : Promise.resolve(null)
}
