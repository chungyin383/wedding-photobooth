export const effectLetters = Object.freeze({1:'A', 2:'B', 3:'C'});

export function formatPrintCode(photoCode, effect) {
  return effectLetters[effect] + photoCode;
}

export function parsePrintCode(value) {
  const current = /^([ABC])(\d{3})$/.exec(value);
  if (current) {
    const [, letter, photoCode] = current;
    const effect = Object.keys(effectLetters).find(key => effectLetters[key] === letter);
    return {photoCode, effect: Number(effect)};
  }
  // Older iPad sessions and previously issued codes used a numerical suffix.
  const legacy = /^(\d{3})([123])$/.exec(value);
  if (legacy) return {photoCode: legacy[1], effect: Number(legacy[2])};
  return null;
}
