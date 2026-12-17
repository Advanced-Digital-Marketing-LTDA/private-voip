import type { TwilioConfig } from "../../src/config.js";
import type { Fetch } from "../../src/twilio.js";

/** Made-up Twilio settings for tests; nothing here is a real account or key. */
export const TWILIO: TwilioConfig = {
  accountSid: `AC${"1".repeat(32)}`,
  phoneNumber: "+15005550006",
  apiKeySid: `SK${"2".repeat(32)}`,
  apiKeySecret: "test-api-key-secret",
  webhookKeyId: "webhooks_sharedkey_TEST1234",
  webhookKeySecret: "test-shared-key-secret",
};

/** For tests that never send a text: any call to Twilio fails the test. */
export const NO_TWILIO: Fetch = async () => {
  throw new Error("this test must not reach Twilio");
};
