import type { Pusher, PushKind } from "../../src/push.js";

/** A Pusher that only records what it was asked to push. */
export function recordPushes(): Pusher & { readonly kinds: PushKind[]; readonly sent: { kind: PushKind; call?: string }[] } {
  const kinds: PushKind[] = [];
  const sent: { kind: PushKind; call?: string }[] = [];
  return {
    kinds,
    sent,
    publicKey: "BAAA",
    checkReach: () => Promise.resolve(),
    notify(kind, call) {
      kinds.push(kind);
      sent.push({ kind, ...(call === undefined ? {} : { call }) });
      return Promise.resolve();
    },
  };
}
