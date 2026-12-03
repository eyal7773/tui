/**
 * Uploads a built zip to the Chrome Web Store and submits it for review.
 *
 *   node scripts/chrome-store.js dist/tui-navigator-v1.27.0.zip [--staged]
 *
 * Without --staged the new version goes live as soon as it passes review. With
 * it, an approved version waits in the Developer Dashboard until someone
 * presses Publish there.
 *
 * It reads these from the environment (GitHub secrets in the release workflow;
 * README, "Publishing to the Chrome Web Store", says where each comes from):
 *
 *   CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN  an OAuth client and a
 *                                     refresh token for the publisher account
 *   CWS_PUBLISHER_ID                  Developer Dashboard > Publisher > Settings
 *   CWS_ITEM_ID                       the extension's id in the store
 *
 * It talks to the store's V2 API; V1 was switched off on 15 October 2026.
 * The decisions (what a response means, what to send) are pure functions above
 * the CLI, so they are covered by tests without a network.
 */

'use strict';

const fs = require('node:fs');

const API = 'https://chromewebstore.googleapis.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Every address the script calls, for one item of one publisher. */
function endpoints(publisherId, itemId) {
  const name = `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}`;
  return {
    // The /upload/ form is the one that takes the zip as its body; the same
    // path without it is for metadata and does not accept a file.
    upload: `${API}/upload/v2/${name}:upload`,
    status: `${API}/v2/${name}:fetchStatus`,
    publish: `${API}/v2/${name}:publish`
  };
}

/** The body of the publish call. */
function publishBody(staged) {
  return { publishType: staged ? 'STAGED_PUBLISH' : 'DEFAULT_PUBLISH' };
}

/**
 * A version already waiting for review, or null when nothing is.
 *
 * Checked before uploading: a second submission cannot be made while one is in
 * review, and cancelling that one throws away its place in the queue, which is
 * a choice for a person in the dashboard rather than for this script.
 */
function pendingReview(status) {
  const submitted = status && status.submittedItemRevisionStatus;
  if (!submitted || submitted.state !== 'PENDING_REVIEW') return null;
  const channel = (submitted.distributionChannels || [])[0];
  return (channel && channel.crxVersion) || 'a version';
}

/**
 * What an upload's answer means: 'done', 'wait' (the store is still reading
 * the zip; ask fetchStatus) or an Error that says what went wrong.
 * `state` is uploadState from the upload, or lastAsyncUploadState from a poll.
 */
function uploadOutcome(state) {
  if (state === 'SUCCEEDED') return 'done';
  if (state === 'IN_PROGRESS') return 'wait';
  if (state === 'FAILED') {
    return new Error('The store rejected the zip. The usual cause is a version that is not higher than the one already in the store.');
  }
  return new Error(`The store gave an upload state this script does not know: ${state || '(none)'}.`);
}

/** A line for the log about where the submission now stands. */
function describeState(state, staged) {
  switch (state) {
    case 'PENDING_REVIEW':
      return staged
        ? 'Submitted for review. Once approved it waits in the Developer Dashboard until you press Publish there.'
        : 'Submitted for review. It goes live by itself once approved.';
    case 'STAGED': return 'Approved and staged: press Publish in the Developer Dashboard to release it.';
    case 'PUBLISHED': return 'Published.';
    case 'PUBLISHED_TO_TESTERS': return 'Published to trusted testers.';
    case 'REJECTED': return 'Rejected. The Developer Dashboard says why.';
    case 'CANCELLED': return 'The submission was cancelled.';
    default: return `The store reports the state ${state || '(none)'}.`;
  }
}

/** The names of the variables the CLI needs that are not set. */
function missingSettings(env) {
  return ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN', 'CWS_PUBLISHER_ID', 'CWS_ITEM_ID']
    .filter((key) => !env[key]);
}

module.exports = { endpoints, publishBody, pendingReview, uploadOutcome, describeState, missingSettings };

/* ── CLI ─────────────────────────────────────────────────────────────────── */

/** fetch, then the JSON answer; a non-2xx status fails with the store's own words. */
async function call(url, options, what) {
  const response = await fetch(url, options);
  const text = await response.text();
  if (!response.ok) throw new Error(`${what} failed (HTTP ${response.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

async function accessToken(env) {
  const body = new URLSearchParams({
    client_id: env.CWS_CLIENT_ID,
    client_secret: env.CWS_CLIENT_SECRET,
    refresh_token: env.CWS_REFRESH_TOKEN,
    grant_type: 'refresh_token'
  });
  const answer = await call(TOKEN_URL, { method: 'POST', body }, 'Getting an access token');
  return answer.access_token;
}

async function main(argv, env) {
  const zip = argv.find((arg) => !arg.startsWith('--'));
  const staged = argv.includes('--staged');
  if (!zip) throw new Error('Usage: node scripts/chrome-store.js <zip> [--staged]');

  const missing = missingSettings(env);
  if (missing.length) throw new Error(`Not set: ${missing.join(', ')}. See README, "Publishing to the Chrome Web Store".`);

  const urls = endpoints(env.CWS_PUBLISHER_ID, env.CWS_ITEM_ID);
  const auth = { Authorization: `Bearer ${await accessToken(env)}` };
  const status = () => call(urls.status, { headers: auth }, 'Reading the item status');

  const waiting = pendingReview(await status());
  if (waiting) {
    throw new Error(`${waiting} is still in review. Wait for it, or cancel it in the Developer Dashboard, then run this again.`);
  }

  console.log(`Uploading ${zip}`);
  const uploaded = await call(urls.upload, { method: 'POST', headers: auth, body: fs.readFileSync(zip) }, 'Uploading');
  let outcome = uploadOutcome(uploaded.uploadState);
  const version = uploaded.crxVersion;

  // The store reads big zips in the background. Ours is small, so this rarely
  // loops, and five minutes is far more than it has ever needed.
  for (let tries = 0; outcome === 'wait' && tries < 60; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    outcome = uploadOutcome((await status()).lastAsyncUploadState);
  }
  if (outcome === 'wait') throw new Error('The store was still reading the zip after five minutes.');
  if (outcome instanceof Error) throw outcome;
  console.log(`Uploaded${version ? ` version ${version}` : ''}.`);

  const published = await call(urls.publish, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(publishBody(staged))
  }, 'Submitting for review');

  for (const warning of (published.warningInfo && published.warningInfo.warnings) || []) {
    console.log(`Warning from the store: ${warning.reason}: ${warning.description}`);
  }
  console.log(describeState(published.state, staged));
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
