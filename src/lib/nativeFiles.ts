/**
 * Saving a generated file (PDF receipt, statement, ...) on the device.
 *
 * In a web browser a hidden <a download> link works. Inside the Android app's web view it does NOT: the view silently
 * ignores `download` on blob: links, so tapping "Download" did nothing. On the phone the file is therefore written with
 * the Capacitor Filesystem plugin and handed to Android's share sheet ("Save to Drive", "Open with PDF viewer", ...),
 * which is the same method the Excel export uses.
 */
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

/** True only inside the installed Android/iOS app (not a phone's browser). */
export function isNativeApp(): boolean {
  try { return Capacitor.isNativePlatform(); } catch { return false; }
}

/** A file name that is safe on every file system. */
export function safeFileName(name: string, fallback = 'EstateMaster_Document.pdf'): string {
  const cleaned = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return cleaned || fallback;
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.onload = () => {
      const text = String(reader.result || '');
      const comma = text.indexOf(',');
      resolve(comma >= 0 ? text.slice(comma + 1) : text);
    };
    reader.readAsDataURL(blob);
  });
}

const isShareCancelled = (err: unknown) => /cancel|dismiss/i.test(String((err as any)?.message || err || ''));

/**
 * Puts the file where the person can use it: the share sheet on the phone, a normal download in a browser.
 * Throws an Error with a message fit for the user if the file could not be saved.
 */
export async function saveFile(blob: Blob, filename: string, opts: { dialogTitle?: string } = {}): Promise<void> {
  const name = safeFileName(filename);
  if (!blob || !blob.size) throw new Error('The document is empty, so there is nothing to save.');

  if (isNativeApp()) {
    let uri: string;
    try {
      const data = await blobToBase64(blob);
      const written = await Filesystem.writeFile({ path: name, data, directory: Directory.Cache });
      uri = written.uri;
      // A copy in Documents too, where the phone allows it (not essential, so a refusal is ignored).
      Filesystem.writeFile({ path: name, data, directory: Directory.Documents }).catch(() => undefined);
    } catch (err: any) {
      throw new Error(`Could not save the file on this phone (${String(err?.message || err).slice(0, 120)}).`);
    }
    try {
      await Share.share({ title: name, url: uri, dialogTitle: opts.dialogTitle || 'Save or open this document' });
    } catch (err) {
      if (isShareCancelled(err)) return; // the person closed the sheet: the file is still saved
      throw new Error('The file was saved but the phone could not open the share sheet.');
    }
    return;
  }

  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
