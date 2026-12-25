import crypto from 'node:crypto';
import config from '../../firebase-applet-config.json' with { type: 'json' };

type VerifiedIdentity = { email: string; uid: string };
const invalid = null;

export async function verifyFirebaseIdentity(
  token: unknown, request: typeof fetch = fetch,
): Promise<VerifiedIdentity | null> {
  if (typeof token !== 'string' || token.length > 12000) return invalid;
  const parts = token.split('.');
  if (parts.length !== 3) return invalid;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (claims.aud !== config.projectId || claims.iss !== `https://securetoken.google.com/${config.projectId}` ||
      !claims.sub || claims.exp * 1000 <= Date.now() || claims.email_verified !== true) return invalid;
    // Identity Platform validates token authenticity and current account status.
    const response = await request(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return invalid;
    const info = (await response.json()).users?.[0];
    if (!info || info.disabled || info.localId !== claims.sub || info.emailVerified !== true ||
      typeof info.email !== 'string' || info.email.toLowerCase() !== String(claims.email).toLowerCase() ||
      Number(info.validSince || 0) > claims.auth_time) return invalid;
    return { email: info.email.trim().toLowerCase(), uid: info.localId };
  } catch {
    return invalid;
  }
}

export const newSessionToken = () => crypto.randomBytes(32).toString('base64url');
export const isCurrentSession = (issuedAtIso: string) => {
  const age = Date.now() - Date.parse(issuedAtIso);
  return age >= 0 && age <= 8 * 60 * 60 * 1000;
};
export const isStrongNewPortalPassword = (value: string) =>
  value.length >= 16 && value.length <= 256 && !/^tankman(?:admin|partner)/i.test(value);
export function hashVendorPassword(value: string) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt:${salt}:${crypto.scryptSync(value, salt, 64).toString('hex')}`;
}
export function verifyVendorPassword(value: string, encoded: string | undefined) {
  if (!encoded || !/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/.test(encoded) ||
      !isStrongNewPortalPassword(value)) return false;
  const [, salt, hash] = encoded.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(value, salt, 64), Buffer.from(hash, 'hex'));
}

/** Firebase verifies the signature/current account remotely. Local JWT claims alone never authorize a customer. */
export async function verifyFirebasePhoneIdentity(
  token: unknown, request: typeof fetch = fetch,
): Promise<{ uid: string; phone: string } | null> {
  if (typeof token !== 'string' || token.length > 12000 || token.split('.').length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const phone = claims.phone_number;
    const now = Date.now();
    if (claims.aud !== config.projectId || claims.iss !== `https://securetoken.google.com/${config.projectId}` ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
        !Number.isFinite(claims.exp) || claims.exp * 1000 <= now ||
        !Number.isFinite(claims.auth_time) || Math.abs(now - claims.auth_time * 1000) > 10 * 60_000 ||
        claims.firebase?.sign_in_provider !== 'phone' || typeof phone !== 'string' ||
        !/^\+91[6-9]\d{9}$/.test(phone)) return null;
    const response = await request(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const info = (await response.json()).users?.[0];
    if (!info || info.disabled || info.localId !== claims.sub || info.phoneNumber !== phone ||
        Number(info.validSince || 0) > claims.auth_time) return null;
    return { uid: info.localId, phone: phone.slice(-10) };
  } catch {
    return null;
  }
}
