import { Contract } from "@stellar/stellar-sdk";
import { instanceOfEntry } from "@/lib/stellar/contract-data";
import {
  batchReaderOf,
  codeRefOf,
  ledgerKeyId,
  resolveCodeRefs,
  type CodeIdentity,
  type LedgerEntriesReader,
} from "@/lib/stellar/contract-instance";

/**
 * What `readLiveCodeIdentity` answers for each contract, by address, in one request, plus one for
 * the external references when there are any. Asked one by one, the registry's contracts are most of
 * the requests a public provider accepts from one address, and the read after them is refused.
 */
export async function readLiveCodes(
  rpc: LedgerEntriesReader,
  contracts: readonly string[]
): Promise<Map<string, CodeIdentity | null>> {
  const read = batchReaderOf(rpc);
  const keys = contracts.map((contract) => new Contract(contract).getFootprint());
  const instances = await read(keys);
  const codes = await resolveCodeRefs(
    read,
    keys.map((key) => {
      const entry = instances.get(ledgerKeyId(key));
      return entry ? codeRefOf(instanceOfEntry(entry)) : null;
    })
  );
  return new Map(contracts.map((contract, i) => [contract, codes[i] ?? null]));
}
