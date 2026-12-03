/**
 * Tests for the script that sends a release to the Chrome Web Store.
 *
 * The store is only reached from a manual release run, so a mistake here shows
 * up late, with a version already tagged. These cover what the script decides
 * from the store's answers, without the network.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { endpoints, publishBody, pendingReview, uploadOutcome, describeState, missingSettings } =
  require('../scripts/chrome-store.js');

test('the zip goes to the /upload/ address, the rest to the plain V2 ones', () => {
  const urls = endpoints('pub-1', 'abcdef');
  assert.equal(urls.upload, 'https://chromewebstore.googleapis.com/upload/v2/publishers/pub-1/items/abcdef:upload');
  assert.equal(urls.status, 'https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/abcdef:fetchStatus');
  assert.equal(urls.publish, 'https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/abcdef:publish');
});

test('staged waits for a person after approval; the default goes live by itself', () => {
  assert.deepEqual(publishBody(true), { publishType: 'STAGED_PUBLISH' });
  assert.deepEqual(publishBody(false), { publishType: 'DEFAULT_PUBLISH' });
});

test('a version in review stops the upload, and is named', () => {
  const status = {
    submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.26.9' }] }
  };
  assert.equal(pendingReview(status), '1.26.9');
});

test('nothing in review, or a review already decided, lets the upload go on', () => {
  assert.equal(pendingReview({}), null);
  assert.equal(pendingReview(undefined), null);
  for (const state of ['PUBLISHED', 'STAGED', 'REJECTED', 'CANCELLED']) {
    assert.equal(pendingReview({ submittedItemRevisionStatus: { state } }), null);
  }
});

test('a review with no version listed is still a review', () => {
  assert.equal(pendingReview({ submittedItemRevisionStatus: { state: 'PENDING_REVIEW' } }), 'a version');
});

test('an upload succeeds, waits, or fails with a reason', () => {
  assert.equal(uploadOutcome('SUCCEEDED'), 'done');
  assert.equal(uploadOutcome('IN_PROGRESS'), 'wait');
  assert.match(uploadOutcome('FAILED').message, /version/);
  assert.match(uploadOutcome(undefined).message, /\(none\)/);
  assert.match(uploadOutcome('NOT_FOUND').message, /NOT_FOUND/);
});

test('the log says whether a person still has to press Publish', () => {
  assert.match(describeState('PENDING_REVIEW', true), /press Publish/);
  assert.match(describeState('PENDING_REVIEW', false), /by itself/);
  assert.match(describeState('SOMETHING_NEW', false), /SOMETHING_NEW/);
});

test('every missing setting is named at once', () => {
  assert.deepEqual(missingSettings({ CWS_CLIENT_ID: 'x', CWS_ITEM_ID: 'y' }),
    ['CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN', 'CWS_PUBLISHER_ID']);
  assert.deepEqual(missingSettings({
    CWS_CLIENT_ID: 1, CWS_CLIENT_SECRET: 1, CWS_REFRESH_TOKEN: 1, CWS_PUBLISHER_ID: 1, CWS_ITEM_ID: 1
  }), []);
});
