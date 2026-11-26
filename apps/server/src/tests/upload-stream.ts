import { Readable } from 'node:stream';

export function uploadStream(text: string) {
  return Object.assign(Readable.from([Buffer.from(text)]), { truncated: false });
}
