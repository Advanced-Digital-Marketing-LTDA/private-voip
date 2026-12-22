import type { Pusher, PushKind } from "../../src/push.js";

/** A Pusher that only records what it was asked to push. */
export function recordPushes(): Pusher & { readonly kinds: PushKind[] } {
  const kinds: PushKind[] = [];
  return {
    kinds,
    publicKey: "BAAA",
    checkReach: () => Promise.resolve(),
    notify(kind) {
      kinds.push(kind);
      return Promise.resolve();
    },
  };
}
