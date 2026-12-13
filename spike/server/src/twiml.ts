import twilio from "twilio";

const { VoiceResponse } = twilio.twiml;

export function hangup(): string {
  const response = new VoiceResponse();
  response.hangup();
  return response.toString();
}

/**
 * Caller waits muted in the conference, hearing ringback, until the app joins.
 * Twilio keeps the statusCallback of whichever leg enters first, so both legs set the same one.
 */
export function callerConference(conferenceName: string, waitUrl: string, statusCallbackUrl: string): string {
  const response = new VoiceResponse();
  const dial = response.dial();
  dial.conference(
    {
      startConferenceOnEnter: false,
      endConferenceOnExit: true,
      waitUrl,
      waitMethod: "POST",
      statusCallback: statusCallbackUrl,
      statusCallbackEvent: ["join", "leave"],
      statusCallbackMethod: "POST",
      maxParticipants: 2,
      record: "do-not-record",
      beep: "false",
    },
    conferenceName,
  );
  return response.toString();
}

/** The app's leg starts the conference; either side leaving ends it. */
export function appConference(conferenceName: string, statusCallbackUrl: string): string {
  const response = new VoiceResponse();
  const dial = response.dial();
  dial.conference(
    {
      startConferenceOnEnter: true,
      endConferenceOnExit: true,
      statusCallback: statusCallbackUrl,
      statusCallbackEvent: ["join", "leave"],
      statusCallbackMethod: "POST",
      maxParticipants: 2,
      record: "do-not-record",
      beep: "false",
    },
    conferenceName,
  );
  return response.toString();
}

export function ringbackLoop(audioUrl: string): string {
  const response = new VoiceResponse();
  response.play({ loop: 0 }, audioUrl);
  return response.toString();
}
