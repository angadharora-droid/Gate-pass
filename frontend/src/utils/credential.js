// A sign-in credential is a 6-digit PIN or a password (mirrors backend
// lib/security.js). Exactly six digits counts as a PIN; easy PINs are refused
// when one is set. Anything else is a password (required, no minimum length).
const PIN_RE = /^\d{6}$/;

export const CREDENTIAL_HINT = 'A 6-digit PIN, or a password';

function isWeakPin(pin) {
  const d = [...pin].map(Number);
  const same = d.every(x => x === d[0]);
  const up = d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  const down = d.every((x, i) => i === 0 || x === d[i - 1] - 1);
  return same || up || down;
}

// Error message for a PIN/password being set, or '' when it is acceptable.
export function credentialError(value) {
  const s = String(value ?? '');
  if (PIN_RE.test(s) && isWeakPin(s)) {
    return 'That PIN is too easy to guess — avoid the same digit repeated or a run like 123456';
  }
  return '';
}
