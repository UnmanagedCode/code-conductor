// What Settings → Servers says about the connection this cc opens to another one.
// `own` is this cc's name.
import type { UplinkRow } from '@shared/wireRows';

/** The other cc: its name, and until it is known the host and port of the address. */
export const uplinkPlace = ({ url, status: { name } }: UplinkRow): string => name ?? new URL(url).host;

/** `accept`: the button that accepts the certificate shown. `retries`: when this cc tries again by itself. */
export type UplinkText = { label: string; text?: string; accept?: string; retries?: string };

export function uplinkText(own: string, row: UplinkRow): UplinkText {
  const { url, hasLogin, certificate, status: { state, detail } } = row;
  const place = uplinkPlace(row);
  const cause = detail ? ` (${detail})` : '';
  const soon = `${own} keeps trying by itself, every few seconds.`;
  const later = `${own} tries again by itself about once a minute.`;
  switch (state) {
    case 'connecting': return { label: 'Connecting…' };
    case 'connected': return { label: `Shown in ${place}` };
    case 'unreachable': return { label: 'Not connected', retries: soon, text: `${own} cannot connect to ${place}${cause}. Check that cc runs there and that the address opens in a browser on ${own}.` };
    case 'login_refused': return hasLogin
      ? { label: 'Login refused', retries: later, text: `${place} does not accept the stored user name and password. Press Edit and enter the right ones.` }
      : { label: 'Login needed', retries: later, text: `${place} asks for a user name and password. Press Edit and enter them.` };
    // The server forgets an accepted certificate when the address changes, so one that is stored was accepted at this address.
    case 'certificate': return certificate === null
      ? { label: 'Certificate not trusted', retries: later, accept: 'Accept this certificate', text: `${own} does not trust the certificate of ${place}${cause}. That is normal for a share with a self-signed certificate. Compare this fingerprint with the one of that share, and accept it only if they are the same.` }
      : { label: 'Certificate changed', retries: later, accept: 'Accept the new certificate', text: `${place} has a different certificate than the one you accepted before. That happens when a share is made again. If nobody did that, do not accept it: someone else may be answering at that address.` };
    case 'key_refused': return { label: 'Key refused', retries: later, text: `${place} does not accept this key. It was replaced, or ${own} was removed there. Get a new key for ${own} on ${place}, in Settings → Servers, then press Edit and enter it.` };
    case 'in_use': return { label: 'Key already in use', retries: soon, text: `Another computer is connected to ${place} with this key. Add ${own} as a server of its own on ${place}, in Settings → Servers, then press Edit and enter the key you get.` };
    case 'self': return { label: `Leads back to ${own}`, retries: later, text: `This address is ${own} itself. Press Edit and enter the address of the cc that should show ${own}.` };
    case 'outdated': return { label: 'Version too old', retries: soon, text: `cc on ${place} and cc on ${own} do not fit together. Update cc on ${place}, and on ${own} if that does not help.` };
    case 'not_cc': return { label: 'Not a cc', retries: soon, text: `Something answers at ${url}, but it is not a cc${cause}. Check the address. A share with a sign-in page of its own does not work.` };
  }
}
