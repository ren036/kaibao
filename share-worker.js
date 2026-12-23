import './web-version.js';
import './sw.js';
import { importFile } from './library-store.js';

// A POST from an installed Web Share Target is consumed locally, even offline.
const target = new URL('./receive-files', self.registration.scope);
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'POST' || request.url !== target.href) return;
  event.respondWith(receive(request));
});

async function receive(request) {
  const home = new URL('./', self.registration.scope);
  try {
    const origin = request.headers.get('Origin');
    if (origin && origin !== 'null' && origin !== home.origin) throw new Error();
    const form = await request.formData();
    const files = form.getAll('files').filter(file => file instanceof File && file.name);
    if (!files.length) throw new Error();
    await importFile(null, files, { shared: true });
    home.searchParams.set('received', files.length);
  } catch (error) {
    home.searchParams.set('received', error.name === 'QuotaExceededError' ? 'full' : 'error');
  }
  return Response.redirect(home, 303);
}
