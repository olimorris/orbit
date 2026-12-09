import { setDefaultTimeout } from "bun:test";

// Many tests drive real git repos and fake agents. A busy machine, like CI running files in parallel, can take them
// past Bun's 5-second default. A test cut off there leaves its engine and spies running into the next one.
setDefaultTimeout(30_000);
