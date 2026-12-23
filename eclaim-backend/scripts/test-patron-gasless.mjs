import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ethers } from 'ethers';

async function testPatronGasless() {
  const {
    PATRON_API_KEY: apiKey,
    PATRON_TEST_PRIVATE_KEY: privateKey,
    PATRON_TEST_TARGET: target,
    PATRON_TEST_CALLDATA: data,
    PATRON_TEST_OPERATION_ID: operationId,
    PATRON_TEST_DELEGATE: expectedDelegate,
  } = process.env;
  const base = 'https://patron.adifoundation.ai';
  const chainId = 99999;
  const send = process.argv.includes('--send');

  assert(apiKey, 'Set PATRON_API_KEY');
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const request = async (path, { body, extraHeaders, method = 'GET' } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result === null) {
      const code = result?.code ?? 'unexpected_response';
      const requestId = response.headers.get('x-request-id') ?? 'unavailable';
      throw new Error(`Patron ${method} ${path}: HTTP ${response.status}, ${code}, request ID ${requestId}`);
    }
    return result;
  };

  if (process.argv.includes('--chains')) {
    console.log(JSON.stringify(await request('/v1/chains'), null, 2));
    return;
  }

  assert(privateKey, 'Set PATRON_TEST_PRIVATE_KEY to a dedicated test wallet key');
  assert(target && ethers.isAddress(target), 'Set PATRON_TEST_TARGET to an allowed testnet contract');
  assert(data && ethers.isHexString(data, true), 'Set PATRON_TEST_CALLDATA to encoded call data');
  assert(
    operationId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(operationId)
      && operationId !== '00000000-0000-0000-0000-000000000000',
    'Set PATRON_TEST_OPERATION_ID to a nonzero UUID; reuse it for retries',
  );
  const wallet = new ethers.Wallet(privateKey);

  const prepared = await request('/v1/user-ops/prepare', {
    method: 'POST',
    extraHeaders: { 'Idempotency-Key': operationId },
    body: { chain_id: chainId, from: wallet.address, calls: [{ to: target, value: '0x0', data }] },
  });
  const { user_op: userOp, user_op_hash: hash, delegation, expires_at: expiresAt } = prepared;
  assert(ethers.isHexString(hash, 32), 'Patron did not return a valid operation hash');
  assert.equal(ethers.getAddress(userOp.sender), wallet.address, 'Unexpected operation sender');
  assert(Number.isSafeInteger(expiresAt), 'Invalid operation expiry');
  console.log(`Prepared ${hash} (operation ID ${operationId})`);
  if (delegation) console.log(`First operation requires delegation to ${delegation.address}`);
  if (!send) return;

  const body = { chain_id: chainId, user_op: userOp, signature: wallet.signingKey.sign(hash).serialized };
  if (delegation) {
    assert(expectedDelegate && ethers.isAddress(expectedDelegate), 'Set PATRON_TEST_DELEGATE to the ADI-approved testnet delegate');
    assert.equal(ethers.getAddress(delegation.address), ethers.getAddress(expectedDelegate));
    assert.equal(delegation.chain_id, chainId);
    assert(Number.isSafeInteger(delegation.nonce) && delegation.nonce >= 0, 'Invalid delegation nonce');
    const digest = ethers.hashAuthorization({
      address: expectedDelegate,
      chainId,
      nonce: delegation.nonce,
    });
    assert.equal(digest, delegation.hash?.toLowerCase(), 'Delegation hash mismatch');
    body.delegation_signature = wallet.signingKey.sign(digest).serialized;
  }
  assert(expiresAt - Date.now() / 1000 >= 30, 'Operation expires too soon; prepare again with the same UUID');
  try {
    const sent = await request('/v1/user-ops/send', { method: 'POST', body });
    assert.equal(sent.user_op_hash?.toLowerCase(), hash.toLowerCase(), 'Patron returned a different operation hash');
  } catch (error) {
    console.error(`Send did not confirm acceptance: ${error.message}. Checking operation status before any retry.`);
  }

  const statusPath = `/v1/user-ops/${chainId}/${hash}`;
  const deadline = expiresAt * 1000 + 30_000;
  do {
    const result = await request(statusPath);
    if (result.status === 'included' || result.status === 'failed') {
      assert(ethers.isHexString(result.tx_hash, 32), 'Patron did not return a transaction hash');
      console.log(`Status: ${result.status}; transaction: ${result.tx_hash}; sponsored gas cost: ${result.gas_cost} wei (hex)`);
      if (result.status === 'failed') throw new Error('The sponsored call reverted');
      return;
    }
    assert.equal(result.status, 'pending', 'Unexpected Patron status');
    await delay(2_000);
  } while (Date.now() < deadline);
  throw new Error(`No receipt for ${hash}. Check GET ${statusPath} before retrying with operation ID ${operationId}.`);
}

testPatronGasless().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
