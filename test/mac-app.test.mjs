import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLIST_EXTRAS, appStamp, infoPlist } from '../lib/mac-app.mjs';

const build = { source: 'swift', icon: 'png', command: '/usr/local/bin/quarterdeck', port: 4517 };

test('Info.plist asks for the microphone, with the reason', () => {
  const plist = infoPlist({ CFBundleName: 'Quarterdeck', QuarterdeckCommand: '/a&b/<quarterdeck>', QuarterdeckStamp: appStamp(build) });
  assert.match(plist, /<key>NSMicrophoneUsageDescription<\/key>\n  <string>Quarterdeck listens while you dictate a task or a message\. The audio is turned into text on this Mac and is not kept\.<\/string>/);
  assert.match(plist, /<key>CFBundleName<\/key>\n  <string>Quarterdeck<\/string>/);
  assert.match(plist, /<string>\/a&amp;b\/&lt;quarterdeck&gt;<\/string>/);
  assert.ok(plist.includes(`<string>${appStamp(build)}</string>`));
  assert.ok(plist.endsWith(`${PLIST_EXTRAS}</dict>\n</plist>\n`));
  assert.equal(plist.match(/<key>/g).length, plist.match(/<\/key>/g).length);
});

test('the stamp changes with anything the app is built from, the fixed Info.plist text included', () => {
  const stamp = appStamp(build);
  assert.match(stamp, /^[0-9a-f]{16}$/);
  assert.equal(appStamp({ ...build }), stamp);
  assert.notEqual(appStamp({ ...build, source: 'swift 2' }), stamp);
  assert.notEqual(appStamp({ ...build, icon: 'png 2' }), stamp);
  assert.notEqual(appStamp({ ...build, command: '/opt/quarterdeck' }), stamp);
  assert.notEqual(appStamp({ ...build, port: 4599 }), stamp);
  // An app built before the microphone text was added has another stamp, so it is rebuilt.
  assert.notEqual(appStamp({ ...build, extras: PLIST_EXTRAS.replace(/  <key>NSMicrophoneUsageDescription<\/key>\n.*\n/, '') }), stamp);
});
