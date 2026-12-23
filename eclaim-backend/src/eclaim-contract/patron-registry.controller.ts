import {
  BadGatewayException, BadRequestException, Body, ConflictException, Controller,
  GatewayTimeoutException, Headers, HttpException, HttpStatus, NotFoundException, Param, Post,
  ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ethers } from 'ethers';
import { getActiveChain } from './chain-config';
import { withChainWriteLock } from './chain-write-lock';
import { EclaimApiKeyGuard } from './eclaim-api-key.guard';
import { assertPatronSubmitKey, patronClaimConfig, submitPatronClaim } from './patron-claim-submit';
import providerRegistry from './PROVIDER_REGISTRY.json';
import verifiableRegistry from './VERIFIABLE_REGISTRY.json';

const TESTNET_CHAIN_ID = 99999;
const addressKeys = {
  provider: 'PROVIDER_REGISTRY_ADDRESS',
  citizen: 'CITIZEN_REGISTRY_ADDRESS',
  clinician: 'CLINICIAN_REGISTRY_ADDRESS',
  insurer: 'INSURER_REGISTRY_ADDRESS',
} as const;
let registrationInProgress = false;

function registrationCall(body: unknown, provider: boolean) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('A registry registration object is required');
  }
  const values = body as Record<string, unknown>;
  const field = (key: string, required = true) => {
    const value = values[key] ?? (required ? undefined : '');
    if (typeof value !== 'string' || value.length > 256 || (required && !value.trim())) {
      throw new BadRequestException(`Invalid ${key}`);
    }
    return value;
  };
  const date = (key: string) => {
    const value = field(key);
    const time = Date.parse(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time) || time < 0 ||
        new Date(time).toISOString().slice(0, 10) !== value) {
      throw new BadRequestException(`Invalid ${key}; use YYYY-MM-DD`);
    }
    return BigInt(time / 1000);
  };

  const id = field(provider ? 'providerId' : 'id');
  const idHash = ethers.id(id);
  const from = date(provider ? 'licenseValidFrom' : 'validFrom');
  const to = date(provider ? 'licenseValidTo' : 'validTo');
  if (to < from) throw new BadRequestException('The validity end date precedes the start date');

  const hash = (value: string) => value ? ethers.id(value) : ethers.ZeroHash;
  const args = provider
    ? [idHash, ...['name', 'level', 'county', 'facilityType'].map((key) => hash(field(key, false))), from, to]
    : [idHash, hash(field('meta', false)), from, to];
  return { id, idHash, args };
}

@Controller('public/patron/registries')
@UseGuards(EclaimApiKeyGuard)
export class PatronRegistryController {
  @Post(':kind/register')
  async register(
    @Param('kind') kind: string,
    @Body() body: unknown,
    @Headers('x-eclaim-sponsorship-key') key?: string,
  ) {
    const chain = getActiveChain();
    if (process.env.PATRON_REGISTRIES_ENABLED !== 'true' || chain.chainId !== TESTNET_CHAIN_ID) {
      throw new ServiceUnavailableException('Patron registry registration is enabled only on ADI Testnet');
    }
    assertPatronSubmitKey(key, 'registry');
    if (!Object.prototype.hasOwnProperty.call(addressKeys, kind)) throw new NotFoundException('Unknown registry');
    const rawTarget = process.env[addressKeys[kind as keyof typeof addressKeys]]?.trim();
    if (!rawTarget || !ethers.isAddress(rawTarget) || rawTarget === ethers.ZeroAddress) {
      throw new ServiceUnavailableException(`The Testnet ${kind} registry address is not configured`);
    }

    const target = ethers.getAddress(rawTarget);
    const config = patronClaimConfig(TESTNET_CHAIN_ID, 'registry');
    const isProvider = kind === 'provider';
    const { id, idHash, args } = registrationCall(body, isProvider);
    if (registrationInProgress) {
      throw new HttpException('A sponsored registration is in progress; try again shortly', HttpStatus.TOO_MANY_REQUESTS);
    }
    const rpc = new ethers.JsonRpcProvider(chain.rpcUrl);
    registrationInProgress = true;
    try {
      return await withChainWriteLock(async () => {
        if ((await rpc.getNetwork()).chainId !== BigInt(TESTNET_CHAIN_ID) || await rpc.getCode(target) === '0x') {
          throw new ServiceUnavailableException('The registry is not deployed on the configured ADI Testnet RPC');
        }
        const registry = new ethers.Contract(target, isProvider ? providerRegistry.abi : verifiableRegistry.abi, rpc);
        const owner = await registry.owner().catch(() => null);
        if (owner !== config.signer.address) {
          throw new ServiceUnavailableException(`The Patron registry signer is not the ${kind} registry owner`);
        }
        const method = isProvider ? 'registerProvider' : 'register';
        const data = registry.interface.encodeFunctionData(method, args);
        const exists = await registry[isProvider ? 'existsProvider' : 'existsEntry'](idHash);
        const previous = exists ? await registry[isProvider ? 'getProvider' : 'getEntry'](idHash) : null;
        try {
          await registry[method].staticCall(...args, { from: owner });
        } catch (error) {
          if (ethers.isError(error, 'CALL_EXCEPTION')) {
            if (error.reason === 'Already active') throw new ConflictException('This registry entry is already active');
            throw new BadRequestException('The registry rejected this registration before sponsorship');
          }
          throw error;
        }

        const result = await submitPatronClaim({
          chainId: TESTNET_CHAIN_ID, contractAddress: target, data, config, provider: rpc,
          // A later re-registration after deregistration needs a fresh operation.
          claimIdHash: ethers.id(`registry:${data}:${previous?.updatedAt ?? 0n}`),
        });
        const receipt = await rpc.waitForTransaction(result.txHash, 1, 15_000).catch(() => null);
        if (!receipt) throw new GatewayTimeoutException(`Registry confirmation pending for ${result.txHash}; look up the ID before retrying`);
        const topic = registry.interface.getEvent(isProvider ? 'ProviderRegistered' : 'EntryRegistered')!.topicHash;
        if (receipt.status !== 1 || !receipt.logs.some((log) =>
          log.address.toLowerCase() === target.toLowerCase() && log.topics[0] === topic && log.topics[1] === idHash)) {
          throw new BadGatewayException(`Registry event not found in sponsored transaction ${result.txHash}`);
        }
        return { id, kind, ...result };
      });
    } finally {
      registrationInProgress = false;
      rpc.destroy();
    }
  }
}
