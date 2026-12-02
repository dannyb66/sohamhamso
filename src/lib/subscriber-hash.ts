import { createHmac } from 'node:crypto';

/**
 * HMAC-SHA256(email, pepper) → hex digest. Email is lowercased + trimmed
 * before hashing so two casings of the same address collapse to one row.
 * Shared by the subscribe endpoint and the Resend webhook (suppression).
 */
export function hashEmail(email: string, pepper: string): string {
  return createHmac('sha256', pepper).update(email.toLowerCase().trim()).digest('hex');
}
