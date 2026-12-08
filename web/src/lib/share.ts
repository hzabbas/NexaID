import type { LookupProfile } from '../types';

/** Injected by the Android shell (`addJavascriptInterface`); absent in a normal browser. */
export interface NexaIDAndroidBridge {
  shareText: (title: string, text: string) => void;
  shareImage: (fileName: string, dataUrl: string) => void;
  saveImage: (fileName: string, dataUrl: string) => void;
}

declare global {
  interface Window {
    NexaIDAndroid?: NexaIDAndroidBridge;
  }
}

const PLATFORM_LABEL: Record<LookupProfile['platform'], string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  bale: 'Bale',
  rubika: 'Rubika',
};

/** A compact, human-readable summary of everything the lookup found. */
export function buildProfileShareText(result: LookupProfile): string {
  const lines: string[] = [];
  const name = result.displayName || PLATFORM_LABEL[result.platform];
  lines.push(`${name} on ${PLATFORM_LABEL[result.platform]}`);

  const handles = result.usernames?.length
    ? result.usernames
    : result.username
      ? [result.username]
      : [];
  if (handles.length) lines.push(handles.map((handle) => `@${handle}`).join(' · '));
  if (result.phone) lines.push(result.phone);

  const profileLink =
    result.platform === 'telegram' && handles[0]
      ? `https://t.me/${handles[0]}`
      : result.platform === 'bale' && handles[0]
        ? `https://ble.ir/${handles[0]}`
        : result.platform === 'rubika' && handles[0]
          ? `https://rubika.ir/${handles[0]}`
          : result.phone
            ? `https://wa.me/${result.phone.replace(/\D/g, '')}`
            : undefined;
  if (profileLink) lines.push(profileLink);

  if (result.userId) lines.push(`${PLATFORM_LABEL[result.platform]} ID: ${result.userId}`);
  if (result.bio) lines.push(`About: ${result.bio}`);
  if (result.lastSeen) lines.push(`Status: ${result.lastSeen}`);
  if (result.birthday) lines.push(`Birthday: ${result.birthday}`);
  if (result.businessDetails?.category) lines.push(`Business: ${result.businessDetails.category}`);
  for (const detail of result.extraDetails ?? []) {
    lines.push(`${detail.label}: ${detail.value}`);
  }
  lines.push('Found with NexaID');
  return lines.join('\n');
}

function fileSafeName(value: string): string {
  const cleaned = value
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'nexaid-profile';
}

export function imageFileName(
  result: LookupProfile,
  index: number,
  total: number
): string {
  const base = fileSafeName(result.displayName || result.phone || result.userId || 'profile');
  const suffix = total > 1 ? `-${index + 1}` : '';
  return `${result.platform}-${base}${suffix}.jpg`;
}

/**
 * Shares a profile summary. On Android the native bridge opens the system chooser (Telegram,
 * WhatsApp, mail...); in a browser the Web Share API is used when available, otherwise the
 * summary is copied to the clipboard.
 */
export async function shareProfile(result: LookupProfile): Promise<'shared' | 'copied' | 'failed'> {
  const title = `${result.displayName || PLATFORM_LABEL[result.platform]} · NexaID`;
  const text = buildProfileShareText(result);

  if (window.NexaIDAndroid) {
    window.NexaIDAndroid.shareText(title, text);
    return 'shared';
  }

  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return 'shared';
    } catch {
      // A dismissed share sheet is not an error worth reporting; fall through to copying.
    }
  }

  try {
    await navigator.clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}

/** Shares one profile image through the platform chooser, or downloads it as a fallback. */
export async function shareImage(fileName: string, dataUrl: string): Promise<void> {
  if (window.NexaIDAndroid) {
    window.NexaIDAndroid.shareImage(fileName, dataUrl);
    return;
  }

  if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], fileName, { type: blob.type || 'image/jpeg' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: fileName });
        return;
      }
    } catch {
      // Fall through to a plain download
    }
  }

  downloadImage(fileName, dataUrl);
}

/** Saves an image through the Android bridge when present, otherwise via an anchor download. */
export function downloadImage(fileName: string, dataUrl: string): void {
  if (window.NexaIDAndroid) {
    window.NexaIDAndroid.saveImage(fileName, dataUrl);
    return;
  }

  const anchor = document.createElement('a');
  anchor.href = dataUrl;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
