#!/bin/bash
# Runs the app's end-to-end tests on a new Android emulator without Google services. Needs
# ANDROID_HOME and /dev/kvm. The server's address is http://localhost on the emulator too,
# through adb reverse.
set -euo pipefail
cd "$(dirname "$0")/.."
image="system-images;android-36;default;x86_64"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
export ORG_GRADLE_PROJECT_appOrigin=http://localhost:3100
# Android's tools otherwise choose between ~/.android and $XDG_CONFIG_HOME/.android by what is in
# them, and must agree on where the debug key and the emulator are.
export ANDROID_USER_HOME="$HOME/.android"

# `yes` ends with a broken pipe once sdkmanager stops asking.
(set +o pipefail; yes | sdkmanager --licenses > /dev/null)
sdkmanager --install emulator platform-tools "$image" > /dev/null

./gradlew --no-daemon :app:assembleDebug :app:assembleDebugAndroidTest :testpasskeys:assembleDebug :testpush:assembleDebug
# keytool prints its errors on standard output, so show them when it fails.
key=$(keytool -list -v -keystore "$ANDROID_USER_HOME/debug.keystore" -storepass android) || { echo "$key" >&2; exit 1; }
ANDROID_CERT_SHA256=$(sed -n 's/^\s*SHA256: //p' <<< "$key")
NTFY_PHONE_PASSWORD=$(openssl rand -hex 16)
export ANDROID_CERT_SHA256 NTFY_PHONE_PASSWORD
test-server/start.sh

echo no | avdmanager create avd --force --name test --package "$image" --device pixel_7
emulator -avd test -cores 4 -memory 4096 -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect > test-server/emulator.log 2>&1 &
booted() { timeout 300 adb wait-for-device shell 'until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done'; }
booted
# The first boot can be slow enough for "System UI isn't responding" to cover the app for good.
# So test after a restart, without system dialogs; a crash of the app still fails its test.
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $scale 0; done
adb shell settings put global hide_error_dialogs 1
FIRST_BOOT=$(adb shell cat /proc/sys/kernel/random/boot_id)
adb shell svc power reboot || echo "the restart cut adb off, as expected"
export FIRST_BOOT
timeout 120 bash -c 'until now=$(adb shell cat /proc/sys/kernel/random/boot_id 2> /dev/null) && [[ -n "$now" && "$now" != "$FIRST_BOOT" ]]; do sleep 1; done' ||
  { echo "the emulator didn't restart" >&2; exit 1; }
booted
if [[ "$(adb shell settings get global hide_error_dialogs)" != 1 ]]; then
  echo "the emulator lost its settings in the restart" >&2
  exit 1
fi

packages=$(adb shell pm list packages)
if ! grep -q '^package:com\.android\.credentialmanager' <<< "$packages"; then
  echo "this emulator doesn't list Android's own Credential Manager" >&2
  exit 1
fi
if grep -E 'com\.google\.android\.gms|com\.android\.vending' <<< "$packages"; then
  echo "this emulator has Google services; the tests must run without them" >&2
  exit 1
fi
adb reverse tcp:3100 tcp:3100
adb reverse tcp:3101 tcp:3101
adb reverse tcp:3102 tcp:3102
adb shell wm dismiss-keyguard

adb install testpasskeys/build/outputs/apk/debug/testpasskeys-debug.apk
service=com.adm.testpasskeys/com.adm.testpasskeys.PasskeyService
adb shell settings put secure credential_service "$service"
adb shell settings put secure credential_service_primary "$service"

adb install testpush/build/outputs/apk/debug/testpush-debug.apk
adb shell am start-foreground-service -n com.adm.testpush/.DistributorService --es password "$NTFY_PHONE_PASSWORD"

failed() {
  echo "$1" >&2
  mkdir -p build/failure
  adb logcat -d > build/failure/logcat.txt
  adb exec-out screencap -p > build/failure/screen.png
  adb exec-out uiautomator dump /dev/tty > build/failure/screen.xml
  exit 1
}

# First the app as it is right after installing, without permission to notify.
APP=com.adm.privatephone
adb install app/build/outputs/apk/debug/app-debug.apk
adb install app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
fresh=$(adb shell am instrument -w -e package $APP.fresh $APP.test/androidx.test.runner.AndroidJUnitRunner)
echo "$fresh"
# `am instrument` succeeds even when a test fails.
grep -q '^OK (1 test)' <<< "$fresh" || failed "the test of a fresh install failed"

# Then a push to that phone while the app isn't running: Android has to start it.
adb shell am start -W -n $APP/.MainActivity
adb shell input keyevent KEYCODE_HOME
stop_app() { timeout 30 bash -c "while adb shell pidof $APP; do adb shell am kill $APP; sleep 1; done" || failed "the app didn't stop"; }
stop_app
curl -fsS -d '{"kind":"text"}' http://localhost:3101/push
notified() { adb shell dumpsys notification --noredact | grep -q 'android.title=String (New text)'; }
export -f notified
timeout 60 bash -c 'until notified; do sleep 1; done' || failed "a push didn't wake the stopped app"

# And a call, with the phone locked too: within 15 seconds it covers the screen.
stop_app
# Without a PIN the emulator has no lock screen.
adb shell locksettings set-pin 1234
adb shell input keyevent KEYCODE_SLEEP
locked() { adb shell dumpsys trust | grep -q 'deviceLocked=1'; }
export -f locked
timeout 30 bash -c 'until locked; do sleep 0.5; done' || failed "the phone didn't lock"
curl -fsS -d '{"from":"+15551230001"}' http://localhost:3101/callIn
rings() { adb shell dumpsys activity activities | grep -q "ResumedActivity.*$APP/.CallActivity"; }
export APP
export -f rings
timeout 15 bash -c 'until rings; do sleep 0.5; done' || failed "a call didn't ring on the locked phone within 15 seconds"
adb shell am force-stop $APP
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
sleep 2 # until Android asks for the PIN
adb shell input text 1234
adb shell input keyevent KEYCODE_ENTER
timeout 30 bash -c 'while locked; do sleep 0.5; done' || failed "the phone didn't unlock"
adb shell locksettings clear --old 1234
adb uninstall $APP.test
adb uninstall $APP

./gradlew --no-daemon :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.notPackage=$APP.fresh ||
  failed "the end-to-end tests failed"

# A run that finds no tests also passes, so count them.
ran=$(find app/build/outputs/androidTest-results/connected -name 'TEST-*.xml' -exec cat {} + | grep -c '<testcase ') ||
  { echo "the emulator ran no tests" >&2; exit 1; }
echo "$ran end-to-end tests passed on the emulator"
