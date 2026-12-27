/** Starts the key of a recorded question that stands for a coordinator's call card. */
export const CALL_KEY = "call-";

export const isCallKey = (key: string) => key.startsWith(CALL_KEY);
