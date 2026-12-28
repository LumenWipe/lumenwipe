// tests/preload-nest.ts imports this first on an integration run, so config/networks.ts's top-level
// `process.env` reads always see `.env.local`/`.env` regardless of which module reaches it first. It
// cannot be a `--preload` of the `test:integration` script: Bun runs those after bunfig.toml's own,
// and by then preload-nest.ts has already loaded config/networks.ts. The plain `test` script
// intentionally runs without real dotenv values loaded, and networks-env-rename.test.ts asserts
// exactly that. A single file importing "@/env" as its own first line (the existing convention
// in a few integration tests) only protects that one file: in a real `bun test tests/integration`
// run across many files, whichever file's import graph reaches config/networks.ts first wins for
// the whole process, and once cached, re-importing does not re-run it.
import "@/env";
import { testnetHorizonUrl } from "./integration/fixtures/testnet-horizon";

// The code a funded test checks must read the server that test writes through, so the choice is made
// here, before config/networks.ts reads the setting.
if (process.env.LUMENWIPE_INTEGRATION_FUNDED) {
  process.env.PATH_ROUTING_API_TESTNET = await testnetHorizonUrl();
}
