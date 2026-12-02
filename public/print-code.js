export const effectLetters = Object.freeze(Object.fromEntries(
  Array.from('ABCDEFGHIJKLMNOPQRSTUVWYZ', letter => [letter.charCodeAt(0) - 64, letter])
));

export function formatPrintCode(photoCode, effect) {
  return effectLetters[effect] + photoCode;
}

export function parsePrintCode(value) {
  // The offline prototype uses the original three effects.
  const current = /^([ABC])(\d{3})$/.exec(value);
  if (current) {
    const [, letter, photoCode] = current;
    return {photoCode, effect: letter.charCodeAt(0) - 64};
  }
  // Older iPad sessions and previously issued codes used a numerical suffix.
  const legacy = /^(\d{3})([123])$/.exec(value);
  if (legacy) return {photoCode: legacy[1], effect: Number(legacy[2])};
  return null;
}
