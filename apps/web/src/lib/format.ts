/** Amounts arrive as decimal strings; format for display only (never compute with floats). */
export function money(amount: string, currency = 'USD') {
  const [int, frac = '00'] = amount.split('.');
  const neg = int.startsWith('-');
  const digits = neg ? int.slice(1) : int;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}.${frac.padEnd(2, '0').slice(0, 2)} ${currency}`;
}

export const dateTime = (iso: string) => new Date(iso).toLocaleString();
