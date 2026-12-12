import twilio from "twilio";

export const APP_IDENTITY = "spike-android";
export const TOKEN_TTL_SECONDS = 600;

export interface TokenKeys {
  readonly accountSid: string;
  readonly apiKeySid: string;
  readonly apiKeySecret: string;
  readonly twimlAppSid: string;
}

/** Voice token for the app: it may only place the join leg through our TwiML App, never receive calls. */
export function voiceToken(keys: TokenKeys): string {
  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(keys.accountSid, keys.apiKeySid, keys.apiKeySecret, {
    identity: APP_IDENTITY,
    ttl: TOKEN_TTL_SECONDS,
  });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: keys.twimlAppSid, incomingAllow: false }));
  return token.toJwt();
}
