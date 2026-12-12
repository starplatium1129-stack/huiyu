/** Shared pixel kernel keeps main and worker line previews byte-equivalent. */
export function grayLinePixels(data: Uint8ClampedArray, inverted: boolean) {
  for (let index = 0; index < data.length; index += 4) {
    const gray = (data[index]! + data[index + 1]! + data[index + 2]!) / 3
    const value = Math.round(inverted ? 255 - gray : gray)
    data[index] = data[index + 1] = data[index + 2] = value
  }
}
