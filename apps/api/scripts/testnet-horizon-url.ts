// Prints the first public testnet Horizon that can read accounts, for a workflow to hand to a suite.
import { testnetHorizonUrl } from "../tests/integration/fixtures/testnet-horizon";

process.stdout.write(`${await testnetHorizonUrl()}\n`);
