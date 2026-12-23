import { ethers } from 'ethers';
import { PatronRegistryController } from './patron-registry.controller';
import { submitPatronClaim } from './patron-claim-submit';
import providerRegistry from './PROVIDER_REGISTRY.json';
import verifiableRegistry from './VERIFIABLE_REGISTRY.json';

jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return { ...actual, ethers: { ...actual.ethers, Contract: jest.fn(), JsonRpcProvider: jest.fn() } };
});
jest.mock('./patron-claim-submit', () => ({
  ...jest.requireActual('./patron-claim-submit'),
  submitPatronClaim: jest.fn(),
}));

const signer = new ethers.Wallet(ethers.id('test-only registry sponsor'));
const target = '0x0000000000000000000000000000000000000011';
const txHash = ethers.id('registry transaction');
const id = 'TEST-REGISTRY-001';
const originalEnv = process.env;
const controller = new PatronRegistryController();
const mockSubmit = jest.mocked(submitPatronClaim);

function fixture(kind: string) {
  const provider = kind === 'provider';
  const method = provider ? 'registerProvider' : 'register';
  const abi = new ethers.Interface(provider ? providerRegistry.abi : verifiableRegistry.abi);
  const body = provider
    ? { providerId: id, name: 'Test Hospital', licenseValidFrom: '2026-01-01', licenseValidTo: '2026-12-31' }
    : { id, meta: 'Test Metadata', validFrom: '2026-01-01', validTo: '2026-12-31' };
  const topic = abi.getEvent(provider ? 'ProviderRegistered' : 'EntryRegistered')!.topicHash;
  const rpc = {
    getNetwork: jest.fn().mockResolvedValue({ chainId: 99999n }),
    getCode: jest.fn().mockResolvedValue('0x6000'),
    waitForTransaction: jest.fn().mockResolvedValue({
      status: 1, logs: [{ address: target, topics: [topic, ethers.id(id)] }],
    }),
    destroy: jest.fn(),
  };
  const registry = {
    owner: jest.fn().mockResolvedValue(signer.address),
    interface: abi,
    [provider ? 'existsProvider' : 'existsEntry']: jest.fn().mockResolvedValue(false),
    [method]: { staticCall: jest.fn().mockResolvedValue(undefined) },
  };
  (ethers.JsonRpcProvider as jest.Mock).mockReturnValue(rpc);
  (ethers.Contract as jest.Mock).mockReturnValue(registry);
  return { rpc, registry, abi, method, body };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = {
    ...originalEnv, CHAIN_ID: '99999', PATRON_CHAIN_ID: '99999', PATRON_REGISTRIES_ENABLED: 'true',
    PATRON_API_KEY: 'stub', PATRON_REGISTRY_SUBMIT_KEY: 'stub-secret',
    PATRON_REGISTRY_SIGNER_PRIVATE_KEY: signer.privateKey, PATRON_DELEGATE_ADDRESS: target,
    PROVIDER_REGISTRY_ADDRESS: target, CITIZEN_REGISTRY_ADDRESS: target,
    CLINICIAN_REGISTRY_ADDRESS: target, INSURER_REGISTRY_ADDRESS: target,
  };
  mockSubmit.mockResolvedValue({ txHash, userOpHash: ethers.id('operation'), gasCostWei: '42' });
});

afterEach(() => { process.env = originalEnv; });

it.each(['provider', 'citizen', 'clinician', 'insurer'])('sponsors only the configured %s registration call', async (kind) => {
  const { body, abi, method, rpc } = fixture(kind);
  await expect(controller.register(kind, { ...body, target: ethers.ZeroAddress, data: '0x' }, 'stub-secret'))
    .resolves.toMatchObject({ kind, id, txHash, gasCostWei: '42' });
  const call = mockSubmit.mock.calls[0][0];
  expect(call.contractAddress).toBe(target);
  const args = abi.decodeFunctionData(method, call.data);
  expect(args[0]).toBe(ethers.id(id));
  expect(args[1]).toBe(ethers.id(kind === 'provider' ? 'Test Hospital' : 'Test Metadata'));
  expect(rpc.destroy).toHaveBeenCalledTimes(1);
});

it('rejects mainnet, invalid credentials, and wrong chain or owner before sponsorship', async () => {
  const { body, rpc, registry } = fixture('citizen');
  process.env.CHAIN_ID = '36900';
  await expect(controller.register('citizen', body, 'stub-secret')).rejects.toThrow(/only on ADI Testnet/);
  process.env.CHAIN_ID = '99999';
  await expect(controller.register('citizen', body, 'wrong')).rejects.toThrow(/sponsorship-key/i);
  rpc.getNetwork.mockResolvedValueOnce({ chainId: 36900n });
  await expect(controller.register('citizen', body, 'stub-secret')).rejects.toThrow(/configured ADI Testnet/);
  registry.owner.mockResolvedValueOnce(target);
  await expect(controller.register('citizen', body, 'stub-secret')).rejects.toThrow(/not the citizen registry owner/);
  expect(mockSubmit).not.toHaveBeenCalled();
});

it('does not report success for a receipt without the registration event', async () => {
  const { body, rpc } = fixture('insurer');
  rpc.waitForTransaction.mockResolvedValueOnce({ status: 1, logs: [] });
  await expect(controller.register('insurer', body, 'stub-secret')).rejects.toThrow(/Registry event not found/);
});
