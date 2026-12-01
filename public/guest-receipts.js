const key = 'photobooth_guest_receipts_v1';
let memory;

export function savedCodes(epoch) {
  const current = memory?.epoch === epoch ? memory.codes : [];
  if (memory?.epoch !== epoch) memory = undefined;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.epoch === epoch && Array.isArray(saved.codes)) {
      const valid = saved.codes.filter(code => typeof code === 'string' && /^[DX]?\d{3}$/.test(code));
      return [...new Set([...valid, ...current].map(code => code.replace(/^D/, 'X')))];
    }
  } catch {
    // Upload and its on-screen receipt still work when browser storage is unavailable.
  }
  return current;
}

export function saveCode(epoch, code) {
  const codes = [code, ...savedCodes(epoch).filter(saved => saved !== code)];
  memory = {epoch, codes};
  try {
    localStorage.setItem(key, JSON.stringify(memory));
  } catch {
    // Keep the receipt in memory until the page closes.
  }
}
