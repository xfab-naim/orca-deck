// The parts of "quarterdeck app" that need no Mac: the text of the app's Info.plist and the stamp
// that says whether an installed app is still the one this version would build.
import { createHash } from 'node:crypto';

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The part of Info.plist that is the same for every build. It is in the stamp, so a change here rebuilds the app.
export const PLIST_EXTRAS = `  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Quarterdeck runs git in your repositories, and some of them are in Documents.</string>
  <key>NSDesktopFolderUsageDescription</key>
  <string>Quarterdeck runs git in your repositories, and some of them are on the Desktop.</string>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>Quarterdeck runs git in your repositories, and some of them are in Downloads.</string>
  <key>NSRemovableVolumesUsageDescription</key>
  <string>Quarterdeck runs git in your repositories, and some of them are on other drives.</string>
  <key>NSNetworkVolumesUsageDescription</key>
  <string>Quarterdeck runs git in your repositories, and some of them are on network drives.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Quarterdeck listens while you dictate a task or a message. The audio is turned into text on this Mac and is not kept.</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
`;

/** Changes whenever the app would be built differently; kept in Info.plist as QuarterdeckStamp. */
export const appStamp = ({ source, icon, command, port, extras = PLIST_EXTRAS }) =>
  createHash('sha256').update(source).update(icon).update(extras).update(command).update(String(port)).digest('hex').slice(0, 16);

/** The app's Info.plist: `keys` as strings, then the fixed part. */
export const infoPlist = (keys) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(keys).map(([key, value]) => `  <key>${key}</key>\n  <string>${xml(value)}</string>`).join('\n')}
${PLIST_EXTRAS}</dict>
</plist>
`;
