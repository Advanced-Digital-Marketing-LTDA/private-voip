# Calls spike (PHONE-1)

Throwaway test: does the Android phone ring within 15 seconds when a call reaches the app's Twilio number while the app is closed and the phone is locked?

Nothing here is production code. Delete `spike/` once the result is recorded.

## How it works

1. A call to the app's Twilio number hits `POST /twilio/voice/incoming`. The server checks the Twilio signature (shared key, HMAC_SHA256 only) and puts the caller in a conference, muted, hearing US ringback.
2. At the same moment the server sends an encrypted Web Push (urgency `high`) to the phone's UnifiedPush endpoint on the private ntfy server.
3. The ntfy app on the phone hands the push to the spike app. The app starts a `phoneCall` foreground service, shows a full-screen call notification, registers the call with Android (Core-Telecom) and plays the ringtone.
4. Answering opens the ring screen; the app gets a Twilio Voice token and joins the same conference through the TwiML App (`POST /twilio/voice/client`). The first join wins. The call counts as answered only when Twilio's conference callback (`POST /twilio/voice/conference`, set on both legs since either can enter first) reports the app's leg in the conference; if that doesn't happen within 10 s, the server ends both legs.
5. If nobody answers within the ring timeout (set in the app, 5 to 60 s, default 15 s), the server ends the caller's leg and sends a cancel push. No voicemail.

Every step is timed against the moment the call reached the server, minus the time the phone held the event before sending it, and written to the server log and `/data/timings.jsonl`. **Ring latency = `ms` on the `app_ringing` line.** Caller numbers are never written to the log.

| Folder | What |
| --- | --- |
| `server/` | Node/TypeScript call server (`twilio`, `web-push`), tests, Dockerfile |
| `android/` | Spike app (Twilio Voice Android SDK 6.11.1, UnifiedPush connector 3.3.6, Core-Telecom 1.1.0) |
| `docker-compose.yml` | Coolify stack: call server + private ntfy, no published ports |

## Run the tests

```sh
cd spike/server
npm ci
npm test
```

To build the Android app, see [Build and install the app from your computer](#build-and-install-the-app-from-your-computer). CI (`.github/workflows/spike.yml`) builds it too.

## Step 2: everything that changes outside this repo

None of this has been done. Each item below changes a live system.

Placeholders: `CALLS` = the call server's domain (for example `calls.example.com`), `NTFY` = the ntfy domain (for example `ntfy.example.com`). Both need DNS A records pointing at the Contabo server.

### Twilio

1. **API key** — Console → Account → API keys & tokens → Create API key, type **Standard**, name `calls-spike`. Keep the SID (`SK…`) and secret. Restricted keys can't sign Voice access tokens, which is why this one is Standard.
2. **TwiML App** — Console → Voice → TwiML Apps → Create: name `calls-spike`, Voice Request URL `https://CALLS/twilio/voice/client`, method `POST`. Keep the SID (`AP…`).
3. **Webhook signing with a shared key (HMAC_SHA256)**, scoped to the spike's URLs only so other webhooks on the account keep their current signing:

   ```sh
   # 3a. Shared key. The secret is shown once; save it.
   curl -X POST https://webhooks.twilio.com/v1/Webhooks/SharedKeys \
     -u "$TWILIO_API_KEY_SID:$TWILIO_API_KEY_SECRET" -H 'Content-Type: application/json' \
     -d '{"friendlyName":"calls-spike"}'

   # 3b. Setting that signs with that key using HMAC_SHA256.
   curl -X POST https://webhooks.twilio.com/v1/Webhooks/Settings \
     -u "$TWILIO_API_KEY_SID:$TWILIO_API_KEY_SECRET" -H 'Content-Type: application/json' \
     -d '{"friendlyName":"calls-spike","auth":{"source":"INLINE","value":{"scheme":"NONE"}},
          "signature":{"type":"SHARED_KEY","sharedKeyId":"<shared key id>","algorithm":"HMAC_SHA256"}}'

   # 3c. Rule: only URLs under https://CALLS/twilio/ use this setting.
   curl -X POST https://webhooks.twilio.com/v1/Webhooks/Rules \
     -u "$TWILIO_API_KEY_SID:$TWILIO_API_KEY_SECRET" -H 'Content-Type: application/json' \
     -d '{"matchType":"PREFIX_MATCH","prefix":"https://CALLS/twilio/",
          "settings":[{"settingId":"<setting id>","percentage":100}]}'
   ```

   Changes take 30 to 90 seconds to apply. Until then Twilio signs with the auth token and the server refuses the webhooks (logged as `webhook_refused`).
4. **Phone number** — Console → Phone Numbers → Active numbers → the app's number → Voice configuration. Write down the current values first so they can be put back after the spike.
   - A call comes in: Webhook, `https://CALLS/twilio/voice/incoming`, `HTTP POST`
   - Call status changes: `https://CALLS/twilio/voice/status`, `HTTP POST`

### Coolify (Contabo)

1. New resource → Docker Compose, from the `private-voip` repo, branch of this PR, base directory `/spike`, compose file `docker-compose.yml`.
2. Domains: service `calls` → `https://CALLS` (port 3000); service `ntfy` → `https://NTFY` (port 80). The compose file publishes no host ports; only Coolify's proxy reaches them.
3. Environment variables:

   | Variable | Value |
   | --- | --- |
   | `PUBLIC_BASE_URL` | `https://CALLS` (no trailing slash) |
   | `NTFY_BASE_URL` | `https://NTFY` |
   | `TWILIO_ACCOUNT_SID` | `AC…` |
   | `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | Standard key from Twilio step 1 |
   | `TWILIO_TWIML_APP_SID` | `AP…` from Twilio step 2 |
   | `TWILIO_NUMBER` | the app's Twilio number in E.164 form, such as `+14635550123` |
   | `TWILIO_WEBHOOK_SHARED_KEY_SID` / `TWILIO_WEBHOOK_SHARED_KEY_SECRET` | id and secret from Twilio step 3a |
   | `DEVICE_SECRET` | `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='` |
   | `NTFY_PUBLISH_PASSWORD` | a new random password for the `callserver` ntfy user |
   | `NTFY_CALLSERVER_HASH` | bcrypt hash of that password |
   | `NTFY_PHONE_HASH` | bcrypt hash of a new password for the `phone` ntfy user |

   Make the hashes with `docker run --rm -it binwiederhier/ntfy:v2.38.4 user hash`. A bcrypt hash contains `$`; if Coolify expands it, write each `$` as `$$`.
4. Deploy. The server image runs the tests during the build and refuses to start if any variable is missing or not `https`. Check `https://CALLS/healthz` returns `ok`.

### ntfy (set by the compose file, nothing to click)

- `auth-default-access: deny-all`: nobody can read or publish without a login.
- `callserver` may only publish to `up*` topics; `phone` may only read `up*` topics.
- `behind-proxy: true`, cache kept 2 minutes so a stale ring isn't delivered late.

### Phone (GrapheneOS, no Google Play)

The app uses no Google Play services and no Firebase at build time or run time:

- Wake-up comes only from UnifiedPush through your ntfy server. There is no FCM code or dependency.
- The Twilio Voice Android SDK 6.11.1 declares no Firebase or Play services dependency (its only dependencies are `androidx.annotation` and `relinker`). FCM is only needed for Twilio's own incoming-call push (`Voice.register`), which this app never calls: it places an outbound `Voice.connect` into the conference after the ntfy wake-up.
- The UnifiedPush connector only checks whether Play services is installed so it can skip its embedded FCM option; it doesn't depend on it.

GrapheneOS notes (from GrapheneOS's FAQ):

- Apps that keep a connection open run a foreground service, shown as a persistent notification, and need a battery optimization exception to work while the phone is idle. That is how the ntfy app receives the wake-up, so turn on ntfy's instant delivery and give ntfy the battery exception.
- Keep the **Network** permission on for both ntfy and Calls spike. GrapheneOS asks about it at install; with it off, the app sees no network.
- If Calls spike crashes when you answer, turn on **Exploit protection compatibility mode** for it (Settings → Apps → Calls spike). The Twilio SDK ships native WebRTC code, and GrapheneOS's hardened memory allocator can trip on native code. This hasn't been tried on your phone yet.

Steps:

1. Install **ntfy** from F-Droid. Settings → Default server `https://NTFY`; Settings → Manage users → add `https://NTFY`, user `phone`, its password. Settings → Apps → ntfy → App battery usage → Unrestricted.
2. Build and install Calls spike from your computer (next section).
3. Open **Calls spike**: server URL `https://CALLS`, device secret, ring timeout, then **Save and register**. Pick ntfy if asked.
4. Fix every `FIX` line under Readiness: notifications, microphone, full-screen calls, battery optimization off for the spike app and for ntfy.

## Build and install the app from your computer

Needs JDK 17 or newer and the Android SDK with platform 37 and build tools 36 (Android Studio installs both; so do the command-line tools with `sdkmanager "platforms;android-37" "build-tools;36.0.0"`). Gradle downloads the Android build plugin and AndroidX libraries from Google's Maven repository and the Twilio and UnifiedPush libraries from Maven Central. That is build-time only; nothing from Google runs on the phone.

```sh
cd spike/android
echo "sdk.dir=$HOME/Android/Sdk" > local.properties   # your Android SDK path
./gradlew assembleDebug
```

The APK is `app/build/outputs/apk/debug/app-debug.apk`. Install it either way:

- **USB:** on the phone, Settings → About phone → tap Build number 7 times, then Settings → System → Developer options → USB debugging on. Connect the phone, then `./gradlew installDebug` (or `adb install -r app/build/outputs/apk/debug/app-debug.apk`).
- **File:** copy the APK to the phone and open it from Files; allow Files to install unknown apps when asked.

## Test plan

Swipe the app away, lock the phone, and call the app's Twilio number from another phone.

1. 5 calls with the phone locked for under a minute.
2. 5 calls after the phone has sat locked and still for at least 30 minutes (Doze).
3. 2 calls left unanswered: the caller's call should end at the ring timeout.
4. 1 call where the caller hangs up while ringing: the phone should stop ringing.

Pass: `app_ringing` under 15000 ms on all 10 answered calls, and audio both ways after answering. Read the numbers in Coolify's logs for the `calls` service or in `/data/timings.jsonl`.
