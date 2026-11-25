/** Writes typed ABIs for the web app from the Hardhat artifacts. Run after `hardhat compile`. */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const [name, path, out] of [
  ['courtAbi', 'MiterCourt.sol/MiterCourt.json', 'courtAbi.ts'],
  ['vaultAbi', 'examples/GuardedVault.sol/GuardedVault.json', 'vaultAbi.ts'],
] as const) {
  const { abi, contractName } = JSON.parse(readFileSync(resolve(root, 'contracts/artifacts/contracts', path), 'utf8'));
  const src = `// Generated from contracts/artifacts (${contractName}) by scripts/gen-abi.ts. Do not edit by hand.\nexport const ${name} = ${JSON.stringify(abi, null, 2)} as const;\n`;
  writeFileSync(resolve(root, 'apps/web/lib', out), src);
  console.log(`wrote apps/web/lib/${out} (${abi.length} entries)`);
}
