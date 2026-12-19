import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The site can build without the private media bundle. Never advertise a partial upload.
const directory = process.env.ANNA_MEDIA_DIR || '/var/www/gasanovdoc-library/media/anna';
const names = ['bird-dog', 'on-back', 'plank', 'side-plank', 'legs'];
export function annaReady() {
  if (!existsSync(join(directory, '.ready-v1'))) return false;
  for (const name of names) {
    for (const extension of ['mp4', 'jpg']) {
      const file = statSync(join(directory, name + '.' + extension));
      if (!file.isFile() || !file.size) throw new Error('Missing exercise media: ' + name);
    }
  }
  return true;
}
