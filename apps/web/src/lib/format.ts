export function money(cents: number, currency: string): string {
  if (cents === 0) return 'Gratis';
  return new Intl.NumberFormat('es', { style: 'currency', currency, maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

export const periodText = (p: 'monthly' | 'yearly') => (p === 'yearly' ? 'año' : 'mes');
