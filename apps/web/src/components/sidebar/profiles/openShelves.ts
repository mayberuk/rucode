import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

export const OPEN_SHELVES_KEY = "t3code:sidebar:docked-shelves-open";
const OpenShelves = Schema.Array(Schema.String);
const NONE_OPEN: ReadonlyArray<string> = [];

export const useOpenShelves = () => useLocalStorage(OPEN_SHELVES_KEY, NONE_OPEN, OpenShelves);
