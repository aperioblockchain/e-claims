import assert from 'node:assert/strict';
import { ethers } from 'ethers';

const base = 'http://127.0.0.1:8002/api/public/eclaim-contract';
const {
  ECLAIM_TEST_API_KEY: apiKey,
  PATRON_CLAIMS_SUBMIT_KEY: sponsorshipKey,
  CLAIM_REGISTRY_ADDRESS: registry,
  PATRON_SMOKE_CLAIM_ID: claimId,
  PATRON_SMOKE_PROVIDER_ID: providerId,
  PATRON_SMOKE_CITIZEN_ID: citizenId,
  PATRON_SMOKE_SCHEME_CODE: schemeCode,
  PATRON_SMOKE_DATE: date,
} = process.env;

assert(apiKey && sponsorshipKey, 'Set ECLAIM_TEST_API_KEY and PATRON_CLAIMS_SUBMIT_KEY');
assert(registry && ethers.isAddress(registry), 'Set CLAIM_REGISTRY_ADDRESS to the test registry');

const headers = {
  'Content-Type': 'application/json',
  'X-API-Key': apiKey,
  'X-Eclaim-Sponsorship-Key': sponsorshipKey,
};
const infoResponse = await fetch(base + '/info', {
  headers: { 'X-API-Key': apiKey },
  redirect: 'error',
  signal: AbortSignal.timeout(15_000),
});
assert(infoResponse.ok, `eClaims info returned HTTP ${infoResponse.status}`);
const info = await infoResponse.json();
assert.equal(info.chainId, 99999, 'The eClaims backend must use ADI Testnet');
assert.equal(info.patronClaimsEnabled, true, 'The eClaims backend must have Patron sponsorship enabled');
assert.equal(ethers.getAddress(info.claimRegistryAddress), ethers.getAddress(registry));
console.log(`eClaims backend verified on ADI Testnet, registry ${registry}`);

if (process.argv.includes('--send')) {
  assert(claimId && providerId && citizenId && schemeCode, 'Set the PATRON_SMOKE_* IDs');
  assert(date && /^\d{4}-\d{2}-\d{2}$/.test(date), 'Set PATRON_SMOKE_DATE to YYYY-MM-DD');
  const bundle = {
    resourceType: 'Bundle',
    id: claimId,
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Organization', id: providerId } },
      { resource: { resourceType: 'Patient', id: citizenId } },
      { resource: { resourceType: 'Coverage', extension: [{ url: 'schemeCategoryCode', valueString: schemeCode }] } },
      {
        resource: {
          resourceType: 'Claim',
          use: 'claim',
          identifier: [{ use: 'official', value: claimId }],
          type: { coding: [{ code: 'institutional' }] },
          total: { value: 1, currency: 'KES' },
          created: date,
          billablePeriod: { start: date, end: date },
          item: [{ productOrService: { coding: [{ code: 'PAT-SMOKE' }] } }],
        },
      },
    ],
  };
  const response = await fetch(base + '/submit', {
    method: 'POST',
    headers,
    body: JSON.stringify(bundle),
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  const result = await response.json().catch(() => null);
  assert(response.ok, `eClaims submit returned HTTP ${response.status}: ${JSON.stringify(result?.message ?? 'no JSON error message')}`);
  assert.equal(result.claimId, claimId);
  assert.equal(result.pending, false);
  assert(ethers.isHexString(result.txHash, 32), 'Missing on-chain transaction hash');
  assert(ethers.isHexString(result.userOpHash, 32), 'Missing Patron operation hash');
  assert(typeof result.gasCostWei === 'string' && /^\d+$/.test(result.gasCostWei) && BigInt(result.gasCostWei) > 0n,
    'Missing positive sponsored gas cost');
  console.log(JSON.stringify({
    claimId,
    claimNumber: result.claimNumber,
    txHash: result.txHash,
    userOpHash: result.userOpHash,
    gasCostWei: result.gasCostWei,
    sponsoredGasAdi: ethers.formatEther(result.gasCostWei),
    explorer: `https://explorer.ab.testnet.adifoundation.ai/tx/${result.txHash}`,
  }, null, 2));
}
