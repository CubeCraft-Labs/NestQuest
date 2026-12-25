# Brain Buddy for iOS

Open `BrainBuddy.xcodeproj` and select the shared **BrainBuddy** scheme.
The app targets iPhone and iPad on iOS 16 or later. It connects to
`https://nestquest.cubecraftlabs.com` and needs the Brain Buddy device
route in the [deployment runbook](../deploy/RUNBOOK.md#brain-buddy-family-pilot).

For the family pilot, use the project's approved Apple Developer Team
and the registered devices. Select the team in Signing & Capabilities
and keep the pilot's bundle ID stable across updates. Use Xcode to
install on a development device or export an Ad Hoc build for the
registered devices. [Apple device registration](https://developer.apple.com/help/account/devices/devices-overview/)

In the parent app, open **Today**, select the child, and choose
**Pair an iPhone or iPad**. Enable the child profile if needed and create
a pairing code.
Open Brain Buddy on the device, enter the code, and give the device a
recognizable label. For an update, install the signed build over the
existing app and verify that the checklist opens with the existing
pairing.

An unsigned build can verify the sources and SDK without an Apple team.

```sh
xcodebuild -project ios/BrainBuddy.xcodeproj -scheme BrainBuddy \
  -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
```
