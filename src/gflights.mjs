// Monta links diretos do Google Flights (sem gastar API).
// O Google codifica a busca num protobuf em base64 no parâmetro "tfs".

function varint(n) {
  const out = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return out;
}
const vf = (field, value) => [...varint((field << 3) | 0), ...varint(value)];
const bf = (field, bytes) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
const str = (s) => Array.from(new TextEncoder().encode(s));
const airport = (code) => [...vf(1, 1), ...bf(2, str(code))];
// from/to podem ser um aeroporto ('MAD') ou vários (['MAD', 'BCN']): o Google busca todos juntos.
const list = (x) => (Array.isArray(x) ? x : [x]);
const leg = (date, from, to) => [...bf(2, str(date)), ...list(from).flatMap((a) => bf(13, airport(a))), ...list(to).flatMap((a) => bf(14, airport(a)))];

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * legs: [{ date: 'YYYY-MM-DD', from: 'CWB', to: 'MAD' }, ...]
 * 1 trecho = só ida · 2 trechos ida/volta = ida e volta · outros = multi-cidade
 */
export function googleFlightsUrl(legs, { adults = 1, currency = 'BRL', hl = 'pt-BR' } = {}) {
  const same = (a, b) => String(list(a)) === String(list(b));
  const roundTrip = legs.length === 2 && same(legs[0].from, legs[1].to) && same(legs[0].to, legs[1].from);
  const tripType = legs.length === 1 ? 2 : roundTrip ? 1 : 3;
  const bytes = [
    ...vf(2, 0),
    ...legs.flatMap((l) => bf(3, leg(l.date, l.from, l.to))),
    ...vf(8, 1), // adultos (campo repetido: 1 por adulto)
    ...Array(Math.max(0, adults - 1)).fill(0).flatMap(() => vf(8, 1)),
    ...vf(9, 1), // classe econômica
    ...vf(19, tripType),
  ];
  return `https://www.google.com/travel/flights/search?tfs=${b64url(bytes)}&curr=${currency}&hl=${hl}`;
}

export const oneWayUrl = (from, to, date, opts) => googleFlightsUrl([{ from, to, date }], opts);
