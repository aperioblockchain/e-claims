import { BadGatewayException, GatewayTimeoutException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ethers } from 'ethers';

const BASE_URL = 'https://patron.adifoundation.ai';
const accountAbi = new ethers.Interface([
  'function executeBatch((address target,uint256 value,bytes data)[] calls)',
]);

export function patronEnabled(): boolean {
  return process.env.PATRON_CLAIMS_ENABLED === 'true';
}

export function assertPatronSubmitKey(key?: string, scope: 'claim' | 'registry' = 'claim') {
  const secret = (scope === 'registry'
    ? process.env.PATRON_REGISTRY_SUBMIT_KEY : process.env.PATRON_CLAIMS_SUBMIT_KEY)?.trim();
  if (!secret) throw new ServiceUnavailableException('Patron submission key is not configured');
  const expected = Buffer.from(secret);
  const provided = Buffer.from(key ?? '');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new UnauthorizedException('A valid X-Eclaim-Sponsorship-Key is required');
  }
}

export function patronClaimConfig(chainId: number, scope: 'claim' | 'registry' = 'claim') {
  const apiKey = process.env.PATRON_API_KEY?.trim();
  const privateKey = (scope === 'registry'
    ? process.env.PATRON_REGISTRY_SIGNER_PRIVATE_KEY : process.env.PATRON_SIGNER_PRIVATE_KEY)?.trim();
  const delegate = process.env.PATRON_DELEGATE_ADDRESS?.trim();
  if (
    !apiKey || !privateKey || !/^0x[0-9a-f]{64}$/i.test(privateKey) ||
    !delegate || !ethers.isAddress(delegate) || delegate === ethers.ZeroAddress ||
    ![99999, 36900].includes(chainId) ||
    process.env.PATRON_CHAIN_ID !== String(chainId)
  ) {
    throw new ServiceUnavailableException(`Patron ${scope} signing or network is not configured`);
  }
  let signer: ethers.Wallet;
  try {
    signer = new ethers.Wallet(privateKey);
  } catch {
    throw new ServiceUnavailableException('Patron signer key is invalid');
  }
  return { apiKey, signer, delegate: ethers.getAddress(delegate) };
}

export async function submitPatronClaim({
  chainId, contractAddress, data, claimIdHash, config, provider,
}: {
  chainId: number;
  contractAddress: string;
  data: string;
  claimIdHash: string;
  config: ReturnType<typeof patronClaimConfig>;
  provider: ethers.JsonRpcProvider;
}) {
  const { apiKey, signer, delegate } = config;
  if ((await provider.getNetwork()).chainId !== BigInt(chainId)) {
    throw new ServiceUnavailableException('Patron network does not match the backend RPC');
  }
  const code = (await provider.getCode(signer.address)).toLowerCase();
  if (code !== '0x' && code !== `0xef0100${delegate.slice(2).toLowerCase()}`) {
    throw new ServiceUnavailableException('Patron signer has an unexpected on-chain delegation');
  }

  // Stable across restarts and retries for the same record and signer.
  const uuid = createHash('sha256')
    .update(`eclaims:patron:v1:${chainId}:${contractAddress.toLowerCase()}:${signer.address.toLowerCase()}:${claimIdHash}`)
    .digest()
    .subarray(0, 16);
  uuid[6] = (uuid[6] & 0x0f) | 0x80;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  const hex = uuid.toString('hex');
  const operationId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

  const call = { to: contractAddress, value: '0x0', data };
  const request = async (path: string, body?: object, idempotencyKey?: string) => {
    const response = await fetch(BASE_URL + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) {
      const code = typeof result?.code === 'string' && /^[a-z_]+$/.test(result.code)
        ? result.code : 'unexpected_response';
      throw new BadGatewayException(`Patron HTTP ${response.status} (${code}); request ID ${response.headers.get('x-request-id') ?? 'unavailable'}`);
    }
    return result;
  };

  const prepared = await request('/v1/user-ops/prepare', {
    chain_id: chainId,
    from: signer.address,
    calls: [call],
  }, operationId);
  const { user_op: op, user_op_hash: hash, delegation, expires_at: expiry } = prepared;
  const expectedCalldata = accountAbi.encodeFunctionData('executeBatch', [
    [[contractAddress, 0n, data]],
  ]);
  if (
    !ethers.isHexString(hash, 32) ||
    op?.sender?.toLowerCase() !== signer.address.toLowerCase() ||
    op?.callData?.toLowerCase() !== expectedCalldata.toLowerCase() ||
    !Number.isSafeInteger(expiry) || expiry - Date.now() / 1000 < 30 ||
    (!delegation && code === '0x')
  ) {
    throw new BadGatewayException('Patron returned an unexpected or expired operation');
  }

  const body = {
    chain_id: chainId, user_op: op, signature: signer.signingKey.sign(hash).serialized,
    delegation_signature: undefined as string | undefined,
  };
  if (delegation) {
    if (
      delegation.chain_id !== chainId ||
      delegation.address?.toLowerCase() !== delegate.toLowerCase() ||
      !Number.isSafeInteger(delegation.nonce) || delegation.nonce < 0
    ) {
      throw new BadGatewayException('Patron returned an unexpected delegation');
    }
    const digest = ethers.hashAuthorization({ chainId, address: delegate, nonce: delegation.nonce });
    if (digest !== delegation.hash?.toLowerCase()) {
      throw new BadGatewayException('Patron delegation hash mismatch');
    }
    body.delegation_signature = signer.signingKey.sign(digest).serialized;
  }

  let sendError: BadGatewayException | undefined;
  console.log(`[patron] Sending user operation ${hash} on chain ${chainId} (operation ${operationId})`);
  try {
    const sent = await request('/v1/user-ops/send', body);
    if (sent.user_op_hash?.toLowerCase() !== hash.toLowerCase()) {
      throw new BadGatewayException('Patron returned a different operation hash');
    }
  } catch (error) {
    // An HTTP failure can occur after Patron accepts the operation.
    if (error instanceof BadGatewayException) sendError = error;
  }

  const deadline = Math.min(expiry * 1000 + 5_000, Date.now() + 25_000);
  do {
    const result = await request(`/v1/user-ops/${chainId}/${hash}`).catch(() => null);
    if (result?.status === 'failed') {
      throw new BadGatewayException(`Sponsored operation reverted in transaction ${result.tx_hash}`);
    }
    if (result?.status === 'included' && ethers.isHexString(result.tx_hash, 32)) {
      if (typeof result.gas_cost !== 'string' || !/^0x[0-9a-f]+$/i.test(result.gas_cost)) {
        throw new BadGatewayException('Patron returned an invalid sponsored gas cost');
      }
      return { txHash: result.tx_hash as string, userOpHash: hash as string, gasCostWei: BigInt(result.gas_cost).toString() };
    }
    await delay(2_000);
  } while (Date.now() < deadline);
  throw new GatewayTimeoutException(
    `Patron inclusion unconfirmed for ${hash} (operation ${operationId}). ` +
    (sendError?.message ?? 'Check the operation status before retrying.'),
  );
}
