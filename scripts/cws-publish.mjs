#!/usr/bin/env node
// Uploads a packaged zip to the Chrome Web Store and (optionally) submits it for review.
// Used by .github/workflows/release.yml. Needs CWS_EXTENSION_ID, CWS_CLIENT_ID,
// CWS_CLIENT_SECRET and CWS_REFRESH_TOKEN. ZIP_PATH points at the zip; CWS_PUBLISH=false
// uploads it as a draft without submitting it.

import fs from 'node:fs';
import path from 'node:path';

const env = name => (process.env[name] || '').trim();

async function accessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env('CWS_CLIENT_ID'),
      client_secret: env('CWS_CLIENT_SECRET'),
      refresh_token: env('CWS_REFRESH_TOKEN'),
      grant_type: 'refresh_token'
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Could not get a Google access token: ${data.error || res.status} ${data.error_description || ''}`.trim());
  }
  return data.access_token;
}

async function upload(id, token, zipPath) {
  const res = await fetch(`https://www.googleapis.com/upload/chromewebstore/v1.1/items/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'x-goog-api-version': '2', 'content-type': 'application/zip' },
    body: fs.readFileSync(zipPath)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.uploadState === 'FAILURE') {
    const details = data.itemError?.map(e => `${e.error_code}: ${e.error_detail}`).join('; ') || JSON.stringify(data);
    throw new Error(`Upload failed (${res.status}): ${details}`);
  }
  console.log(`Uploaded ${path.basename(zipPath)} (uploadState=${data.uploadState || 'OK'})`);
}

async function publish(id, token) {
  const res = await fetch(`https://www.googleapis.com/chromewebstore/v1.1/items/${encodeURIComponent(id)}/publish?publishTarget=default`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-goog-api-version': '2', 'content-length': '0' }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Submit for review failed (${res.status}): ${JSON.stringify(data)}`);
  console.log(`Submitted for review: ${(data.status || ['OK']).join(', ')} ${(data.statusDetail || []).join(' ')}`.trim());
}

const missing = ['CWS_EXTENSION_ID', 'CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN'].filter(n => !env(n));
if (missing.length) {
  console.error(`Missing: ${missing.join(', ')}`);
  process.exit(1);
}
const zipPath = env('ZIP_PATH');
if (!zipPath || !fs.existsSync(zipPath)) {
  console.error(`ZIP_PATH not found: ${zipPath || '(unset)'}`);
  process.exit(1);
}

try {
  const token = await accessToken();
  await upload(env('CWS_EXTENSION_ID'), token, zipPath);
  if (env('CWS_PUBLISH') === 'false') console.log('CWS_PUBLISH=false: uploaded as a draft, not submitted.');
  else await publish(env('CWS_EXTENSION_ID'), token);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
