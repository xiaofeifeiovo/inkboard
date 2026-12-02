/**
 * `.inkboard` open / save and PNG download. Uses the File System Access API where available
 * (Chrome, Edge — "保存" then rewrites the same file), else `<input type="file">` and a Blob download
 * (Safari, Firefox, iPadOS, Android).
 */

interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}
interface WritableFileStream {
  write(data: Blob | string): Promise<void>;
  close(): Promise<void>;
}
export interface FileHandleLike {
  readonly name: string;
  getFile(): Promise<File>;
  createWritable?(): Promise<WritableFileStream>;
}
interface FsaWindow {
  showOpenFilePicker?: (options?: { types?: FilePickerAcceptType[]; multiple?: boolean; excludeAcceptAllOption?: boolean }) => Promise<FileHandleLike[]>;
  showSaveFilePicker?: (options?: { suggestedName?: string; types?: FilePickerAcceptType[] }) => Promise<FileHandleLike>;
}

export const INKBOARD_EXTENSION = '.inkboard';
const INKBOARD_TYPES: FilePickerAcceptType[] = [
  { description: 'Inkboard', accept: { 'application/x-inkboard+json': [INKBOARD_EXTENSION] } },
];

const fsa = (): FsaWindow => (typeof window === 'undefined' ? {} : (window as unknown as FsaWindow));

export function supportsFileSystemAccess(): boolean {
  return typeof fsa().showOpenFilePicker === 'function' && typeof fsa().showSaveFilePicker === 'function';
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** "notes.inkboard" → "notes". */
export function baseName(fileName: string): string {
  return fileName.toLowerCase().endsWith(INKBOARD_EXTENSION) ? fileName.slice(0, -INKBOARD_EXTENSION.length) : fileName.replace(/\.[^.]+$/, '');
}

export interface OpenedFile {
  name: string;
  text: string;
  handle: FileHandleLike | null;
}

/** Lets the user pick an `.inkboard` file; null when cancelled. */
export async function pickInkboardFile(): Promise<OpenedFile | null> {
  const picker = fsa().showOpenFilePicker;
  if (picker) {
    try {
      const [handle] = await picker({ types: INKBOARD_TYPES, multiple: false });
      const file = await handle.getFile();
      return { name: file.name, text: await file.text(), handle };
    } catch (error) {
      if (isAbortError(error)) return null;
      throw error;
    }
  }
  const files = await pickFilesWithInput(`${INKBOARD_EXTENSION},application/json`, false);
  if (files.length === 0) return null;
  return { name: files[0].name, text: await files[0].text(), handle: null };
}

/** Hidden `<input type="file">`; resolves with [] when the dialog is dismissed (where detectable). */
export function pickFilesWithInput(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

export interface SaveResult {
  name: string;
  handle: FileHandleLike | null;
}

/**
 * Writes `json`. With a writable `handle` (and not `saveAs`) the same file is overwritten;
 * otherwise a save picker or a download is used. Null when the user cancelled.
 */
export async function saveInkboardFile(
  json: string,
  suggestedName: string,
  handle: FileHandleLike | null,
  saveAs: boolean,
): Promise<SaveResult | null> {
  const blob = new Blob([json], { type: 'application/json' });
  const fileName = suggestedName.endsWith(INKBOARD_EXTENSION) ? suggestedName : suggestedName + INKBOARD_EXTENSION;
  try {
    let target = !saveAs ? handle : null;
    const savePicker = fsa().showSaveFilePicker;
    if (!target && savePicker) target = await savePicker({ suggestedName: fileName, types: INKBOARD_TYPES });
    if (target?.createWritable) {
      const stream = await target.createWritable();
      await stream.write(blob);
      await stream.close();
      return { name: target.name, handle: target };
    }
  } catch (error) {
    if (isAbortError(error)) return null;
    throw error;
  }
  downloadBlob(blob, fileName);
  return { name: fileName, handle: null };
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
